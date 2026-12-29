/**
 * Boat REST backend. Persisted Box provider/resource IDs remain unchanged.
 * Core installs the daemon over the executor; command status uses an exit marker.
 */
import { randomUUID } from "node:crypto";
import {
  BOAT_RUNTIME_CONTAINER, BOAT_RUNTIME_ROOT, BOAT_RUNTIME_TIMEOUT_SECONDS, BOAT_START_RUNTIME_COMMAND,
  BoatApiError, BoatImageClient, boatCommandResultSchema,
} from "../../boat-image.js";
import { z } from "zod";
import type {
  MachineExecutor,
  PluginMachineValidateDecision,
} from "@get-bb/plugin-sdk";
import type { PluginMachineProviderAvailability } from "@get-bb/plugin-sdk/machine-provider";
import type { SandboxRuntimeConfig } from "../../config.js";
import {
  DEFAULT_SANDBOX_SIZE_TIER,
  isSandboxSizeTier,
  sandboxSizeTierValues,
  boatSizes,
  boatDefaultTier,
  boatMachineClasses,
  type SandboxSizeTier,
} from "../../size-tiers.js";
import type { SandboxBackend, SandboxOperationContext, SandboxResourceContext } from "../sandbox-backend.js";
import { shQuote, toShellCommand } from "./shell-exec.js";

const BASE_URL = "https://boat.dev/api/v1";
// Boat TTL is wall-clock, not idle time. BB handles idle suspension separately.
const AUTO_STOP_SECONDS = 2 * 60 * 60;
const RC_MARKER = /__BBRC__(\d{1,3})\s*$/u;

// Boat restores files and recreates processes. Never let a saved PID identify
// an unrelated process (or a zombie) when core runs machine setup again.
const clearStaleDaemonPids = `const fs = require("node:fs"), path = require("node:path");
function clean(dir) {
    const file = path.join(dir, "install-daemon.pid");
    if (fs.existsSync(file)) {
      const pid = fs.readFileSync(file, "utf8").trim();
      let command = "";
      if (/^[1-9][0-9]*$/.test(pid)) {
        try { command = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").replaceAll("\\0", " "); }
        catch (error) { if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error; }
      }
      if (!/\\b(?:bb-host-daemon(?:\\.js)?|daemon-bundle\\.mjs|host-daemon)\\b/.test(command)) fs.unlinkSync(file);
    }
}
clean("/root/.bb");
if (fs.existsSync("/root/.bb-machines")) for (const entry of fs.readdirSync("/root/.bb-machines", {withFileTypes:true})) {
  if (entry.isDirectory()) clean(path.join("/root/.bb-machines", entry.name));
}`;

type BoxConfig = NonNullable<SandboxRuntimeConfig["box"]>;

const boxEnvelopeSchema = z.object({
  sandbox: z.object({ id: z.string(), state: z.string(), archiveAfter: z.string().nullable().optional() }),
});
const commandSchema = boatCommandResultSchema.extend({ success: z.boolean() });
const MAX_STDIN_BYTES = 5 * 1024 ** 2;
const boxInputsSchema = z
  .object({ size: z.enum(sandboxSizeTierValues).optional() })
  .strict();
export type BoxInputs = z.infer<typeof boxInputsSchema>;

const boxResourceSchema = z.object({
  provider: z.literal("box"),
  key: z.string(),
  providerSandboxId: z.string(),
  name: z.string(),
  machineClass: z.enum(boatMachineClasses),
  environment: z.string(),
  sizeTier: z.enum(sandboxSizeTierValues),
  runtimeContainer: z.boolean().optional(),
});
export type BoxResource = z.infer<typeof boxResourceSchema>;

