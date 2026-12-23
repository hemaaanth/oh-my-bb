import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse, type FakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

const tunnel = vi.hoisted(() => {
  const stop = vi.fn(async () => undefined);
  const handle = (publicUrl: string) => ({
    publicUrl,
    reachable: Promise.resolve(),
    closed: new Promise<void>(() => undefined),
    stop,
  });
  return { stop, handle, start: vi.fn(async () => handle("https://first.example.test")) };
});
vi.mock("./tunnel.js", () => ({ startCloudflareTunnel: tunnel.start }));

// Lets a test make the row delete fail, as a busy database would.
const storeFaults = vi.hoisted(() => ({ failDelete: false }));
vi.mock("./share-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./share-store.js")>();
  return {
    ...actual,
    createShareStore: (database: Parameters<typeof actual.createShareStore>[0]) => {
      const store = actual.createShareStore(database);
      return {
        ...store,
        deleteShares(ids: readonly string[]) {
          if (storeFaults.failDelete) throw new Error("SQLITE_BUSY: database is locked");
          return store.deleteShares(ids);
        },
      };
    },
  };
});

import plugin, { PUBLIC_CONFIRM_RENDERER, REVOKE_NOT_SAVED_WARNING } from "./server.js";

afterEach(() => {
  vi.useRealTimers();
  tunnel.start.mockClear();
  tunnel.stop.mockClear();
  storeFaults.failDelete = false;
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((closed) => server.close(() => closed()));
  return port;
}

async function host(settings: Record<string, string> = {}) {
  return createFakePluginHost({
    pluginId: "session-share",
    settings: { viewerPort: String(await freePort()), ...settings },
    sdk: {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, title: `Session ${threadId}`, environmentId: null }),
        timeline: async () => ({ rows: [] }) as never,
      },
    },
  });
}

type Share = { id: string; publicUrl: string; localUrl: string; tunnelMode: string; addressChanged?: boolean };
type WayIn = "quick" | "custom";

type Pending = { tunnelMode: string; expiresAt: number; error: string | null };

function startRpc(instance: FakePluginHost, threadId: string, tunnelMode: WayIn) {
  return instance.harness.behavior.callRpc("start", { threadId, durationMinutes: 60, mode: "view", tunnelMode }) as
    Promise<{ share: Share | null; pending: Pending | null }>;
}

/** Wait until the public confirm form is open, and return it. */
async function confirmForm(instance: FakePluginHost) {
  await vi.waitFor(() => {
    expect(instance.harness.inspection.pendingInteractions.some((item) => item.rendererId === PUBLIC_CONFIRM_RENDERER)).toBe(true);
  });
  return instance.harness.inspection.pendingInteractions.find((item) => item.rendererId === PUBLIC_CONFIRM_RENDERER)!;
}

async function threadState(instance: FakePluginHost, threadId: string) {
  return await instance.harness.behavior.callRpc("status", { threadId }) as { share: Share | null; pending: Pending | null };
}

/** Start a public way in and approve it, as the owner would in the composer. */
async function approvedStart(instance: FakePluginHost, threadId: string, tunnelMode: WayIn): Promise<Share> {
  expect((await startRpc(instance, threadId, tunnelMode)).share).toBeNull();
  instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, { approve: true });
  let share: Share | null = null;
  await vi.waitFor(async () => {
    share = (await threadState(instance, threadId)).share;
    expect(share).not.toBeNull();
  });
  return share!;
}

/**
 * Replace the host's confirm with one the test answers by hand. It ignores the
 * abort signal, like an approve that was already on its way.
 */
function lateConfirm(instance: FakePluginHost) {
  const answer = Promise.withResolvers<{ outcome: "submitted"; value: unknown }>();
  instance.bb.ui.requestInput = (() => answer.promise) as never;
  return () => answer.resolve({ outcome: "submitted", value: { approve: true } });
}

/** What a CLI start reports when it was cancelled or superseded. */
const cancelled = { exitCode: 1, stderr: expect.stringMatching(/The start was cancelled/) };

/** Let the background start finish whatever it would do. */
const settle = () => new Promise((done) => setTimeout(done, 50));

