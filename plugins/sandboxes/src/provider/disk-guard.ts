import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { runHostCommand, type HostCommandResult } from "../host-command.js";

export const DISK_CHECK_INTERVAL_MS = 5 * 60_000;
export const DISK_CLEANUP_THRESHOLD_PCT = 75;
export const DISK_WARN_THRESHOLD_PCT = 80;
export const DISK_WARN_COOLDOWN_MS = 30 * 60_000;

export interface DiskUsage {
  usedPct: number;
  totalKiB: number;
  availKiB: number;
}

/**
 * Parses `df -Pk /` output:
 *   Filesystem     1024-blocks      Used Available Capacity Mounted on
 *   /dev/vda1         88080384  75497472  12582912      86% /
 */
export function parseDfRoot(output: string): DiskUsage | null {
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const parts = lines[i]!.split(/\s+/u);
    if (parts.length < 6) continue;
    const totalKiB = Number(parts[1]);
    const availKiB = Number(parts[3]);
    const pctMatch = /^(\d+)%$/u.exec(parts[4] ?? "");
    if (!Number.isFinite(totalKiB) || totalKiB <= 0 || !Number.isFinite(availKiB) || !pctMatch) continue;
    return { usedPct: Number(pctMatch[1]), totalKiB, availKiB };
  }
  return null;
}

/** Strictly re-pullable caches only — never touches repo files, node_modules, or /tmp. */
export const SAFE_CACHE_CLEANUP_COMMAND = [
  "command -v npm >/dev/null 2>&1 && npm cache clean --force >/dev/null 2>&1 || true",
  "command -v pnpm >/dev/null 2>&1 && pnpm store prune >/dev/null 2>&1 || true",
  'command -v bun >/dev/null 2>&1 && rm -rf "${BUN_INSTALL:-/opt/bun}/install/cache" "$HOME/.bun/install/cache" >/dev/null 2>&1 || true',
  "command -v pip3 >/dev/null 2>&1 && pip3 cache purge >/dev/null 2>&1 || true",
  "command -v uv >/dev/null 2>&1 && uv cache clean >/dev/null 2>&1 || true",
  "command -v apt-get >/dev/null 2>&1 && apt-get clean >/dev/null 2>&1 || true",
  "command -v docker >/dev/null 2>&1 && docker image prune -f >/dev/null 2>&1 || true",
  "df -Pk /",
].join("\n");

function formatGiB(kib: number): string {
  return (kib / (1024 * 1024)).toFixed(1);
}

export function buildDiskWarningMessage(usage: DiskUsage, pruned: boolean): string {
  const freeGiB = formatGiB(usage.availKiB);
  const totalGiB = formatGiB(usage.totalKiB);
  const pruneNote = pruned ? " even after pruning disposable package caches" : "";
  return (
    `[Sandbox disk warning] This cloud sandbox disk is ${usage.usedPct}% full ` +
    `(${freeGiB} GiB free of ${totalGiB} GiB)${pruneNote}. ` +
    `Cloud sandboxes have a fixed disk limit and will break (snapshots, stop/restart, and SSH fail) if disk hits 100%. ` +
    `Please avoid downloading or duplicating large binaries, media, or build artifacts, and remove large temporary downloads or build outputs as you go.`
  );
}

type RunCommand = (args: {
  hostId: string;
  cwd: string | null;
  command: string;
  title: string;
  timeoutMs?: number;
}) => Promise<HostCommandResult>;

function extractThreads(listed: unknown): Array<{ id: string; status?: string; archivedAt?: number | null }> {
  if (Array.isArray(listed)) return listed as Array<{ id: string; status?: string; archivedAt?: number | null }>;
  if (listed && typeof listed === "object") {
    const obj = listed as {
      items?: Array<{ id: string; status?: string; archivedAt?: number | null }>;
      threads?: Array<{ id: string; status?: string; archivedAt?: number | null }>;
    };
    return obj.items ?? obj.threads ?? [];
  }
  return [];
}

export interface DiskGuard {
  checkHost(hostId: string, now?: number): Promise<void>;
}

/**
 * Threshold-gated disk protection across all sandbox providers:
 * - Checks connected active sandboxes at most once every 5 minutes.
 * - Below 75%: no-op (preserves warm caches).
 * - >= 75%: prunes strictly re-pullable caches and re-measures disk usage.
 * - Still >= 80%: sends a rate-limited heads-up message to active threads on that sandbox.
 */
export function createSandboxDiskGuard(
  bb: BbPluginApi,
  deps?: { runCommand?: RunCommand },
): DiskGuard {
  const runCommand: RunCommand = deps?.runCommand ?? ((args) => runHostCommand(bb, args));
  const lastCheckAt = new Map<string, number>();
  const lastWarnAt = new Map<string, number>();

  return {
    async checkHost(hostId: string, now = Date.now()): Promise<void> {
      const prevCheck = lastCheckAt.get(hostId);
      if (prevCheck !== undefined && now - prevCheck < DISK_CHECK_INTERVAL_MS) return;
      lastCheckAt.set(hostId, now);

      let initial: DiskUsage | null = null;
      try {
        const probe = await runCommand({
          hostId,
          cwd: null,
          command: "df -Pk /",
          title: "Sandbox disk check",
          timeoutMs: 15_000,
        });
        if (probe.exitCode !== 0) return;
        initial = parseDfRoot(probe.output);
      } catch {
        return;
      }
      if (!initial || initial.usedPct < DISK_CLEANUP_THRESHOLD_PCT) return;

      let current = initial;
      let pruned = false;
      try {
        bb.log.warn(`Sandbox ${hostId} disk at ${initial.usedPct}% (${formatGiB(initial.availKiB)} GiB free); pruning disposable caches`);
        const cleanup = await runCommand({
          hostId,
          cwd: null,
          command: SAFE_CACHE_CLEANUP_COMMAND,
          title: "Sandbox cache cleanup",
          timeoutMs: 60_000,
        });
        pruned = true;
        const after = parseDfRoot(cleanup.output);
        if (after) {
          current = after;
          bb.log.info(`Sandbox ${hostId} disk after cache cleanup: ${after.usedPct}% (${formatGiB(after.availKiB)} GiB free)`);
        }
      } catch (error) {
        bb.log.warn(`Sandbox ${hostId} cache cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      }

      if (current.usedPct < DISK_WARN_THRESHOLD_PCT) return;

      try {
        const threads = extractThreads(await bb.sdk.threads.list({ hostId, limit: 100 }));
        const message = buildDiskWarningMessage(current, pruned);
        for (const thread of threads) {
          if ((thread.archivedAt ?? null) !== null || thread.status !== "active") continue;
          const prevWarn = lastWarnAt.get(thread.id);
          if (prevWarn !== undefined && now - prevWarn < DISK_WARN_COOLDOWN_MS) continue;
          lastWarnAt.set(thread.id, now);
          await bb.sdk.threads.send({
            threadId: thread.id,
            mode: "queue-if-active",
            input: [{ type: "text", text: message, mentions: [], visibility: "agent-only" }],
          });
        }
      } catch (error) {
        bb.log.warn(`Could not send disk warning to threads on ${hostId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
