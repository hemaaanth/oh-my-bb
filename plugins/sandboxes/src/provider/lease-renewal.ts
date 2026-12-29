import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { PluginMachineProviderResource } from "@get-bb/plugin-sdk/machine-provider";
import { createSandboxDiskGuard } from "./disk-guard.js";
import { sandboxExecutor } from "./runtime.js";
import { backgroundWorkCount } from "./idle-suspend.js";
import type { SandboxBackend } from "./sandbox-backend.js";

const DISCONNECTED_RECOVERY_GRACE_MS = 2 * 60_000;
const RECOVERY_COOLDOWN_MS = 5 * 60_000;

async function hasWaitingWork(bb: BbPluginApi, hostId: string, signal: AbortSignal) {
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const threads = await bb.sdk.threads.list({
      hostId, archived: false, includeHidden: true, offset, limit, signal,
    });
    if (threads.some(thread => thread.archivedAt == null && (
      thread.status === "active" || thread.status === "starting" ||
      thread.queuedWork === "waiting" || backgroundWorkCount(thread) > 0
    ))) return true;
    if (threads.length < limit) return false;
  }
}

/** Provider deadlines are independent of BB idle sleep, including Always on. */
export function registerNativeLeaseRenewal(
  bb: BbPluginApi,
  backends: ReadonlyMap<string, Pick<SandboxBackend<unknown, PluginMachineProviderResource>, "parseResource" | "renewLease" | "reconnect">>,
  alwaysOn: (hostId: string) => boolean = () => false,
): void {
  if (backends.size === 0) return;
  const controller = new AbortController();
  const inFlight = new Set<string>();
  const lastRecoveryAttempt = new Map<string, number>();
  const diskGuard = createSandboxDiskGuard(bb);
  bb.onDispose(() => controller.abort());
  bb.background.schedule("sandbox-lease-renewal", "* * * * *", async () => {
    if (controller.signal.aborted) return;
    const hosts = await bb.sdk.hosts.list();
    await Promise.all(hosts.map(async host => {
      const backend = host.machineProviderId ? backends.get(host.machineProviderId) : undefined;
      if (!backend?.renewLease || host.lifecycle.phase !== "active" || inFlight.has(host.id)) return;
      const now = Date.now();
      const offline = host.status === "disconnected";
      if (!offline && host.status !== "connected") return;
      if (offline && now - (host.lastSeenAt ?? host.createdAt) < DISCONNECTED_RECOVERY_GRACE_MS) return;
      inFlight.add(host.id);
      try {
        const resource = await bb.experimental_machines.getResource(host.id);
        if (resource === null) return;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
        const extend = !offline || alwaysOn(host.id) || await hasWaitingWork(bb, host.id, signal);
        const context = {
          hostId: host.id, resource: backend.parseResource(resource),
          report: { step: () => {}, log: () => {} },
        };
        const state = await backend.renewLease({ ...context, signal, extend });
        if (!offline) {
          lastRecoveryAttempt.delete(host.id);
          await diskGuard.checkHost(host.id, now);
          return;
        }
        // A lost relay session is not a VM stop. A live VM with an enrolled
        // daemon can recover via core's idempotent --start without interrupting turns.
        const previous = lastRecoveryAttempt.get(host.id);
        if (!state || (previous !== undefined && now - previous < RECOVERY_COOLDOWN_MS)) return;
        // Demand controls billing and waking stopped machines. Even a newly
        // connected, idle VM can lose its daemon before it gets its first thread.
        const stillOffline = async () => {
          const current = await bb.sdk.hosts.get({ hostId: host.id });
          return !controller.signal.aborted && current.lifecycle.phase === "active" &&
            current.status === "disconnected" && current.lastSeenAt === host.lastSeenAt;
        };
        if (!await stillOffline()) return;
        if (state === "running") {
          if (!backend.reconnect || host.lastSeenAt == null) return;
          lastRecoveryAttempt.set(host.id, now);
          const recoverySignal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
          const { key, executor, restarted } = await backend.reconnect({
            ...context, signal: recoverySignal, lastSeenAt: host.lastSeenAt,
          });
          if (!await stillOffline()) return;
          bb.log.warn(`Checking the enrolled daemon on disconnected sandbox ${host.id}${restarted ? " after a runtime restart" : ""}`);
          await bb.experimental_machines.bootstrap({
            key, executor: sandboxExecutor(executor), report: context.report, signal: recoverySignal,
          });
          bb.log.info(`Reconnected sandbox ${host.id} without suspending the machine`);
          return;
        }
        // BB suspension interrupts all turns. Reconcile only a confirmed stop
        // and use demand sampled before maintenance changed thread status.
        if (state !== "stopped") return;
        lastRecoveryAttempt.set(host.id, now);
        bb.log.warn(`Reconciling provider-confirmed stop for sandbox ${host.id}`);
        await bb.sdk.hosts.experimental_suspend({ hostId: host.id });
        if (extend && !controller.signal.aborted) await bb.sdk.hosts.experimental_resume({ hostId: host.id });
      } catch (error) {
        if (!controller.signal.aborted) {
          bb.log.warn(`Could not ${offline ? "reconcile disconnected sandbox" : "renew sandbox deadline for"} ${host.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } finally {
        inFlight.delete(host.id);
      }
    }));
  });
}