describe("public confirm", () => {
  it("returns at once with a pending confirm, and opens the share only on approve", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const before = Date.now();
      // BB Connect ends an RPC with no answer after 30 s, so start must not wait.
      const started = await startRpc(instance, "thr_confirm", "quick");
      expect(started.share).toBeNull();
      expect(started.pending).toMatchObject({ tunnelMode: "quick", error: null });
      expect(started.pending!.expiresAt).toBeGreaterThanOrEqual(before + 5 * 60_000);
      expect((await threadState(instance, "thr_confirm")).pending).toMatchObject({ tunnelMode: "quick" });
      const form = await confirmForm(instance);
      expect(form).toMatchObject({ threadId: "thr_confirm", timeoutMs: 5 * 60_000, payload: { tunnelMode: "quick" } });
      // Nothing opens while the owner has not answered.
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
      instance.harness.behavior.submitInteraction(form.id, { approve: true });
      await vi.waitFor(async () => {
        const state = await threadState(instance, "thr_confirm");
        expect(state.share?.publicUrl).toMatch(/^https:\/\/first\.example\.test\/s\//);
        expect(state.pending).toBeNull();
      });
      expect(tunnel.start).toHaveBeenCalledTimes(1);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it.each([
    ["denied", { approve: false }],
    ["a string", "yes"],
    ["a truthy non-boolean", { approve: "true" }],
  ])("opens nothing when the answer is %s", async (_label, answer) => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      for (const tunnelMode of ["quick", "custom"] as const) {
        await startRpc(instance, `thr_${tunnelMode}`, tunnelMode);
        instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, answer as never);
        await vi.waitFor(async () => expect((await threadState(instance, `thr_${tunnelMode}`)).pending).toBeNull());
      }
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("opens nothing when the owner cancels the form or it expires", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      await startRpc(instance, "thr_cancel", "custom");
      instance.harness.behavior.cancelInteraction((await confirmForm(instance)).id);
      await vi.waitFor(async () => expect((await threadState(instance, "thr_cancel")).pending).toBeNull());

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const expired = instance.harness.behavior.runCli(["start", "thr_expire", "--tunnel", "quick"], {} as never);
      await confirmForm(instance);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(await expired).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(/did not approve/) });
      expect(instance.harness.inspection.pendingInteractions).toEqual([]);
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("Cancel in the dialog closes the confirm, and a later approve opens nothing", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      // The real host's form: Cancel aborts it.
      await startRpc(instance, "thr_dialog", "quick");
      await confirmForm(instance);
      expect(await instance.harness.behavior.callRpc("cancelStart", { threadId: "thr_dialog" })).toEqual({ cancelled: true });
      expect(instance.harness.inspection.pendingInteractions).toEqual([]);
      expect((await threadState(instance, "thr_dialog")).pending).toBeNull();
      expect(await instance.harness.behavior.callRpc("cancelStart", { threadId: "thr_dialog" })).toEqual({ cancelled: false });

      // An approve that was already on its way when Cancel came.
      const approve = lateConfirm(instance);
      await startRpc(instance, "thr_late", "quick");
      await instance.harness.behavior.callRpc("cancelStart", { threadId: "thr_late" });
      approve();
      await settle();
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("a second start replaces the first: approving the first opens nothing", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const approveFirst = lateConfirm(instance);
      await startRpc(instance, "thr_twice", "quick");
      const approveSecond = lateConfirm(instance);
      expect((await startRpc(instance, "thr_twice", "custom")).pending).toMatchObject({ tunnelMode: "custom" });
      approveFirst();
      await settle();
      expect(tunnel.start).not.toHaveBeenCalled();
      expect((await threadState(instance, "thr_twice")).pending).toMatchObject({ tunnelMode: "custom" });
      approveSecond();
      // The custom way in has no hostname here, so it fails; the dialog shows why.
      await vi.waitFor(async () => expect((await threadState(instance, "thr_twice")).pending?.error).toBeTruthy());
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("a CLI start the caller abandoned opens nothing, even if the owner then approves", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const approve = lateConfirm(instance);
      const caller = new AbortController();
      const run = instance.harness.behavior.runCli(["start", "thr_cli", "--tunnel", "quick"], { signal: caller.signal } as never);
      caller.abort();
      approve();
      expect(await run).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(/did not approve|cancelled/) });
      await settle();
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("a plugin restart with a pending confirm opens nothing", async () => {
    let instance = await host();
    try {
      await plugin(instance.bb);
      const approve = lateConfirm(instance);
      await startRpc(instance, "thr_restart", "quick");
      instance = await instance.harness.lifecycle.reload(plugin);
      approve();
      await settle();
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await threadState(instance, "thr_restart")).toMatchObject({ share: null, pending: null });
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });
});

describe("ways in", () => {
  it("shows each Cloudflare way in as not available, with a reason, when cloudflared is missing", async () => {
    const missing = mkdtempSync(join(tmpdir(), "no-cloudflared-"));
    const instance = await host({ cloudflaredPath: join(missing, "cloudflared") });
    try {
      await plugin(instance.bb);
      const { waysIn } = (await instance.harness.behavior.callRpc("status", { threadId: "thr_status" })) as {
        waysIn: Record<string, { available: boolean; reason: string | null }>;
      };
      expect(waysIn).toEqual({
        quick: { available: false, reason: "cloudflared is not installed." },
        custom: { available: false, reason: "cloudflared is not installed." },
      });
      const cli = await instance.harness.behavior.runCli(["status", "thr_status"], {} as never) as { stdout: string };
      expect(cli.stdout).toContain("quick: not available. cloudflared is not installed.");
    } finally {
      await instance.harness.lifecycle.dispose();
      rmSync(missing, { recursive: true, force: true });
    }
  });

  it("refuses a removed way in from the CLI and the RPC, and asks nothing", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      for (const removed of ["funnel", "serve"]) {
        expect(await instance.harness.behavior.runCli(["start", "thr_removed", "--tunnel", removed], {} as never))
          .toMatchObject({ exitCode: 2, stderr: "--tunnel must be quick or custom.\n" });
        await expect(startRpc(instance, "thr_removed", removed as WayIn)).rejects.toThrow();
      }
      expect(instance.harness.inspection.pendingInteractions).toEqual([]);
      expect(tunnel.start).not.toHaveBeenCalled();
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("revoke warns when the revoke cannot be saved", async () => {
    const instance = await host();
    const kv = instance.bb.storage.kv;
    const set = kv.set.bind(kv);
    let failSet = false;
    kv.set = (async (key: string, value: unknown) => {
      if (failSet && key.startsWith("revoked-share:")) throw new Error("SQLITE_BUSY: database is locked");
      return set(key, value as never);
    }) as typeof kv.set;
    try {
      await plugin(instance.bb);
      const share = await approvedStart(instance, "thr_unsaved", "quick");
      storeFaults.failDelete = true;
      failSet = true;
      const { warning } = await instance.harness.behavior.callRpc("revoke", { shareId: share.id }) as { warning?: string };
      expect(warning).toBe(REVOKE_NOT_SAVED_WARNING);
    } finally {
      storeFaults.failDelete = false;
      await instance.harness.lifecycle.dispose();
    }
  });
});

describe("cancel during start", () => {
  /** The CLI start, approved by the owner. The test aborts `caller` at one step. */
  async function cliStart(instance: FakePluginHost, threadId: string, tunnelMode: WayIn, caller: AbortController) {
    const run = instance.harness.behavior.runCli(["start", threadId, "--tunnel", tunnelMode], { signal: caller.signal } as never) as
      Promise<{ exitCode: number; stderr?: string }>;
    instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, { approve: true });
    return await run;
  }

  it("while the listener opens: no listener, no tunnel, no share, non-zero exit", async () => {
    const viewerPort = await freePort();
    const instance = await host({ viewerPort: String(viewerPort) });
    const original = NetServer.prototype.listen;
    try {
      await plugin(instance.bb);
      const caller = new AbortController();
      // Abort during the first listen: the viewer listener for the quick way in.
      NetServer.prototype.listen = function (this: NetServer, ...args: unknown[]) {
        NetServer.prototype.listen = original;
        caller.abort();
        return (original as (...a: unknown[]) => NetServer).apply(this, args);
      } as typeof original;
      expect(await cliStart(instance, "thr_listen", "quick", caller)).toMatchObject(cancelled);
      expect(tunnel.start).not.toHaveBeenCalled();
      await expect(fetch(`http://127.0.0.1:${viewerPort}/`)).rejects.toThrow();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      NetServer.prototype.listen = original;
      await instance.harness.lifecycle.dispose();
    }
  });

  it("while the tunnel spawns: the tunnel and listener stop, no share, non-zero exit", async () => {
    const viewerPort = await freePort();
    const instance = await host({ viewerPort: String(viewerPort) });
    try {
      await plugin(instance.bb);
      const caller = new AbortController();
      tunnel.start.mockImplementationOnce(async () => {
        caller.abort();
        return tunnel.handle("https://first.example.test");
      });
      expect(await cliStart(instance, "thr_spawn", "quick", caller)).toMatchObject(cancelled);
      expect(tunnel.start).toHaveBeenCalledTimes(1);
      expect(tunnel.stop).toHaveBeenCalledTimes(1);
      await expect(fetch(`http://127.0.0.1:${viewerPort}/`)).rejects.toThrow();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("a replacement start cancelled while queued leaves the current share live", async () => {
    const instance = await host({ customHostname: "share.example.com", tunnelToken: "test-token" });
    try {
      await plugin(instance.bb);
      const kept = await approvedStart(instance, "thr_keep", "quick");
      // Another owner action holds the queue while the replacement waits.
      const hold = Promise.withResolvers<void>();
      tunnel.start.mockImplementationOnce(async () => {
        await hold.promise;
        return tunnel.handle("https://share.example.com");
      });
      await startRpc(instance, "thr_block", "custom");
      instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, { approve: true });
      await vi.waitFor(() => expect(tunnel.start).toHaveBeenCalledTimes(2));
      const caller = new AbortController();
      const run = instance.harness.behavior.runCli(["start", "thr_keep", "--tunnel", "quick"], { signal: caller.signal } as never);
      instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, { approve: true });
      await settle();
      caller.abort();
      // The queued start sees the abort when its turn comes.
      hold.resolve();
      expect(await run).toMatchObject(cancelled);
      expect((await threadState(instance, "thr_keep")).share).toMatchObject({ id: kept.id });
      expect(tunnel.stop).not.toHaveBeenCalled();
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });
});


describe("a newer start or stop supersedes a pending public start", () => {
  it("Quick pending, then a custom start: approving the Quick request opens nothing", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      await startRpc(instance, "thr_super", "quick");
      const form = await confirmForm(instance);
      expect((await startRpc(instance, "thr_super", "custom")).pending).toMatchObject({ tunnelMode: "custom" });
      // The superseded form is closed. The owner sees it expired.
      expect(instance.harness.inspection.pendingInteractions.map((item) => item.id)).not.toContain(form.id);
      expect(() => instance.harness.behavior.submitInteraction(form.id, { approve: true })).toThrow();
      await instance.harness.behavior.callRpc("cancelStart", { threadId: "thr_super" });
      // An approve that was already on its way opens nothing either.
      const approve = lateConfirm(instance);
      await startRpc(instance, "thr_super2", "quick");
      await instance.harness.behavior.callRpc("cancelStart", { threadId: "thr_super2" });
      await startRpc(instance, "thr_super2", "custom");
      approve();
      await settle();
      expect(tunnel.start).not.toHaveBeenCalled();
      expect((await threadState(instance, "thr_super")).pending).toBeNull();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("Quick pending, then Stop: approving the Quick request opens nothing", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const approve = lateConfirm(instance);
      await startRpc(instance, "thr_stop_pending", "quick");
      expect((await threadState(instance, "thr_stop_pending")).pending).toMatchObject({ tunnelMode: "quick" });
      expect(await instance.harness.behavior.callRpc("stop", { threadId: "thr_stop_pending" })).toEqual({ stopped: false });
      expect((await threadState(instance, "thr_stop_pending")).pending).toBeNull();
      approve();
      await settle();
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("a CLI start waiting for the owner is superseded by a stop, and exits non-zero", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const run = instance.harness.behavior.runCli(["start", "thr_cli_super", "--tunnel", "quick"], {} as never);
      await confirmForm(instance);
      await instance.harness.behavior.runCli(["stop", "thr_cli_super"], {} as never);
      expect(await run).toMatchObject(cancelled);
      expect(instance.harness.inspection.pendingInteractions).toEqual([]);
      expect(tunnel.start).not.toHaveBeenCalled();
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });
});

describe("quick tunnel address change", () => {
  it("tells the owner the new address after a restart, and to resend unsent links", async () => {
    let instance = await host();
    try {
      await plugin(instance.bb);
      const share = await approvedStart(instance, "thr_moved", "quick");
      expect(share.addressChanged).toBeUndefined();

      tunnel.start.mockResolvedValueOnce(tunnel.handle("https://second.example.test"));
      instance = await instance.harness.lifecycle.reload(plugin);
      const service = instance.harness.behavior.runService("restore-shares");
      await vi.waitFor(async () => {
        const status = (await instance.harness.behavior.callRpc("status", { threadId: "thr_moved" })) as { share: Share | null };
        expect(status.share).toMatchObject({ publicUrl: `https://second.example.test/s/${share.id}/`, addressChanged: true });
      });
      // A restore is not a new public start, so it asks nothing.
      expect(instance.harness.inspection.pendingInteractions).toEqual([]);
      const cli = await instance.harness.behavior.runCli(["status", "thr_moved"], {} as never) as { stdout: string };
      expect(cli.stdout).toContain("https://second.example.test");
      expect(cli.stdout).toContain("resend them");
      service.controller.abort();
      await service.done;
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });
});