/** The inner daemon is optional. The outer container already runs the BB host. */
export async function startBoatDocker({ executor, signal, report }: SandboxOperationContext & { executor: MachineExecutor }) {
  signal.throwIfAborted();
  try {
    const result = await executor.exec({
      command: ["sh", "-ec", ". /usr/local/lib/bb-sandbox/image-tools.sh; if bb_image_has docker; then bb-sandbox-docker; fi"],
      stdin: "", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      timeoutMs: 15_000, onOutput: message => report.log(message),
    });
    if (result.exitCode === 0) return;
  } catch {
    signal.throwIfAborted();
  }
  report.log("Optional Docker startup failed. Run bb-sandbox-docker --wait if this task needs Docker.\n");
}

export function createBoxMachineBackend(
  config: BoxConfig,
  defaultTier: () => SandboxSizeTier = () => DEFAULT_SANDBOX_SIZE_TIER,
): SandboxBackend<BoxInputs, BoxResource> {
  const request = async (
    path: string,
    init: RequestInit = {},
  ): Promise<unknown> => {
    const response = await fetch(`${BASE_URL}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        ...(init.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
        ...init.headers,
      },
    });
    if (response.status === 404) return null;
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = z.object({ message: z.string().optional() }).safeParse(body);
      // A file or command error may echo private input. Keep its status only.
      const sensitive = /\/(commands|files)(?:\?|$)/u.test(path);
      throw new BoatApiError(response.status,
        !sensitive && detail.success ? detail.data.message ?? response.statusText : response.statusText);
    }
    return body;
  };

  const resolveTier = (inputs: BoxInputs): SandboxSizeTier =>
    inputs.size !== undefined && isSandboxSizeTier(inputs.size)
      ? inputs.size
      : boatDefaultTier(config.machineClass, defaultTier());

  const executorFor = (boxId: string, managed = false): MachineExecutor => ({
    async exec(request_) {
      request_.signal.throwIfAborted();
      if (Buffer.byteLength(request_.stdin) > MAX_STDIN_BYTES) throw new Error("Boat stdin exceeds the 5 MiB file limit");
      const inputPath = request_.stdin ? `/tmp/bb-stdin-${randomUUID()}` : null;
      const path = `/sandboxes/${encodeURIComponent(boxId)}`;
      const timeoutSeconds = Math.min(600, Math.max(1, Math.ceil(request_.timeoutMs / 1000)));
      // BB's first installation downloads and unpacks a full npm build. Poll the
      // same process across transient network failures. Detached jobs need their
      // own deadline; keep ordinary commands on Boat's synchronous executor.
      const install = managed && request_.command.includes("bb-machine-install");
      const argv = managed ? [
        "sudo", "docker", "exec", "-i", "-e", "IS_SANDBOX=1", BOAT_RUNTIME_CONTAINER, "chroot", BOAT_RUNTIME_ROOT,
        ...(install ? ["timeout", "-k", "10", String(timeoutSeconds)] : []), ...request_.command,
      ] : request_.command;
      const shell = toShellCommand(argv, "");
      const unpause = managed ? `sudo docker unpause ${BOAT_RUNTIME_CONTAINER} >/dev/null 2>&1 || true; ` : "";
      // Open stdin, then unlink it before invoking any long-running command.
      const invocation = inputPath
        ? `chmod 600 ${inputPath} && exec 3<${inputPath} && rm -f ${inputPath} || exit 1; ${shell} <&3 3<&-`
        : shell;
      const command = `${unpause}${invocation}; printf '__BBRC__%s' "$?"`;
      let result: z.infer<typeof commandSchema>;
      let marker: RegExpExecArray | null = null;
      try {
        if (inputPath) {
          const uploaded = await request(`${path}/files`, {
            method: "PUT", signal: request_.signal,
            body: JSON.stringify({ path: inputPath, content: Buffer.from(request_.stdin).toString("base64"), encoding: "base64" }),
          });
          if (uploaded === null) throw new Error("Boat could not deliver command input");
        }
        if (install) {
          const signal = AbortSignal.any([request_.signal, AbortSignal.timeout((timeoutSeconds + 30) * 1000)]);
          const status = await new BoatImageClient(config.apiKey, signal).runDetached(boxId, command);
          result = { ...status, success: status.exitCode === 0 };
        } else {
          result = commandSchema.parse(await request(`${path}/commands`, {
            method: "POST", signal: request_.signal,
            body: JSON.stringify({ command, timeoutSeconds, detached: false }),
          }));
        }
        marker = RC_MARKER.exec(result.stdout);
      } catch (error) {
        request_.signal.throwIfAborted();
        if (!install) throw error;
        // Core discards thrown executor messages. Only forward the HTTP status,
        // never the command, credentials or vendor response body.
        const reason = error instanceof BoatApiError ? `HTTP ${error.status}` :
          error instanceof Error && error.name === "TimeoutError" ? "timed out" : "transport error";
        request_.onOutput(`Boat installer failed (${reason}).\n`);
        return { exitCode: 1 };
      } finally {
        if (inputPath && !marker) {
          await request(`${path}/files?path=${encodeURIComponent(inputPath)}`, {
            method: "DELETE", signal: AbortSignal.timeout(15_000),
          }).catch(() => request_.onOutput("Boat could not confirm temporary input cleanup.\n"));
        }
      }
      const output = (marker ? result.stdout.slice(0, marker.index) : result.stdout) + result.stderr;
      if (output) request_.onOutput(output);
      const timedOut = result.timedOut || (install && marker?.[1] === "124");
      const interrupted = !result.success || result.oomKilled || timedOut || result.signal || result.exitCode || (install && !marker);
      const exitCode = interrupted
        ? result.exitCode || (timedOut ? 124 : result.oomKilled ? 137 : 1)
        : marker ? Number(marker[1]) : 0;
      if (interrupted || (install && exitCode !== 0)) {
        // BB bootstrap keeps the output tail but discards thrown executor errors.
        const reasons = [
          result.oomKilled && "out of memory",
          timedOut && "timed out",
          install && !marker && "installer did not report an exit code",
          result.signal && /^SIG[A-Z0-9]+$/u.test(result.signal) && result.signal,
          (result.stdoutTruncated || result.stderrTruncated) && "output truncated",
          `exit ${exitCode}`,
        ].filter(Boolean);
        request_.onOutput(`\nBoat command failed (${reasons.join(", ")}).\n`);
      }
      return { exitCode };
    },
  });

  const waitForRuntime = async (resource: BoxResource, context: SandboxOperationContext) => {
    const id = resource.providerSandboxId;
    const wait = async <T>(stage: string, seconds: number, run: (client: BoatImageClient) => Promise<T>) => {
      context.report.step(stage);
      const timeout = AbortSignal.timeout(seconds * 1000);
      try {
        return await run(new BoatImageClient(config.apiKey, AbortSignal.any([context.signal, timeout])));
      } catch (error) {
        context.signal.throwIfAborted();
        if (timeout.aborted) throw new Error(`${stage} timed out after ${seconds} seconds`);
        throw error;
      }
    };
    await wait("Waiting for the Boat machine", 180, client => client.ready(id));
    if (!resource.runtimeContainer) return null;
    let previous: string | undefined;
    const output = await wait("Restoring the Boat runtime container", BOAT_RUNTIME_TIMEOUT_SECONDS, client =>
      client.command(id, BOAT_START_RUNTIME_COMMAND, stdout => {
        const stage = stdout.match(/^BB_RUNTIME_WAIT=([a-zA-Z0-9 ()/.-]+)$/gmu)?.at(-1)?.split("=")[1];
        if (stage && stage !== previous) {
          previous = stage;
          context.report.step(`Waiting for Boat to restore ${stage}`);
        }
      }));
    return /^BB_RUNTIME_START=([0-9T:.Z-]+)$/mu.exec(output)?.[1] ?? null;
  };

  // Retry a failed bootstrap only if Docker confirms a new start time.
  const openMachine = (resource: BoxResource, context: SandboxOperationContext, startedAt: string | null) => ({
    resource, executor: executorFor(resource.providerSandboxId, resource.runtimeContainer),
    ...(startedAt ? { bootstrapInterrupted: async () => {
      const current = await waitForRuntime(resource, context);
      return current !== null && current !== startedAt;
    } } : {}),
  });

  const openEnrolledMachine = async (context: SandboxResourceContext<BoxResource>) => {
    const { resource } = context;
    const startedAt = await waitForRuntime(resource, context);
    if (resource.runtimeContainer) {
      const client = new BoatImageClient(config.apiKey, AbortSignal.any([context.signal, AbortSignal.timeout(30_000)]));
      await client.command(resource.providerSandboxId,
        `sudo docker exec ${BOAT_RUNTIME_CONTAINER} chroot ${BOAT_RUNTIME_ROOT} node -e ${shQuote(clearStaleDaemonPids)}`);
    }
    return { key: resource.key, runtimeStartedAt: startedAt ? Date.parse(startedAt) : undefined, ...openMachine(resource, context, startedAt) };
  };

  return {
    async reconnect(context) {
      const { key, executor, runtimeStartedAt } = await openEnrolledMachine(context);
      const restarted = runtimeStartedAt !== undefined && runtimeStartedAt > context.lastSeenAt;
      if (restarted) await startBoatDocker({ ...context, executor });
      return { key, executor, restarted };
    },
    definition: {
      id: "sandbox-box",
      displayName: "Boat Sandbox",
      description: "Create a cloud sandbox on Boat.",
      environmentDescription: "Run this thread in a Boat cloud sandbox.",
      runtimeName: "Boat",
      icon: "./boat-logo.svg",
      ephemeral: true,
      inputs: boxInputsSchema,
    },
    parseInputs(value) {
      return boxInputsSchema.parse(value ?? {});
    },
    parseResource(value) {
      return boxResourceSchema.parse(value);
    },
    allocationKey(resource) {
      return resource.key;
    },
    async availability(): Promise<PluginMachineProviderAvailability> {
      if (config.apiKey.length === 0) return { status: "setup-required", message: "Add a Boat API key." };
      if (!config.snapshotId) return { status: "setup-required", message: "Build a runtime image in Settings → Sandboxes before starting a new machine." };
      return { status: "available" };
    },
    async validate(inputs): Promise<PluginMachineValidateDecision> {
      if (inputs.size !== undefined && !isSandboxSizeTier(inputs.size)) {
        return { action: "refuse", message: `Unknown size ${inputs.size}` };
      }
      return { action: "accept" };
    },
    async create(context) {
      const tier = resolveTier(context.inputs);
      const { machineClass } = boatSizes[tier];
      context.report.step(`Creating the Boat sandbox (${tier})`);
      const created = boxEnvelopeSchema.parse(
        await request("/sandboxes", {
          method: "POST", signal: context.signal,
          body: JSON.stringify({
            ...(config.snapshotId ? { from: config.snapshotId } : {}),
            type: machineClass,
            name: `bb-${context.key}`,
            ttlSeconds: AUTO_STOP_SECONDS,
            environment: config.environment,
          }),
        }),
      );
      const resource: BoxResource = {
        provider: "box",
        key: context.key,
        providerSandboxId: created.sandbox.id,
        name: `bb-${context.key}`,
        machineClass,
        environment: config.environment,
        sizeTier: tier,
        ...(config.runtimeContainer ? { runtimeContainer: true } : {}),
      };
      await context.checkpoint(resource);
      const startedAt = resource.runtimeContainer ? await waitForRuntime(resource, context) : null;
      return openMachine(resource, context, startedAt);
    },
    async reconcileCleanup(context) {
      const targetName = `bb-${context.key}`;
      let cursor: string | null = null;
      for (let page = 0; page < 20; page++) {
        const query = cursor ? `?limit=50&cursor=${encodeURIComponent(cursor)}` : "?limit=50";
        const listed = z.object({
          sandboxes: z.array(z.object({ id: z.string(), name: z.string().nullable().optional() })),
          pageInfo: z.object({ hasMore: z.boolean(), nextCursor: z.string().nullable().optional() }),
        }).parse(await request(`/sandboxes${query}`, { signal: context.signal }));
        for (const sandbox of listed.sandboxes) {
          if (sandbox.name === targetName) {
            await request(`/sandboxes/${encodeURIComponent(sandbox.id)}`, {
              method: "DELETE",
              signal: context.signal,
              headers: { "X-Ascii-Confirm-Delete": sandbox.id },
            });
          }
        }
        if (!listed.pageInfo.hasMore || !listed.pageInfo.nextCursor) return;
        cursor = listed.pageInfo.nextCursor;
      }
    },
    async renewLease(context) {
      const path = `/sandboxes/${encodeURIComponent(context.resource.providerSandboxId)}`;
      const body = await request(path, { signal: context.signal });
      if (body === null) return;
      const { sandbox } = boxEnvelopeSchema.parse(body);
      if (sandbox.state === "stopped" || sandbox.state === "archived") return "stopped";
      if (!["ready", "idle", "running"].includes(sandbox.state)) return;
      if (context.extend === false) return "running";
      const deadline = Date.parse(sandbox.archiveAfter ?? "");
      if (!Number.isFinite(deadline)) throw new Error("Boat did not report a valid auto-stop deadline");
      if (deadline - Date.now() > 30 * 60_000) return "running";
      await request(path, {
        method: "PATCH", signal: context.signal,
        body: JSON.stringify({ ttlSeconds: AUTO_STOP_SECONDS }),
      });
      return "running";
    },
    async suspend(context) {
      context.report.step("Stopping the Boat sandbox");
      try {
        await request(
          `/sandboxes/${encodeURIComponent(context.resource.providerSandboxId)}/stop`,
          { method: "POST" },
        );
      } catch (error) {
        const current = await request(`/sandboxes/${encodeURIComponent(context.resource.providerSandboxId)}`).catch(() => null);
        if (current !== null) {
          const state = boxEnvelopeSchema.parse(current).sandbox.state;
          if (state === "archived" || state === "stopped") return context.resource;
        }
        throw error;
      }
      return context.resource;
    },
    async resume(context) {
      context.report.step("Restoring the Boat sandbox");
      const path = `/sandboxes/${encodeURIComponent(context.resource.providerSandboxId)}`;
      try {
        await request(`${path}/resume`, {
          method: "POST", signal: context.signal, body: JSON.stringify({ ttlSeconds: AUTO_STOP_SECONDS }),
        });
      } catch (error) {
        context.signal.throwIfAborted();
        if (!(error instanceof TypeError || (error instanceof BoatApiError && [409, 502, 503, 504].includes(error.status)))) throw error;
        // A lost acknowledgement can leave a VM already starting. Observe it
        // before retrying the transition or declaring the resume failed.
        const current = boxEnvelopeSchema.safeParse(await request(path, { signal: context.signal }).catch(() => null));
        if (!current.success || !["starting", "resuming", "ready", "running", "idle"].includes(current.data.sandbox.state)) throw error;
      }
      return openEnrolledMachine(context);
    },
    async remove(context) {
      await request(
        `/sandboxes/${encodeURIComponent(context.resource.providerSandboxId)}`,
        {
          method: "DELETE",
          headers: {
            "X-Ascii-Confirm-Delete": context.resource.providerSandboxId,
          },
        },
      );
    },
    async removeLegacy(providerSandboxId) {
      await request(`/sandboxes/${encodeURIComponent(providerSandboxId)}`, {
        method: "DELETE",
        headers: { "X-Ascii-Confirm-Delete": providerSandboxId },
      });
    },
  };
}
