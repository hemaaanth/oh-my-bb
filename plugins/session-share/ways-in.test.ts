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

import plugin, { CLI_READY_WAIT_MS, PUBLIC_CONFIRM_RENDERER, REVOKE_NOT_SAVED_WARNING, SETUP_MISSING_ERROR } from "./server.js";

afterEach(() => {
  vi.useRealTimers();
  tunnel.start.mockClear();
  tunnel.stop.mockClear();
  storeFaults.failDelete = false;
  threadHolds.clear();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((closed) => server.close(() => closed()));
  return port;
}

/** A thread lookup waits on its hold. startShare looks up the thread inside the owner queue. */
const threadHolds = new Map<string, Promise<void>>();

const SHARING = { customHostname: "share.example.com", tunnelToken: "test-token" };

async function host(settings: Record<string, string> = SHARING) {
  return createFakePluginHost({
    pluginId: "session-share",
    settings: { viewerPort: String(await freePort()), ...settings },
    sdk: {
      threads: {
        get: async ({ threadId }) => {
          await threadHolds.get(threadId);
          return makeThreadResponse({ id: threadId, title: `Session ${threadId}`, environmentId: null });
        },
        timeline: async () => ({ rows: [] }) as never,
      },
    },
  });
}

type Share = { id: string; publicUrl: string; localUrl: string; ready: boolean };

type Pending = { expiresAt: number; error: string | null };

function startRpc(instance: FakePluginHost, threadId: string) {
  return instance.harness.behavior.callRpc("start", { threadId, durationMinutes: 60, mode: "view" }) as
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
  return await instance.harness.behavior.callRpc("status", { threadId }) as
    { share: Share | null; pending: Pending | null; unavailableReason: string | null };
}

/** Start a share and approve it, as the owner would in the composer. */
async function approvedStart(instance: FakePluginHost, threadId: string): Promise<Share> {
  expect((await startRpc(instance, threadId)).share).toBeNull();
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
      const started = await startRpc(instance, "thr_confirm");
      expect(started.share).toBeNull();
      expect(started.pending).toMatchObject({ error: null });
      expect(started.pending!.expiresAt).toBeGreaterThanOrEqual(before + 5 * 60_000);
      expect((await threadState(instance, "thr_confirm")).pending).not.toBeNull();
      const form = await confirmForm(instance);
      expect(form).toMatchObject({ threadId: "thr_confirm", timeoutMs: 5 * 60_000, payload: {} });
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
      await startRpc(instance, "thr_answer");
      instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, answer as never);
      await vi.waitFor(async () => expect((await threadState(instance, "thr_answer")).pending).toBeNull());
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
      await startRpc(instance, "thr_cancel");
      instance.harness.behavior.cancelInteraction((await confirmForm(instance)).id);
      await vi.waitFor(async () => expect((await threadState(instance, "thr_cancel")).pending).toBeNull());

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const expired = instance.harness.behavior.runCli(["start", "thr_expire"], {} as never);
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
      await startRpc(instance, "thr_dialog");
      await confirmForm(instance);
      expect(await instance.harness.behavior.callRpc("cancelStart", { threadId: "thr_dialog" })).toEqual({ cancelled: true });
      expect(instance.harness.inspection.pendingInteractions).toEqual([]);
      expect((await threadState(instance, "thr_dialog")).pending).toBeNull();
      expect(await instance.harness.behavior.callRpc("cancelStart", { threadId: "thr_dialog" })).toEqual({ cancelled: false });

      // An approve that was already on its way when Cancel came.
      const approve = lateConfirm(instance);
      await startRpc(instance, "thr_late");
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
      const first = (await startRpc(instance, "thr_twice")).pending!;
      const approveSecond = lateConfirm(instance);
      const second = (await startRpc(instance, "thr_twice")).pending!;
      expect(second.expiresAt).toBeGreaterThanOrEqual(first.expiresAt);
      approveFirst();
      await settle();
      expect(tunnel.start).not.toHaveBeenCalled();
      expect((await threadState(instance, "thr_twice")).pending).not.toBeNull();
      approveSecond();
      await vi.waitFor(async () => expect((await threadState(instance, "thr_twice")).share).not.toBeNull());
      expect(tunnel.start).toHaveBeenCalledTimes(1);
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
      const run = instance.harness.behavior.runCli(["start", "thr_cli"], { signal: caller.signal } as never);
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
      await startRpc(instance, "thr_restart");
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

describe("setup", () => {
  it.each([
    ["no hostname or token", {}],
    ["no token", { customHostname: "share.example.com" }],
    ["no hostname", { tunnelToken: "test-token" }],
  ])("with %s, sharing is not available and start fails fast with the setup page", async (_label, settings) => {
    const instance = await host(settings);
    try {
      await plugin(instance.bb);
      expect((await threadState(instance, "thr_setup")).unavailableReason).toMatch(/custom tunnel hostname and a Cloudflare tunnel token/);
      const status = await instance.harness.behavior.runCli(["status", "thr_setup"], {} as never) as { stdout: string };
      expect(status.stdout).toContain("Sharing: not available.");
      expect(status.stdout).toContain("/plugins/session-share/setup");

      expect(SETUP_MISSING_ERROR).toContain("/plugins/session-share/setup");
      await expect(startRpc(instance, "thr_setup")).rejects.toThrow(SETUP_MISSING_ERROR);
      expect(await instance.harness.behavior.runCli(["start", "thr_setup"], {} as never))
        .toMatchObject({ exitCode: 1, stderr: SETUP_MISSING_ERROR });
      // No confirm, no listener, no tunnel, no share.
      expect(instance.harness.inspection.pendingInteractions).toEqual([]);
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("says sharing is not available when cloudflared is missing", async () => {
    const missing = mkdtempSync(join(tmpdir(), "no-cloudflared-"));
    const instance = await host({ ...SHARING, cloudflaredPath: join(missing, "cloudflared") });
    try {
      await plugin(instance.bb);
      expect((await threadState(instance, "thr_status")).unavailableReason).toBe("cloudflared is not installed.");
      const cli = await instance.harness.behavior.runCli(["status", "thr_status"], {} as never) as { stdout: string };
      expect(cli.stdout).toContain("Sharing: not available. cloudflared is not installed.");
    } finally {
      await instance.harness.lifecycle.dispose();
      rmSync(missing, { recursive: true, force: true });
    }
  });

  it("refuses a way in from the CLI and the RPC, and asks nothing", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      for (const removed of ["quick", "custom", "funnel", "serve"]) {
        expect(await instance.harness.behavior.runCli(["start", "thr_removed", "--tunnel", removed], {} as never))
          .toMatchObject({ exitCode: 2, stderr: expect.stringContaining("--tunnel was removed in 0.10.0") });
        await expect(instance.harness.behavior.callRpc("start", {
          threadId: "thr_removed", durationMinutes: 60, mode: "view", tunnelMode: removed,
        })).rejects.toThrow();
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
      const share = await approvedStart(instance, "thr_unsaved");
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
  async function cliStart(instance: FakePluginHost, threadId: string, caller: AbortController) {
    const run = instance.harness.behavior.runCli(["start", threadId], { signal: caller.signal } as never) as
      Promise<{ exitCode: number; stderr?: string }>;
    instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, { approve: true });
    return await run;
  }

  it("while the listener opens: no listener, no tunnel, no share, non-zero exit", async () => {
    const viewerPort = await freePort();
    const instance = await host({ ...SHARING, viewerPort: String(viewerPort) });
    const original = NetServer.prototype.listen;
    try {
      await plugin(instance.bb);
      const caller = new AbortController();
      // Abort during the first listen: the viewer listener for the way in.
      NetServer.prototype.listen = function (this: NetServer, ...args: unknown[]) {
        NetServer.prototype.listen = original;
        caller.abort();
        return (original as (...a: unknown[]) => NetServer).apply(this, args);
      } as typeof original;
      expect(await cliStart(instance, "thr_listen", caller)).toMatchObject(cancelled);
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
    const instance = await host({ ...SHARING, viewerPort: String(viewerPort) });
    try {
      await plugin(instance.bb);
      const caller = new AbortController();
      tunnel.start.mockImplementationOnce(async () => {
        caller.abort();
        return tunnel.handle("https://first.example.test");
      });
      expect(await cliStart(instance, "thr_spawn", caller)).toMatchObject(cancelled);
      expect(tunnel.start).toHaveBeenCalledTimes(1);
      expect(tunnel.stop).toHaveBeenCalledTimes(1);
      await expect(fetch(`http://127.0.0.1:${viewerPort}/`)).rejects.toThrow();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("a replacement start cancelled while queued leaves the current share live", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const kept = await approvedStart(instance, "thr_keep");
      // Another owner action holds the queue while the replacement waits.
      const hold = Promise.withResolvers<void>();
      threadHolds.set("thr_block", hold.promise);
      await startRpc(instance, "thr_block");
      instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, { approve: true });
      await settle();
      const caller = new AbortController();
      const run = instance.harness.behavior.runCli(["start", "thr_keep"], { signal: caller.signal } as never);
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
  it("a start pending, then a new start: approving the first request opens nothing", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      await startRpc(instance, "thr_super");
      const form = await confirmForm(instance);
      expect((await startRpc(instance, "thr_super")).pending).toMatchObject({ error: null });
      // The superseded form is closed. The owner sees it expired.
      expect(instance.harness.inspection.pendingInteractions.map((item) => item.id)).not.toContain(form.id);
      expect(() => instance.harness.behavior.submitInteraction(form.id, { approve: true })).toThrow();
      await instance.harness.behavior.callRpc("cancelStart", { threadId: "thr_super" });
      // An approve that was already on its way opens nothing either.
      const approve = lateConfirm(instance);
      await startRpc(instance, "thr_super2");
      await instance.harness.behavior.callRpc("cancelStart", { threadId: "thr_super2" });
      lateConfirm(instance);
      await startRpc(instance, "thr_super2");
      approve();
      await settle();
      expect(tunnel.start).not.toHaveBeenCalled();
      expect((await threadState(instance, "thr_super")).pending).toBeNull();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("a start pending, then Stop: approving the request opens nothing", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const approve = lateConfirm(instance);
      await startRpc(instance, "thr_stop_pending");
      expect((await threadState(instance, "thr_stop_pending")).pending).not.toBeNull();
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
      const run = instance.harness.behavior.runCli(["start", "thr_cli_super"], {} as never);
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

describe("Ready", () => {
  /** A tunnel whose public URL does not answer until the test says so. */
  function slowTunnel() {
    const answer = Promise.withResolvers<void>();
    tunnel.start.mockImplementationOnce(async () => ({ ...tunnel.handle("https://share.example.com"), reachable: answer.promise }));
    return answer.resolve;
  }

  it("the CLI says Ready once the share is Ready, and prints no bare link", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const run = instance.harness.behavior.runCli(["start", "thr_cli_ready"], {} as never) as Promise<{ exitCode: number; stdout: string }>;
      instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, { approve: true });
      const result = await run;
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Ready");
      expect(result.stdout).not.toContain("first.example.test");
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("a slow check shows no link, keeps the tunnel and the URL, and becomes Ready when the host answers", async () => {
    const instance = await host();
    const answer = slowTunnel();
    try {
      await plugin(instance.bb);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const run = instance.harness.behavior.runCli(["start", "thr_slow"], {} as never) as
        Promise<{ exitCode: number; stdout: string; stderr: string }>;
      instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, { approve: true });
      await vi.waitFor(async () => expect((await threadState(instance, "thr_slow")).share).not.toBeNull());
      const preparing = (await threadState(instance, "thr_slow")).share!;
      expect(preparing.ready).toBe(false);

      // While preparing: no link in the CLI, and no guest invite link.
      const status = await instance.harness.behavior.runCli(["status", "thr_slow"], {} as never) as { stdout: string };
      expect(status.stdout).not.toContain("share.example.com");
      expect(status.stdout).toContain("add guests once the share is Ready.");
      await expect(instance.harness.behavior.callRpc("addGuest", { shareId: preparing.id, name: "Ann", role: "viewer" }))
        .rejects.toThrow(/still preparing/);
      expect(await instance.harness.behavior.runCli(["guest", "thr_slow", "--name", "Ann"], {} as never))
        .toMatchObject({ exitCode: 1, stderr: expect.stringMatching(/still preparing/) });

      // The CLI gives up waiting with a clear message, and prints no link.
      await vi.advanceTimersByTimeAsync(CLI_READY_WAIT_MS + 1_000);
      const result = await run;
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/did not answer within 90 seconds/);
      expect(result.stdout).not.toContain("share.example.com");

      // A slow check never stops the tunnel. The owner sees no URL yet.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(tunnel.stop).not.toHaveBeenCalled();
      expect(tunnel.start).toHaveBeenCalledTimes(1);
      expect(preparing.publicUrl).toBe("");
      expect((await threadState(instance, "thr_slow")).share).toMatchObject({ publicUrl: "", ready: false });

      // The host answers: the share is Ready and invite links work.
      answer();
      const url = `https://share.example.com/s/${preparing.id}/`;
      await vi.waitFor(async () => expect((await threadState(instance, "thr_slow")).share).toMatchObject({
        publicUrl: url, ready: true,
      }));
      const ready = await instance.harness.behavior.runCli(["guest", "thr_slow", "--name", "Ann"], {} as never) as { stdout: string };
      expect(ready.stdout).toContain(`${url}#invite=`);
      expect(tunnel.start).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await instance.harness.lifecycle.dispose();
    }
  });
});

describe("tunnel recovery", () => {
  /** A tunnel that answers at once. The test ends its cloudflared by hand. */
  function exitingTunnel(publicUrl = "https://share.example.com") {
    const exit = Promise.withResolvers<void>();
    const stop = vi.fn(async () => undefined);
    tunnel.start.mockImplementationOnce(async () => ({ ...tunnel.handle(publicUrl), closed: exit.promise, stop }));
    return { exit: exit.resolve, stop };
  }

  const hostnames = () => tunnel.start.mock.calls.map((call) => (call as unknown as [{ customHostname: string }])[0].customHostname);

  it("clears Ready at once on a cloudflared exit and restarts on the live shares' hostname", async () => {
    const instance = await host();
    const first = exitingTunnel();
    try {
      await plugin(instance.bb);
      const share = await approvedStart(instance, "thr_live");
      await vi.waitFor(async () => expect((await threadState(instance, "thr_live")).share?.ready).toBe(true));
      // A changed hostname applies only to new shares.
      await instance.harness.behavior.setSettings({ customHostname: "other.example.com" });
      // Another start holds the owner queue.
      const hold = Promise.withResolvers<void>();
      threadHolds.set("thr_busy", hold.promise);
      await startRpc(instance, "thr_busy");
      instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, { approve: true });
      await settle();

      first.exit();
      await vi.waitFor(async () => expect((await threadState(instance, "thr_live")).share).toMatchObject({ ready: false, publicUrl: "" }));
      expect(tunnel.start).toHaveBeenCalledTimes(1);

      hold.resolve();
      await vi.waitFor(() => expect(tunnel.start).toHaveBeenCalledTimes(2));
      expect(hostnames()).toEqual(["share.example.com", "share.example.com"]);
      await vi.waitFor(async () => expect((await threadState(instance, "thr_live")).share).toMatchObject({
        ready: true, publicUrl: `https://share.example.com/s/${share.id}/`,
      }));
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("stops recovery when the last share is revoked", async () => {
    const instance = await host();
    const first = exitingTunnel();
    const warn = vi.spyOn(instance.bb.log, "warn");
    try {
      await plugin(instance.bb);
      const share = await approvedStart(instance, "thr_last");
      // The restart is slow. The owner revokes the last share meanwhile.
      const restart = Promise.withResolvers<ReturnType<typeof tunnel.handle>>();
      const restartStop = vi.fn(async () => undefined);
      tunnel.start.mockImplementationOnce(() => restart.promise);
      first.exit();
      await vi.waitFor(() => expect(tunnel.start).toHaveBeenCalledTimes(2));
      expect(await instance.harness.behavior.callRpc("revoke", { shareId: share.id })).toEqual({ stopped: true });
      // The start still connecting is told to stop at once.
      expect((tunnel.start.mock.calls[1] as unknown as [{ signal: AbortSignal }])[0].signal.aborted).toBe(true);
      restart.resolve({ ...tunnel.handle("https://share.example.com"), stop: restartStop });

      // The new cloudflared stops at once, and no retry starts another.
      await vi.waitFor(() => expect(restartStop).toHaveBeenCalled());
      await settle();
      expect(tunnel.start).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("automatic retries"));
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("starts every tunnel on the live shares' hostname until no share is left", async () => {
    const instance = await host();
    const first = exitingTunnel();
    const warn = vi.spyOn(instance.bb.log, "warn");
    try {
      await plugin(instance.bb);
      const live = await approvedStart(instance, "thr_old_host");
      await instance.harness.behavior.setSettings({ customHostname: "other.example.com" });
      // Recovery fails three times and gives up.
      for (let index = 0; index < 3; index += 1) {
        tunnel.start.mockImplementationOnce(async () => {
          throw new Error("cloudflared exited before the tunnel was ready");
        });
      }
      first.exit();
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("automatic retries")), { timeout: 8_000 });
      // A new share while the old one is live keeps the old hostname.
      const second = await approvedStart(instance, "thr_new_share");
      expect(hostnames()).toEqual(Array(5).fill("share.example.com"));
      // With no share left, the new setting applies.
      await instance.harness.behavior.callRpc("revoke", { shareId: live.id });
      await instance.harness.behavior.callRpc("revoke", { shareId: second.id });
      await approvedStart(instance, "thr_after");
      expect(hostnames().at(-1)).toBe("other.example.com");
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("starts no retry after the last share is revoked during a failed restart", async () => {
    const instance = await host();
    const first = exitingTunnel();
    try {
      await plugin(instance.bb);
      const share = await approvedStart(instance, "thr_failed");
      const restart = Promise.withResolvers<never>();
      tunnel.start.mockImplementationOnce(() => restart.promise);
      first.exit();
      await vi.waitFor(() => expect(tunnel.start).toHaveBeenCalledTimes(2));
      await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
      restart.reject(new Error("cloudflared exited before the tunnel was ready"));
      await new Promise((done) => setTimeout(done, 1_500));
      expect(tunnel.start).toHaveBeenCalledTimes(2);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });
});
