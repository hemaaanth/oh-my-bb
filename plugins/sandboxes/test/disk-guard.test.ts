import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import {
  createSandboxDiskGuard,
  DISK_CHECK_INTERVAL_MS,
  DISK_WARN_COOLDOWN_MS,
  parseDfRoot,
  SAFE_CACHE_CLEANUP_COMMAND,
} from "../src/provider/disk-guard.js";

const dfOut = (pct: number, totalGiB = 84) => {
  const totalKiB = Math.round(totalGiB * 1024 * 1024);
  const usedKiB = Math.round((totalKiB * pct) / 100);
  const availKiB = totalKiB - usedKiB;
  return `Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/vda1       ${totalKiB}  ${usedKiB}  ${availKiB}      ${pct}% /\n`;
};

describe("sandbox disk guard", () => {
  it("parses POSIX df -Pk / output", () => {
    const parsed = parseDfRoot(dfOut(86, 84));
    expect(parsed?.usedPct).toBe(86);
    expect(parsed?.totalKiB).toBe(84 * 1024 * 1024);
    expect(parseDfRoot("not df output")).toBeNull();
  });

  it("does nothing when disk usage is below 75%", async () => {
    const send = vi.fn(async (_args: unknown) => ({}));
    const fake = createFakePluginHost({ pluginId: "sandboxes", sdk: { threads: { send } } });
    const runCommand = vi.fn(async (_args: { command: string }) => ({ exitCode: 0, output: dfOut(62) }));
    const guard = createSandboxDiskGuard(fake.bb, { runCommand });

    await guard.checkHost("host_1", 10_000);
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(runCommand.mock.calls[0]![0].command).toBe("df -Pk /");
    expect(send).not.toHaveBeenCalled();

    // Respects 5-minute check interval.
    await guard.checkHost("host_1", 10_000 + DISK_CHECK_INTERVAL_MS - 1);
    expect(runCommand).toHaveBeenCalledTimes(1);
    await fake.harness.dispose();
  });

  it("prunes caches at >=75% and stays silent if cleanup drops disk below 80%", async () => {
    const send = vi.fn(async (_args: unknown) => ({}));
    const fake = createFakePluginHost({ pluginId: "sandboxes", sdk: { threads: { send } } });
    const runCommand = vi.fn(async ({ command }: { command: string }) => ({
      exitCode: 0,
      output: command === "df -Pk /" ? dfOut(82) : dfOut(71),
    }));
    const guard = createSandboxDiskGuard(fake.bb, { runCommand });

    await guard.checkHost("host_1", 10_000);
    expect(runCommand).toHaveBeenCalledTimes(2);
    expect(runCommand.mock.calls[1]![0].command).toBe(SAFE_CACHE_CLEANUP_COMMAND);
    expect(send).not.toHaveBeenCalled();
    await fake.harness.dispose();
  });

  it("warns active non-archived threads once per cooldown when disk stays >=80% after cleanup", async () => {
    const send = vi.fn(async (_args: unknown) => ({}));
    const fake = createFakePluginHost({
      pluginId: "sandboxes",
      sdk: {
        threads: {
          list: vi.fn(async () => ({
            items: [
              { id: "thr_active", status: "active", archivedAt: null },
              { id: "thr_idle", status: "idle", archivedAt: null },
              { id: "thr_archived", status: "active", archivedAt: 1234 },
            ],
          })),
          send,
        },
      },
    });
    const runCommand = vi.fn(async (_args: { command: string }) => ({ exitCode: 0, output: dfOut(86, 84) }));
    const guard = createSandboxDiskGuard(fake.bb, { runCommand });

    const t0 = 1_000_000;
    await guard.checkHost("host_1", t0);
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0]![0] as { threadId: string; mode: string; input: Array<{ text: string; visibility?: string }> };
    expect(sent).toMatchObject({
      threadId: "thr_active",
      mode: "queue-if-active",
    });
    expect(sent.input[0]!.visibility).toBe("agent-only");
    expect(sent.input[0]!.text).toContain("86% full");
    expect(sent.input[0]!.text).toContain("even after pruning disposable package caches");

    // Next check after 5m still prunes, but does NOT re-warn within 30m cooldown.
    await guard.checkHost("host_1", t0 + DISK_CHECK_INTERVAL_MS);
    expect(send).toHaveBeenCalledTimes(1);

    // After 30m cooldown, warns again if still >=80%.
    await guard.checkHost("host_1", t0 + DISK_WARN_COOLDOWN_MS);
    expect(send).toHaveBeenCalledTimes(2);
    await fake.harness.dispose();
  });
});
