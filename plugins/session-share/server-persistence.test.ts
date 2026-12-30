import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import {
  createFakePluginHost as createRawFakePluginHost,
  makeThreadResponse,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

const tunnel = vi.hoisted(() => {
  const stop = vi.fn(async () => undefined);
  return {
    stop,
    start: vi.fn(async () => ({
      publicUrl: "https://share.example.test",
      reachable: Promise.resolve(),
      closed: new Promise<void>(() => undefined),
      stop,
    })),
  };
});

vi.mock("./tunnel.js", () => ({ startCloudflareTunnel: tunnel.start }));

// Lets a test make the row delete fail, as a busy or broken database would.
const storeFaults = vi.hoisted(() => ({ failDelete: false, failRead: false }));
vi.mock("./share-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./share-store.js")>();
  return {
    ...actual,
    createShareStore: (database: Parameters<typeof actual.createShareStore>[0]) => {
      const store = actual.createShareStore(database);
      return {
        ...store,
        getByThread(threadId: string) {
          if (storeFaults.failRead) throw new Error("SQLITE_IOERR: disk I/O error");
          return store.getByThread(threadId);
        },
        get(id: string) {
          if (storeFaults.failRead) throw new Error("SQLITE_IOERR: disk I/O error");
          return store.get(id);
        },
        deleteShares(ids: readonly string[]) {
          if (storeFaults.failDelete) throw new Error("SQLITE_BUSY: database is locked");
          return store.deleteShares(ids);
        },
      };
    },
  };
});

import { rpcContract } from "./contract.js";
import { PREVIEW_ERROR_HEADERS } from "./preview-contract.js";
import plugin, {
  chatRowTitle, CUT_OFF_NOT_CONFIRMED_WARNING, GUEST_TONE_TINTS, MAX_PASS_REVOKES_IN_FLIGHT, MAX_PENDING_PASS_REVOKES, PASS_ISSUE_DEADLINE_MS, PASS_NOT_CONFIRMED_WARNING, PASS_REVOKE_MAX_AGE_MS, PASS_REVOKE_NOT_SAVED_WARNING,
  PINPOINT_PASS_TTL_MS, PINPOINT_REVIEW_MIN_VERSION, PINPOINT_UPDATE_ERROR, pinpointSupportsReview, REVOKE_NOT_SAVED_WARNING,
} from "./server.js";
import { createShareStore, MAX_CHAT_MESSAGES_PER_SHARE, SHARE_MIGRATIONS } from "./share-store.js";

// Ports come from below the kernel's ephemeral range (32768+ on Linux). A port taken
// with listen(0) and then freed can go to the next listen(0), such as a guest
// server's local listener, before the test binds it. Each port is given out once.
const givenPorts = new Set<number>();
async function availablePort(): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    if (givenPorts.has(port)) continue;
    const server = createServer();
    const bound = await new Promise<boolean>((done) => {
      server.once("listening", () => done(true));
      server.once("error", () => done(false));
      server.listen(port, "127.0.0.1");
    });
    if (!bound) continue;
    await new Promise<void>((closed) => server.close(() => closed()));
    givenPorts.add(port);
    return port;
  }
  throw new Error("Could not reserve a test port");
}

/** Answer `start`'s public confirm as the owner would. `answer: null` leaves it open. */
async function answerConfirm<T>(instance: FakePluginHost, run: Promise<T>, answer: unknown = { approve: true }): Promise<T> {
  let settled = false;
  void run.then(() => { settled = true; }, () => { settled = true; });
  // Microtasks only, so tests with fake timers still see the form.
  for (let turn = 0; turn < 10_000 && !settled && answer !== null; turn += 1) {
    const form = instance.harness.inspection.pendingInteractions.find((item) => item.rendererId === "public-share-confirm");
    if (form) {
      instance.harness.behavior.submitInteraction(form.id, answer as never);
      break;
    }
    await Promise.resolve();
  }
  return run;
}

/** The custom hostname and token every share needs. Tests may override them. */
const SHARING_SETTINGS = { customHostname: "share.example.test", tunnelToken: "test-token" };

/** A fake host whose owner approves every public start. */
function createFakePluginHost(options: Parameters<typeof createRawFakePluginHost>[0] = {}): FakePluginHost {
  return ownerApproves(createRawFakePluginHost({ ...options, settings: { ...SHARING_SETTINGS, ...options.settings } }));
}

function ownerApproves(instance: FakePluginHost): FakePluginHost {
  const { behavior, lifecycle } = instance.harness;
  const reload = lifecycle.reload.bind(lifecycle);
  lifecycle.reload = (async (...args: Parameters<typeof reload>) => ownerApproves(await reload(...args))) as typeof reload;
  const callRpc = behavior.callRpc.bind(behavior);
  const runCli = behavior.runCli.bind(behavior);
  // The UI `start` returns at once with a pending confirm. The background
  // start publishes "pending" once more when it ends; wait for that.
  const waiters = new Set<(threadId: string) => void>();
  const publish = instance.bb.realtime.publish.bind(instance.bb.realtime);
  instance.bb.realtime.publish = ((channel: string, payload: { threadId?: string; state?: string }) => {
    const sent = publish(channel, payload as never);
    if (payload?.state === "pending" && payload.threadId) for (const waiter of waiters) waiter(payload.threadId);
    return sent;
  }) as typeof instance.bb.realtime.publish;
  const startAndApprove = async (input: { threadId: string }) => {
    let seen = 0;
    const { promise: ended, resolve } = Promise.withResolvers<void>();
    const waiter = (threadId: string) => { if (threadId === input.threadId && ++seen === 2) resolve(); };
    waiters.add(waiter);
    try {
      const result = await callRpc("start", input as never) as { share: unknown; pending: unknown };
      if (!result.pending) return result;
      await answerConfirm(instance, ended);
      const { share } = await callRpc("share", { threadId: input.threadId }) as { share: unknown };
      if (share) return { share, pending: null };
      const status = await callRpc("status", { threadId: input.threadId } as never) as { pending: { error: string | null } | null };
      throw new Error(status.pending?.error ?? "The owner did not approve the share.");
    } finally {
      waiters.delete(waiter);
    }
  };
  behavior.callRpc = ((method: string, input: unknown, options?: Parameters<typeof callRpc>[2]) =>
    method === "start" ? startAndApprove(input as { threadId: string }) : callRpc(method, input, options)) as typeof behavior.callRpc;
  behavior.runCli = ((argv: string[], ctx: never) =>
    argv[0] === "start" ? answerConfirm(instance, runCli(argv, ctx)) : runCli(argv, ctx)) as typeof behavior.runCli;
  return instance;
}

describe("persistent session shares", () => {
  it("restores the same custom URL, path, guests, and invites after reload", async () => {
    const port = await availablePort();
    let instance: FakePluginHost = createFakePluginHost({
      pluginId: "session-share",
      settings: {
        cloudflaredPath: "cloudflared",
        viewerPort: String(port),
        customHostname: "share.example.test",
        tunnelToken: "test-token",
      },
      sdk: {
        projects: {
          get: async ({ projectId }) => ({
            id: projectId,
            name: "Example project",
            kind: "standard",
            gitRemoteUrl: null,
            sources: [],
            createdAt: 1,
            updatedAt: 1,
          }),
        },
        threads: {
          get: async ({ threadId }) =>
            makeThreadResponse({
              id: threadId,
              title: "Durable session",
              environmentId: null,
            }),
          timeline: async () => ({ rows: [] }) as never,
        },
      },
    });

    try {
      await plugin(instance.bb);
      const { share } = (await instance.harness.behavior.callRpc("start", {
        threadId: "thr_durable",
        durationMinutes: 0,
        mode: "view",
      })) as {
        share: {
          id: string;
          publicUrl: string;
          localUrl: string;
          expiresAt: number | null;
        };
      };
      expect(share.expiresAt).toBeNull();
      const signedIn = await invite(instance, share);
      const redeemed = await redeem(share, signedIn.secret);
      expect(redeemed.status).toBe(200);
      const signedInCookie = redeemed.headers.get("set-cookie")!.split(";", 1)[0]!;
      const pending = await invite(instance, share, "viewer", "Later guest");

      instance = await instance.harness.lifecycle.reload(plugin);
      expect(
        await instance.harness.behavior.callRpc("list", null),
      ).toEqual({
        shares: [
          // Not live yet, so no link.
          expect.objectContaining({
            id: share.id,
            publicUrl: "",
            ready: false,
          }),
        ],
      });

      const service = instance.harness.behavior.runService("restore-shares");
      await vi.waitFor(async () => {
        const result = (await instance.harness.behavior.callRpc(
          "list",
          null,
        )) as { shares: Array<{ id: string; ready: boolean }> };
        expect(result.shares).toEqual([
          expect.objectContaining({ id: share.id, ready: true }),
        ]);
      });
      service.controller.abort();
      await service.done;

      const restored = (await instance.harness.behavior.callRpc(
        "list",
        null,
      )) as {
        shares: Array<{ publicUrl: string }>;
      };
      expect(restored.shares[0]).toMatchObject({ publicUrl: share.publicUrl });
      const restoredStatus = (await instance.harness.behavior.callRpc(
        "status",
        { threadId: "thr_durable" },
      )) as { share: { localUrl: string } };
      // The header indicator's share-only lookup matches the full status.
      expect(
        await instance.harness.behavior.callRpc("share", {
          threadId: "thr_durable",
        }),
      ).toEqual({ share: restoredStatus.share });
      expect(
        await instance.harness.behavior.callRpc("share", {
          threadId: "thr_other",
        }),
      ).toEqual({ share: null });
      // Restoring publishes the signals the frontend refreshes on.
      expect(
        instance.harness.inspection.realtimeSignals.filter(
          (signal) => signal.channel === "session-share",
        ),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            payload: expect.objectContaining({
              shareId: share.id,
              threadId: "thr_durable",
            }),
          }),
        ]),
      );
      const restoredShare = restoredStatus.share;
      expect(new URL(restoredShare.localUrl).pathname).toBe(new URL(share.localUrl).pathname);
      // A guest who joined before the reload stays signed in.
      expect((await fetch(`${restoredShare.localUrl}api/state`, { headers: { cookie: signedInCookie } })).status).toBe(200);
      // An invite that was not opened yet still works once after the reload.
      expect((await redeem(restoredShare, pending.secret)).status).toBe(200);
      expect((await redeem(restoredShare, pending.secret)).status).toBe(401);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });
  it("runs standalone without probing Pinpoint during startup or View status", async () => {
    const instance = createFakePluginHost({ pluginId: "session-share", settings: { cloudflaredPath: process.execPath } });
    try {
      await plugin(instance.bb);
      const service = instance.harness.behavior.runService("restore-shares");
      const result = await instance.harness.behavior.callRpc("status", { threadId: "thr_standalone" });
      service.controller.abort();
      await service.done;
      expect(result).toMatchObject({ share: null, unavailableReason: null, pinpointTargetUrl: null });
      expect(instance.harness.inspection.sdk.callsTo("plugins.callRpc")).toEqual([]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });
  it("keeps a year-long share active beyond the platform timer limit and expires it on time", async () => {
    const port = await availablePort();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const instance = createFakePluginHost({
      pluginId: "session-share",
      settings: { viewerPort: String(port) },
      sdk: {
        threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId, environmentId: null }) },
        projects: { get: async ({ projectId }) => ({ id: projectId, name: "Synthetic", kind: "standard", gitRemoteUrl: null, sources: [], createdAt: 1, updatedAt: 1 }) },
      },
    });
    try {
      await plugin(instance.bb);
      await instance.harness.behavior.callRpc("start", { threadId: "thr_long", durationMinutes: 525_600, mode: "view" });
      await vi.advanceTimersByTimeAsync(2_147_483_647 + 1);
      expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_long" })).toMatchObject({ share: { threadId: "thr_long" } });
      await vi.advanceTimersByTimeAsync(525_600 * 60_000 - 2_147_483_647);
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
      vi.useRealTimers();
    }
  });

  type HostOptions = NonNullable<Parameters<typeof createFakePluginHost>[0]>;
  function shareHost(
    port: number,
    sdk: HostOptions["sdk"] = {},
    extra: Pick<HostOptions, "experimental_callHostRpc" | "appUrl"> = {},
  ) {
    return createFakePluginHost({
      pluginId: "session-share",
      ...extra,
      settings: { viewerPort: String(port) },
      sdk: {
        threads: {
          get: async ({ threadId }) => makeThreadResponse({ id: threadId, title: `Session ${threadId}`, environmentId: null }),
          timeline: async () => ({ rows: [] }) as never,
        },
        ...sdk,
      },
    });
  }

  type StartedShare = { id: string; localUrl: string };
  type GuestRole = "viewer" | "reviewer";
  type AddedGuest = {
    guest: { id: string; name: string; role: GuestRole; createdAt: number; redeemedAt: number | null };
    link: string;
  };

  async function start(instance: FakePluginHost, threadId: string) {
    return ((await instance.harness.behavior.callRpc("start", {
      threadId, durationMinutes: 60, mode: "view",
    })) as { share: StartedShare }).share;
  }

  // Adds a named guest. The one-time secret is the text after #invite=.
  async function invite(instance: FakePluginHost, share: { id: string }, role: GuestRole = "reviewer", name = "Guest") {
    const added = (await instance.harness.behavior.callRpc("addGuest", { shareId: share.id, name, role })) as AddedGuest;
    const secret = added.link.split("#invite=")[1]!;
    return { ...added, secret };
  }

  function redeem(share: { localUrl: string }, secret: string) {
    return fetch(`${share.localUrl}api/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: new URL(share.localUrl).origin },
      body: JSON.stringify({ invite: secret }),
    });
  }

  // Adds a guest, redeems its invite, and returns the session cookie.
  async function inviteCookie(instance: FakePluginHost, share: StartedShare, role: GuestRole = "reviewer") {
    const added = await invite(instance, share, role);
    const response = await redeem(share, added.secret);
    expect(response.status).toBe(200);
    return { ...added, cookie: response.headers.get("set-cookie")!.split(";", 1)[0]! };
  }

  // A share saved before 0.11.0 with an access code. Only its stored row has one.
  async function seedPasswordShare(instance: FakePluginHost, threadId: string): Promise<string> {
    const id = `share_${randomBytes(18).toString("base64url")}`;
    const database = instance.bb.storage.database() as unknown as Database.Database;
    createShareStore(database as never).save({
      id, threadId, title: `Session ${threadId}`, mode: "view", savedBefore012: false, tunnelMode: "custom",
      publicUrl: `https://share.example.test/s/${id}/`, passwordShare: false, previewUrl: null,
      startedAt: Date.now(), expiresAt: Date.now() + 3_600_000, reviewRef: "", guestChat: false,
    });
    database.prepare("UPDATE persistent_shares SET access_code_hash = randomblob(32) WHERE id = ?").run(id);
    return id;
  }

  // A host whose thread can be followed live. It counts subscriptions.
  function followHost(port: number) {
    const subscriptions = { open: 0, closed: 0 };
    // The newest realtime connection callback, so a test can drop realtime.
    let connection: ((event: { state: string; reconnected: boolean; reconnectDelayMs: number }) => void) | null = null;
    const timeline = { rows: [] as Array<Record<string, unknown>>, maxSeq: 0, hold: null as Promise<void> | null };
    const instance = shareHost(port, {
      subscribe: (input: { event: string; callback: (event: never) => void }) => {
        subscriptions.open += 1;
        if (input.event === "realtime:connection") connection = input.callback as typeof connection;
        return () => { subscriptions.closed += 1; };
      },
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, title: `Session ${threadId}`, environmentId: null }),
        timeline: async () => {
          const answer = { rows: [...timeline.rows], maxSeq: timeline.maxSeq };
          if (timeline.hold) await timeline.hold;
          return answer as never;
        },
        events: { list: async () => [] as never },
      },
    });
    const reads = () => ["threads.get", "threads.timeline", "threads.events.list"]
      .map((path) => instance.harness.inspection.sdk.callsTo(path).length);
    const disconnect = () => connection?.({ state: "disconnected", reconnected: false, reconnectDelayMs: 1_000 });
    return { instance, subscriptions, reads, timeline, disconnect };
  }

  function conversationRow(id: string, text: string, seq: number) {
    return { kind: "conversation", id, role: "user", initiator: "user", systemMessageKind: "unlabeled", text, createdAt: 1, sourceSeqStart: seq, sourceSeqEnd: seq };
  }

  it("reads BB as often for 5 cold page loads as for 1", async () => {
    const { instance, reads } = followHost(await availablePort());
    const counts: number[][] = [];
    try {
      await plugin(instance.bb);
      for (const count of [1, 5]) {
        const share = await start(instance, `thr_cold_${count}`);
        const cookies = [];
        for (let index = 0; index < count; index += 1) cookies.push((await inviteCookie(instance, share, "viewer")).cookie);
        const before = reads();
        const states = await Promise.all(cookies.map((cookie) => fetch(`${share.localUrl}api/state`, { headers: { cookie } })));
        for (const state of states) expect(state.status).toBe(200);
        counts.push(reads().map((after, index) => after - before[index]!));
      }
      expect(counts[1]).toEqual(counts[0]);
      // One thread read, one timeline read and one event read. Every page shares them.
      expect(counts[0]).toEqual([1, 1, 1]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("stops every follower when the plugin is disposed", async () => {
    const { instance, subscriptions } = followHost(await availablePort());
    try {
      await plugin(instance.bb);
      for (const threadId of ["thr_follow_a", "thr_follow_b"]) {
        const share = await start(instance, threadId);
        const { cookie } = await inviteCookie(instance, share, "viewer");
        expect((await fetch(`${share.localUrl}api/state`, { headers: { cookie } })).status).toBe(200);
      }
      expect(subscriptions.open).toBeGreaterThan(0);
      expect(subscriptions.closed).toBe(0);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
    expect(subscriptions.closed).toBe(subscriptions.open);
  });

  it("starts no follower again for a state request that waited across a dispose", async () => {
    const { instance, subscriptions, timeline } = followHost(await availablePort());
    let release = () => {};
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_follow_queued");
      const { cookie } = await inviteCookie(instance, share, "viewer");
      // The first request holds BB's timeline read. The second waits in the share's queue.
      timeline.hold = new Promise((resolve) => { release = resolve; });
      const first = fetch(`${share.localUrl}api/state`, { headers: { cookie } }).catch(() => null);
      await vi.waitFor(() => expect(subscriptions.open).toBeGreaterThan(0));
      const queued = fetch(`${share.localUrl}api/state`, { headers: { cookie } }).catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const disposed = instance.harness.lifecycle.dispose();
      timeline.hold = null;
      release();
      await disposed;
      await Promise.all([first, queued]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      release();
      await instance.harness.lifecycle.dispose().catch(() => {});
    }
    expect(subscriptions.closed).toBe(subscriptions.open);
  });

  it("reads BB directly for api/state while realtime is away, not from a stale copy", async () => {
    const { instance, reads, timeline, disconnect } = followHost(await availablePort());
    try {
      await plugin(instance.bb);
      timeline.rows = [conversationRow("before", "Before", 1)];
      timeline.maxSeq = 1;
      const share = await start(instance, "thr_follow_stale");
      const { cookie } = await inviteCookie(instance, share, "viewer");
      const state = async () => (await (await fetch(`${share.localUrl}api/state`, { headers: { cookie } })).json()) as { messages: Array<{ id: string }> };
      expect((await state()).messages.map((message) => message.id)).toEqual(["before"]);
      // Realtime goes away. A wake-up for this message is lost.
      disconnect();
      timeline.rows = [conversationRow("before", "Before", 1), conversationRow("missed", "Missed", 2)];
      timeline.maxSeq = 2;
      const before = reads()[1]!;
      expect((await state()).messages.map((message) => message.id)).toEqual(["before", "missed"]);
      expect(reads()[1]).toBe(before + 1);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("shares one BB read between overlapping polls while realtime is away", async () => {
    const { instance, reads, timeline, disconnect } = followHost(await availablePort());
    try {
      await plugin(instance.bb);
      timeline.rows = [conversationRow("before", "Before", 1)];
      timeline.maxSeq = 1;
      const share = await start(instance, "thr_follow_overlap");
      const { cookie } = await inviteCookie(instance, share, "viewer");
      expect((await fetch(`${share.localUrl}api/state`, { headers: { cookie } })).status).toBe(200);
      disconnect();
      // BB answers slowly. A second poll arrives while the first one waits.
      let release = () => {};
      timeline.hold = new Promise((resolve) => { release = resolve; });
      const before = reads()[1]!;
      const polls = [0, 1].map(() => fetch(`${share.localUrl}api/state`, { headers: { cookie } }));
      await vi.waitFor(() => expect(reads()[1]).toBe(before + 1));
      await new Promise((resolve) => setTimeout(resolve, 200));
      timeline.hold = null;
      release();
      for (const poll of await Promise.all(polls)) expect(poll.status).toBe(200);
      expect(reads()[1]).toBe(before + 1);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("hides the link from every owner response and the log while the share is preparing", async () => {
    const instance = shareHost(await availablePort());
    // The public URL never answers in this test.
    tunnel.start.mockImplementationOnce(async () => ({
      publicUrl: "https://share.example.test",
      reachable: new Promise<void>(() => undefined),
      closed: new Promise<void>(() => undefined),
      stop: tunnel.stop,
    }));
    const info = vi.spyOn(instance.bb.log, "info");
    try {
      await plugin(instance.bb);
      const id = `share_${randomBytes(18).toString("base64url")}`;
      createShareStore(instance.bb.storage.database() as never).save({
        id, threadId: "thr_preparing", title: "Session thr_preparing", mode: "view", savedBefore012: false, tunnelMode: "custom",
        publicUrl: `https://share.example.test/s/${id}/`, passwordShare: false,
        previewUrl: null, startedAt: Date.now(), expiresAt: Date.now() + 3_600_000, reviewRef: "", guestChat: false,
      });
      await runRestoreOnce(instance);
      const responses = [
        await instance.harness.behavior.callRpc("status", { threadId: "thr_preparing" }),
        await instance.harness.behavior.callRpc("share", { threadId: "thr_preparing" }),
        await instance.harness.behavior.callRpc("list", null),
      ] as Array<{ share?: { ready: boolean } }>;
      expect(responses[0]!.share).toMatchObject({ id, ready: false, publicUrl: "" });
      for (const response of responses) expect(JSON.stringify(response)).not.toContain("share.example.test");
      expect(info.mock.calls.flat().join("\n")).toContain("sharing thread thr_preparing");
      expect(info.mock.calls.flat().join("\n")).not.toContain("share.example.test");
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("finishes the last revoke within one second with 20 guest sessions and a slow tunnel stop", async () => {
    let hang = false;
    const instance = shareHost(await availablePort(), {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, environmentId: null }),
        timeline: () => hang ? new Promise<never>(() => undefined) : Promise.resolve({ rows: [] } as never),
      },
    });
    const polls = new AbortController();
    try {
      await plugin(instance.bb);
      // The only live share, so revoke must also stop the tunnel and the server.
      const polled = await start(instance, "thr_polled");
      const cookies: string[] = [];
      for (let index = 0; index < 20; index += 1) cookies.push((await inviteCookie(instance, polled, "viewer")).cookie);
      expect(new Set(cookies).size).toBe(20);
      hang = true;
      const requests = cookies.map((cookie) =>
        fetch(`${polled.localUrl}api/state`, { headers: { cookie }, signal: polls.signal }).catch(() => undefined));
      await new Promise((resolve) => setTimeout(resolve, 100));
      tunnel.stop.mockImplementationOnce(() => new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3_000)));

      const startedAt = performance.now();
      await instance.harness.behavior.callRpc("revoke", { shareId: polled.id });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect(tunnel.stop).toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_polled" })).toEqual({ share: null });
      const database = instance.bb.storage.database() as unknown as { prepare(sql: string): { all(): unknown[] } };
      expect(database.prepare("SELECT id FROM persistent_shares").all()).toEqual([]);
      polls.abort();
      await Promise.all(requests);
    } finally {
      polls.abort();
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("stops the guest server when the tunnel does not start", async () => {
    tunnel.start.mockClear();
    const viewerPort = await availablePort();
    const instance = shareHost(viewerPort);
    try {
      await plugin(instance.bb);
      tunnel.start.mockRejectedValueOnce(new Error("cloudflared exited"));
      await expect(start(instance, "thr_fail")).rejects.toThrow(/cloudflared exited/);
      await expect(fetch(`http://127.0.0.1:${viewerPort}/`)).rejects.toThrow();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
      // The port is free again, so a later start works.
      const share = await start(instance, "thr_fail");
      await inviteCookie(instance, share);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("stops the tunnel and guest server when the share cannot be saved", async () => {
    tunnel.start.mockClear();
    tunnel.stop.mockClear();
    const viewerPort = await availablePort();
    const instance = shareHost(viewerPort);
    try {
      await plugin(instance.bb);
      const database = instance.bb.storage.database() as unknown as { exec(sql: string): void };
      database.exec("CREATE TRIGGER fail_save BEFORE INSERT ON persistent_shares BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
      await expect(start(instance, "thr_unsaved")).rejects.toThrow(/disk full/);
      expect(tunnel.start).toHaveBeenCalledTimes(1);
      expect(tunnel.stop).toHaveBeenCalledTimes(1);
      await expect(fetch(`http://127.0.0.1:${viewerPort}/`)).rejects.toThrow();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("cuts guest access within one second while another start holds the owner queue", async () => {
    const instance = createFakePluginHost({
      pluginId: "session-share",
      settings: { viewerPort: String(await availablePort()), ...SHARING_SETTINGS },
      sdk: {
        threads: {
          get: async ({ threadId }) => {
            // This start holds the owner queue for 3 s.
            if (threadId === "thr_next") await new Promise((resolve) => setTimeout(resolve, 3_000));
            return makeThreadResponse({ id: threadId, environmentId: null });
          },
          timeline: async () => ({ rows: [] }) as never,
        },
      },
    });
    try {
      await plugin(instance.bb);
      const kept = await start(instance, "thr_kept");
      const { cookie } = await inviteCookie(instance, kept);
      const waiting = start(instance, "thr_next");
      await new Promise((resolve) => setTimeout(resolve, 200));

      const startedAt = performance.now();
      await instance.harness.behavior.callRpc("revoke", { shareId: kept.id });
      const state = await fetch(`${kept.localUrl}api/state`, { headers: { cookie } });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect([401, 404]).toContain(state.status);
      await expect(waiting).resolves.toMatchObject({ id: expect.stringMatching(/^share_/) });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  type PinpointInput = {
    url?: string; reviewRef?: string; pass?: string; participantRef?: string; threadId?: string; previewOrigin?: string; deadline?: number;
  };
  type PinpointCall = { method: string; input: PinpointInput };
  type ReviewHostOptions = {
    port?: number;
    issue?: (input: PinpointInput) => Promise<unknown>;
    revoke?: (reviewRef: string) => Promise<unknown>;
    hostRpc?: HostOptions["experimental_callHostRpc"];
    appUrl?: string;
    // The installed Pinpoint version. Null leaves Pinpoint out of the plugin list.
    pinpointVersion?: string | null;
  };
  const GUEST_METHODS = new Set(["listGuest", "captureGuest", "replyGuest", "deleteGuest", "screenshotGuest"]);

  // A fake Pinpoint. It issues a pass per review and records every call.
  async function reviewHost(callRpc: (method: string, input: PinpointInput) => Promise<unknown>, options: ReviewHostOptions = {}) {
    const calls: PinpointCall[] = [];
    let issued = 0;
    const instance = shareHost(options.port ?? await availablePort(), {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, environmentId: "env_review" }),
        timeline: async () => ({ rows: [] }) as never,
      },
      environments: { get: async () => ({ hostId: "host_review" }) as never },
      plugins: {
        list: (async () => ({
          plugins: options.pinpointVersion === null
            ? []
            : [{ id: "pinpoint", enabled: true, version: options.pinpointVersion ?? PINPOINT_REVIEW_MIN_VERSION }],
        })) as never,
        callRpc: (async ({ method, input }: { method: string; input: PinpointInput }) => {
          calls.push({ method, input });
          if (method === "issueGuestPass") {
            if (options.issue) return options.issue(input);
            issued += 1;
            return { reviewRef: input.reviewRef, pass: `pass_${issued}`, expiresAt: Date.now() + 3_600_000 };
          }
          if (method === "revokeGuestPass") return options.revoke ? options.revoke(input.reviewRef!) : { ok: true };
          return callRpc(method, input);
        }) as never,
      },
    }, {
      ...(options.hostRpc ? { experimental_callHostRpc: options.hostRpc } : {}),
      ...(options.appUrl ? { appUrl: options.appUrl } : {}),
    });
    return Object.assign(instance, { pinpoint: calls });
  }

  const callsOf = (calls: PinpointCall[], method: string) => calls.filter((call) => call.method === method).map((call) => call.input);

  // Joins as a guest by redeeming an invite secret.
  async function joinGuest(share: StartedShare, secret: string) {
    const guest = await redeem(share, secret);
    expect(guest.status).toBe(200);
    const cookie = guest.headers.get("set-cookie")!.split(";", 1)[0]!;
    const state = await fetch(`${share.localUrl}api/state`, { headers: { cookie } });
    const { csrfToken } = (await state.json()) as { csrfToken: string };
    return { cookie, csrfToken };
  }

  async function startReview(instance: FakePluginHost, threadId = "thr_review", role: GuestRole = "reviewer") {
    const share = ((await instance.harness.behavior.callRpc("start", {
      threadId, durationMinutes: 60, mode: "review",
    })) as { share: StartedShare }).share;
    const added = await invite(instance, share, role);
    return { share, guest: added.guest, ...(await joinGuest(share, added.secret)) };
  }

  function guestNavigate(share: StartedShare, cookie: string, csrfToken: string, url: string) {
    return fetch(`${share.localUrl}api/navigation`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-share-csrf": csrfToken, origin: new URL(share.localUrl).origin },
      body: JSON.stringify({ url }),
    });
  }

  async function guestPosition(share: StartedShare, cookie: string): Promise<string | null> {
    const response = await fetch(`${share.localUrl}api/state`, { headers: { cookie } });
    expect(response.status).toBe(200);
    return ((await response.json()) as { navigation: { url: string } | null }).navigation?.url ?? null;
  }

  it("does not send queued guest feedback to Pinpoint after a revoke", async () => {
    const previewUrl = "http://preview.example.test/";
    let listGate: Promise<void> | null = null;
    let listStarted: (() => void) | null = null;
    const row = {
      annotation: {
        id: "ann_guest", comment: "Too small", elementPath: "main > p", timestamp: 1, x: 1, y: 1,
        element: "p", kind: "feedback", url: previewUrl,
        pinpoint: { selector: null, pathname: "/", title: null, xIsPercentage: false },
        thread: [],
      },
      workflowState: "open", summary: null, screenshots: [], createdAt: 1,
      guestPending: true, guestCanDelete: true, authoredByGuest: true,
    };
    const instance = await reviewHost(async (method) => {
      if (method === "liveTarget") return { url: previewUrl };
      if (method === "listGuest") {
        listStarted?.();
        if (listGate) await listGate;
        return { rows: [row] };
      }
      return { ok: true };
    });
    try {
      await plugin(instance.bb);
      const { share, cookie, csrfToken } = await startReview(instance);

      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
      listGate = gate;
      listStarted = markStarted;
      const feedback = fetch(`${share.localUrl}api/feedback`, {
        method: "POST",
        headers: {
          cookie, "content-type": "application/json", "x-share-csrf": csrfToken,
          origin: new URL(share.localUrl).origin,
        },
        body: JSON.stringify({ comment: "Agreed", intent: { id: "ann_guest", action: "reply", text: "Agreed" } }),
      }).then((response) => response.status, () => 0);
      await started;
      await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
      release();
      expect(await feedback).not.toBe(200);
      expect(callsOf(instance.pinpoint, "replyGuest")).toEqual([]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("builds the status reply after its last wait, so a tunnel exit during it hides the link", async () => {
    const exit = Promise.withResolvers<void>();
    tunnel.start.mockImplementationOnce(async () => ({
      publicUrl: "https://share.example.test", reachable: Promise.resolve(), closed: exit.promise, stop: tunnel.stop,
    })).mockImplementationOnce(async () => ({
      // The restart stays Preparing.
      publicUrl: "https://share.example.test", reachable: new Promise<void>(() => undefined), closed: new Promise<void>(() => undefined), stop: tunnel.stop,
    }));
    const instance = await reviewHost(async (method) => method === "liveTarget" ? { url: "http://preview.example.test/" } : { ok: true });
    // `status` waits on the settings. The test holds that wait.
    let settingsGate: Promise<void> | null = null;
    const reading = Promise.withResolvers<void>();
    const define = instance.bb.settings.define.bind(instance.bb.settings);
    instance.bb.settings.define = ((spec: never) => {
      const defined = define(spec);
      return Object.assign(Object.create(defined), {
        get: async () => {
          const value = await defined.get();
          if (settingsGate) {
            reading.resolve();
            await settingsGate;
          }
          return value;
        },
      });
    }) as never;
    try {
      await plugin(instance.bb);
      const { share } = (await instance.harness.behavior.callRpc("start", {
        threadId: "thr_exit_wait", durationMinutes: 60, mode: "review",
      })) as { share: StartedShare };
      const gate = Promise.withResolvers<void>();
      settingsGate = gate.promise;
      const status = instance.harness.behavior.callRpc("status", { threadId: "thr_exit_wait" });
      await reading.promise;
      exit.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
      gate.resolve();
      expect(((await status) as { share: unknown }).share).toMatchObject({ id: share.id, ready: false, publicUrl: "" });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("reads Ready when a review share is registered, after its Pinpoint wait", async () => {
    const reach = Promise.withResolvers<void>();
    tunnel.start.mockImplementationOnce(async () => ({
      publicUrl: "https://share.example.test", reachable: reach.promise, closed: new Promise<void>(() => undefined), stop: tunnel.stop,
    }));
    const gate = Promise.withResolvers<void>();
    const issuing = Promise.withResolvers<void>();
    const instance = await reviewHost(async (method) => method === "liveTarget" ? { url: "http://preview.example.test/" } : { ok: true }, {
      issue: async (input) => {
        issuing.resolve();
        await gate.promise;
        return { reviewRef: input.reviewRef, pass: "pass_1", expiresAt: Date.now() + 3_600_000 };
      },
    });
    try {
      await plugin(instance.bb);
      const started = instance.harness.behavior.callRpc("start", { threadId: "thr_wait_ready", durationMinutes: 60, mode: "review" });
      // The tunnel becomes Ready while the new review waits for its pass.
      await issuing.promise;
      reach.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
      gate.resolve();
      const { share } = await started as { share: StartedShare };
      const { share: current } = await instance.harness.behavior.callRpc("share", { threadId: "thr_wait_ready" }) as {
        share: { ready: boolean; publicUrl: string };
      };
      expect(current).toMatchObject({ ready: true, publicUrl: `https://share.example.test/s/${share.id}/` });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("asks Pinpoint for one pass per review and sends it on every guest call, never to the guest", async () => {
    const previewUrl = "http://preview.example.test/";
    const row = {
      annotation: {
        id: "ann_guest", comment: "Too small", elementPath: "main > p", timestamp: 1, x: 1, y: 1,
        element: "p", kind: "feedback", url: previewUrl,
        pinpoint: { selector: null, pathname: "/", title: null, xIsPercentage: false },
        thread: [],
      },
      workflowState: "open", summary: null, screenshots: [], createdAt: 1,
      guestPending: true, guestCanDelete: true, authoredByGuest: true,
    };
    const instance = await reviewHost(async (method) => {
      if (method === "liveTarget") return { url: previewUrl };
      if (method === "listGuest") return { rows: [row] };
      return { ok: true };
    });
    try {
      await plugin(instance.bb);
      const { share, cookie, csrfToken } = await startReview(instance);
      const issued = callsOf(instance.pinpoint, "issueGuestPass");
      expect(issued).toEqual([{ threadId: "thr_review", previewOrigin: "http://preview.example.test", reviewRef: expect.stringMatching(/^review_[0-9a-f]{64}$/), deadline: expect.any(Number) }]);
      const reviewRef = issued[0]!.reviewRef!;

      const stateText = await (await fetch(`${share.localUrl}api/state`, { headers: { cookie } })).text();
      expect(stateText).not.toContain("pass_1");
      expect(stateText).not.toContain(reviewRef);
      const reply = await fetch(`${share.localUrl}api/feedback`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json", "x-share-csrf": csrfToken, origin: new URL(share.localUrl).origin },
        body: JSON.stringify({ comment: "Agreed", intent: { id: "ann_guest", action: "reply", text: "Agreed" } }),
      });
      expect(reply.status).toBe(200);

      const guestCalls = instance.pinpoint.filter((call) => GUEST_METHODS.has(call.method));
      expect(new Set(guestCalls.map((call) => call.method))).toEqual(new Set(["listGuest", "replyGuest"]));
      for (const call of guestCalls) expect(call.input).toMatchObject({ pass: "pass_1", reviewRef, threadId: "thr_review" });
      // The pass is still fresh, so the review asks for it only once.
      expect(callsOf(instance.pinpoint, "issueGuestPass")).toHaveLength(1);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("revokes the pass after the cut-off, and a hanging Pinpoint delays only the stop result", async () => {
    const previewUrl = "http://preview.example.test/";
    const instance = await reviewHost(async (method) => {
      if (method === "liveTarget") return { url: previewUrl };
      if (method === "listGuest") return { rows: [] };
      return { ok: true };
    }, { revoke: () => new Promise<never>(() => undefined) });
    try {
      await plugin(instance.bb);
      const { share, cookie } = await startReview(instance);
      const reviewRef = callsOf(instance.pinpoint, "issueGuestPass")[0]!.reviewRef!;

      const startedAt = performance.now();
      const revoked = instance.harness.behavior.callRpc("revoke", { shareId: share.id });
      // Access closes at once. The last share closes the guest server, so a
      // refused connection (0) also counts as cut off.
      const state = await fetch(`${share.localUrl}api/state`, { headers: { cookie } }).then((response) => response.status, () => 0);
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect([0, 401, 404]).toContain(state);
      expect(callsOf(instance.pinpoint, "revokeGuestPass")).toEqual([{ reviewRef }]);
      // Pinpoint never confirms the revoke, so the owner is warned after the wait.
      expect(await revoked).toEqual({ stopped: true, warning: PASS_NOT_CONFIRMED_WARNING });
      expect(performance.now() - startedAt).toBeLessThan(7_000);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("revokes the pass when the review expires", async () => {
    const port = await availablePort();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const instance = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { ok: true }), { port });
    try {
      await plugin(instance.bb);
      await instance.harness.behavior.callRpc("start", { threadId: "thr_review", durationMinutes: 1, mode: "review" });
      const reviewRef = callsOf(instance.pinpoint, "issueGuestPass")[0]!.reviewRef!;
      expect(callsOf(instance.pinpoint, "revokeGuestPass")).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_001);
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
      expect(callsOf(instance.pinpoint, "revokeGuestPass")).toEqual([{ reviewRef }]);
    } finally {
      await instance.harness.lifecycle.dispose();
      vi.useRealTimers();
    }
  });

  it("starts a new review with a new pass when a share replaces one on the same thread", async () => {
    const previewUrl = "http://preview.example.test/";
    const instance = await reviewHost(async (method) => {
      if (method === "liveTarget") return { url: previewUrl };
      if (method === "listGuest") return { rows: [] };
      return { ok: true };
    });
    try {
      await plugin(instance.bb);
      const first = await startReview(instance);
      const second = await startReview(instance);
      const [old, fresh] = callsOf(instance.pinpoint, "issueGuestPass").map((input) => input.reviewRef!);
      expect(fresh).toBeDefined();
      expect(fresh).not.toBe(old);
      // The old review's pass is revoked, and its guest is cut off.
      expect(callsOf(instance.pinpoint, "revokeGuestPass")).toEqual([{ reviewRef: old }]);
      expect([401, 404]).toContain((await fetch(`${first.share.localUrl}api/state`, { headers: { cookie: first.cookie } })).status);

      const before = instance.pinpoint.length;
      expect(await guestPosition(second.share, second.cookie)).toBe(previewUrl);
      const listed = instance.pinpoint.slice(before).filter((call) => call.method === "listGuest");
      expect(listed.length).toBeGreaterThan(0);
      for (const call of listed) expect(call.input).toMatchObject({ reviewRef: fresh, pass: "pass_2" });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("refuses to start a review when Pinpoint refuses its pass, and keeps nothing running", async () => {
    tunnel.stop.mockClear();
    const viewerPort = await availablePort();
    const instance = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { ok: true }), {
      port: viewerPort,
      issue: async () => { throw new Error("A guest preview cannot use BB's own port."); },
    });
    try {
      await plugin(instance.bb);
      await expect(startReview(instance)).rejects.toThrow(/BB's own port/);
      expect(tunnel.stop).toHaveBeenCalledTimes(1);
      await expect(fetch(`http://127.0.0.1:${viewerPort}/`)).rejects.toThrow();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("refuses a review on a Pinpoint older than 0.3.2, before the share starts", async () => {
    for (const version of ["0.3.0", "0.3.1", "0.3.2-beta.1", "0.2.9"]) {
      tunnel.start.mockClear();
      const viewerPort = await availablePort();
      const instance = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { ok: true }), {
        port: viewerPort, pinpointVersion: version,
      });
      try {
        await plugin(instance.bb);
        await expect(startReview(instance), version).rejects.toThrow(PINPOINT_UPDATE_ERROR);
        expect(PINPOINT_UPDATE_ERROR).toBe("Update Pinpoint to 0.3.2 or newer to share a Review.");
        // Nothing started: no Pinpoint call, no tunnel, no viewer and no stored share.
        expect(instance.pinpoint).toEqual([]);
        expect(tunnel.start).not.toHaveBeenCalled();
        await expect(fetch(`http://127.0.0.1:${viewerPort}/`)).rejects.toThrow();
        expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    }
  });

  it("starts a review on Pinpoint 0.3.2 or newer", async () => {
    for (const version of [PINPOINT_REVIEW_MIN_VERSION, "0.3.10", "0.4.0", "1.0.0"]) {
      const instance = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { ok: true }), {
        pinpointVersion: version,
      });
      try {
        await plugin(instance.bb);
        const { share } = await startReview(instance);
        expect(share.id, version).toMatch(/^share_/);
        expect(callsOf(instance.pinpoint, "issueGuestPass"), version).toHaveLength(1);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    }
  });

  it("compares Pinpoint versions by number", () => {
    expect(PINPOINT_REVIEW_MIN_VERSION).toBe("0.3.2");
    for (const version of ["0.3.2", "v0.3.2", "0.3.3", "0.3.10", "0.4.0", "1.0.0", "0.3.3-beta"]) {
      expect(pinpointSupportsReview(version), version).toBe(true);
    }
    for (const version of ["0.3.1", "0.3.0", "0.2.99", "0.3.2-rc.1", "", "latest", "0.3"]) {
      expect(pinpointSupportsReview(version), version).toBe(false);
    }
  });

  it("revokes the pass of a review that cannot be saved", async () => {
    const instance = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { ok: true }));
    try {
      await plugin(instance.bb);
      const database = instance.bb.storage.database() as unknown as { exec(sql: string): void };
      database.exec("CREATE TRIGGER fail_save BEFORE INSERT ON persistent_shares BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
      await expect(startReview(instance)).rejects.toThrow(/disk full/);
      const reviewRef = callsOf(instance.pinpoint, "issueGuestPass")[0]!.reviewRef!;
      expect(callsOf(instance.pinpoint, "revokeGuestPass")).toEqual([{ reviewRef }]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("never asks Pinpoint for a pass for a view share", async () => {
    const instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_view");
      await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
      expect(instance.harness.inspection.sdk.callsTo("plugins.callRpc")).toEqual([]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  // Pinpoint's guest RPC input schemas, generated by Pinpoint's
  // `npm run generate:contract`. A copy, because packages cannot import each other.
  const pinpointContract = JSON.parse(readFileSync(new URL("./contracts/pinpoint-guest-rpc.schema.json", import.meta.url), "utf8")) as {
    guestMethods: string[];
    methods: Record<string, { input: Parameters<typeof z.fromJSONSchema>[0] }>;
  };
  const contractSchema = (method: string) => z.fromJSONSchema(pinpointContract.methods[method]!.input);
  const pinpointCopy = new URL("../pinpoint/contracts/pinpoint-guest-rpc.schema.json", import.meta.url);

  it.skipIf(!existsSync(pinpointCopy))("keeps the Pinpoint contract copy identical to Pinpoint's own, when both are checked out", () => {
    expect(readFileSync(new URL("./contracts/pinpoint-guest-rpc.schema.json", import.meta.url), "utf8")).toBe(readFileSync(pinpointCopy, "utf8"));
  });

  it("refuses what Pinpoint refuses: a blank capture comment, a blank reply, a pass request without a deadline", () => {
    const scope = {
      isolationVersion: 1, threadId: "thr_review", url: "http://preview.example.test/", reviewRef: "review_contract",
      participantRef: "participant_contract", pass: "pass_contract",
    };
    const capture = contractSchema("captureGuest");
    expect(capture.safeParse({ ...scope, comment: "Too small", kind: "feedback" }).success).toBe(true);
    expect(capture.safeParse({ ...scope, comment: "  \n ", kind: "feedback" }).success).toBe(false);
    expect(capture.safeParse({ ...scope, comment: "", kind: null }).success).toBe(false);
    expect(capture.safeParse({ ...scope, comment: "", kind: "text-edit", textOld: "a", textNew: "b" }).success).toBe(true);
    const reply = contractSchema("replyGuest");
    expect(reply.safeParse({ ...scope, id: "ann_guest", text: "Agreed" }).success).toBe(true);
    expect(reply.safeParse({ ...scope, id: "ann_guest", text: "   " }).success).toBe(false);
    const issue = contractSchema("issueGuestPass");
    const pass = { threadId: "thr_review", previewOrigin: "http://preview.example.test", reviewRef: "review_contract" };
    expect(issue.safeParse({ ...pass, deadline: Date.now() + 30_000 }).success).toBe(true);
    expect(issue.safeParse(pass).success).toBe(false);
  });

  // A fake Pinpoint that answers every guest call Session Share makes.
  const guestRow = (previewUrl: string) => ({
    annotation: {
      id: "ann_guest", comment: "Too small", elementPath: "main > p", timestamp: 1, x: 1, y: 1,
      element: "p", kind: "feedback", url: previewUrl,
      pinpoint: { selector: null, pathname: "/", title: null, xIsPercentage: false },
      thread: [],
    },
    workflowState: "open", summary: null, screenshots: [], createdAt: 1,
    guestPending: true, guestCanDelete: true, authoredByGuest: true,
  });
  const prepared = (input: PinpointInput & { bodyBase64?: string }) => ({
    isolationVersion: 1, contentType: "text/html", headers: { ...PREVIEW_ERROR_HEADERS }, bodyBase64: input.bodyBase64 ?? "",
  });
  function fullPinpoint(previewUrl: string) {
    return async (method: string, input: PinpointInput) => {
      switch (method) {
        case "liveTarget": return { url: previewUrl };
        case "listGuest": return { rows: [guestRow(previewUrl)] };
        case "publicReviewController": return { script: "/* controller */" };
        case "publicReviewStyles": return { css: "/* styles */" };
        case "prepareGuestProxy":
        case "prepareGuestPickerLibrary": return prepared(input);
        case "captureGuest": return { captureId: "cap_1", screenshotUpload: { token: "receipt_1", expiresAt: Date.now() + 60_000 } };
        case "screenshotGuest": return { shot: null };
        default: return { ok: true };
      }
    };
  }
  const hostFetch = (body = "<p>preview</p>") => ({
    status: 200, contentType: "text/html", location: null, bodyBase64: Buffer.from(body).toString("base64"), continuationToken: null,
  });
  const guestPost = (share: StartedShare, cookie: string, csrfToken: string, route: string, body: unknown) => fetch(`${share.localUrl}${route}`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json", "x-share-csrf": csrfToken, origin: new URL(share.localUrl).origin },
    body: JSON.stringify(body),
  });
  async function proxyTokenOf(share: StartedShare, cookie: string): Promise<string> {
    return ((await (await fetch(`${share.localUrl}api/state`, { headers: { cookie } })).json()) as { proxyToken: string }).proxyToken;
  }
  async function proxyErrorOf(share: StartedShare, cookie: string): Promise<string | null> {
    return ((await (await fetch(`${share.localUrl}api/state`, { headers: { cookie } })).json()) as { proxyError: string | null }).proxyError;
  }

  it("answers 403, not 500, for a screenshot outside the guest's review page", async () => {
    const instance = await reviewHost(fullPinpoint("http://preview.example.test/"));
    try {
      await plugin(instance.bb);
      const { share, cookie } = await startReview(instance);
      const other = await fetch(`${share.localUrl}api/pinpoint-screenshot?id=ann_other&kind=element`, { headers: { cookie } });
      expect(other.status).toBe(403);
      expect(callsOf(instance.pinpoint, "screenshotGuest")).toEqual([]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("sends the review's pass on every Pinpoint guest call, including preview, assets and screenshot upload", async () => {
    const previewUrl = "http://preview.example.test/";
    const hostCalls: Array<{ method: string; input: unknown }> = [];
    const instance = await reviewHost(fullPinpoint(previewUrl), {
      hostRpc: ({ method, input }) => {
        hostCalls.push({ method, input });
        return hostFetch();
      },
    });
    try {
      await plugin(instance.bb);
      const { share, cookie, csrfToken } = await startReview(instance);
      const reviewRef = callsOf(instance.pinpoint, "issueGuestPass")[0]!.reviewRef!;
      const proxyToken = await proxyTokenOf(share, cookie);

      expect((await fetch(`${share.localUrl}pinpoint-controller.js`)).status).toBe(200);
      expect((await fetch(`${share.localUrl}pinpoint-styles.css`)).status).toBe(200);
      expect((await fetch(`${share.localUrl}preview/${proxyToken}/`)).status).toBe(200);
      expect((await fetch(`${share.localUrl}preview/${proxyToken}/.pinpoint/picker-lib.js`)).status).toBe(200);
      const capture = await guestPost(share, cookie, csrfToken, "api/feedback", {
        comment: "Bigger", pinpoint: { url: previewUrl, comment: "Bigger", clientId: "cap_1", screenshotExpected: true },
      });
      expect(capture.status).toBe(200);
      expect((await guestPost(share, cookie, csrfToken, "api/preview-screenshot-upload", {
        clientId: "cap_1", kind: "element", mime: "image/png", screenshot: "aGk=", url: previewUrl,
      })).status).toBe(200);
      expect((await guestPost(share, cookie, csrfToken, "api/feedback", {
        comment: "Agreed", intent: { id: "ann_guest", action: "reply", text: "Agreed" },
      })).status).toBe(200);
      expect((await guestPost(share, cookie, csrfToken, "api/feedback", {
        comment: "Remove", intent: { id: "ann_guest", action: "delete" },
      })).status).toBe(200);
      expect((await fetch(`${share.localUrl}api/pinpoint-screenshot?id=ann_guest&kind=element`, { headers: { cookie } })).status).toBe(200);

      // Every guest-facing Pinpoint method that Session Share calls, as Pinpoint registers them.
      const guestMethods = [
        "captureGuest", "deleteGuest", "listGuest", "prepareGuestPickerLibrary", "prepareGuestProxy",
        "publicReviewController", "publicReviewStyles", "replyGuest", "screenshotGuest", "uploadGuestScreenshot",
      ];
      const owner = new Set(["issueGuestPass", "revokeGuestPass", "liveTarget"]);
      const called = instance.pinpoint.filter((call) => !owner.has(call.method));
      expect([...new Set(called.map((call) => call.method))].sort()).toEqual(guestMethods);
      for (const call of called) {
        expect(call.input, call.method).toMatchObject({ threadId: "thr_review", reviewRef, pass: "pass_1" });
      }
      // The host worker refuses BB's own port at connect.
      expect(hostCalls).toEqual([{ method: "fetch", input: { url: "http://preview.example.test/", refusedPorts: [38886] } }]);

      // Pinpoint's real input schemas accept every call Session Share made.
      await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
      await vi.waitFor(() => expect(callsOf(instance.pinpoint, "revokeGuestPass")).toHaveLength(1));
      expect(pinpointContract.guestMethods).toEqual(guestMethods);
      const checked = new Set<string>();
      for (const call of instance.pinpoint) {
        const method = pinpointContract.methods[call.method];
        if (!method) continue;
        const parsed = contractSchema(call.method).safeParse(call.input);
        expect(parsed.success, `${call.method}: ${parsed.error?.message ?? ""}`).toBe(true);
        checked.add(call.method);
      }
      expect([...checked].sort()).toEqual(Object.keys(pinpointContract.methods).sort());
      // The check has teeth: the payload Pinpoint used to refuse fails it.
      const proxyInput = callsOf(instance.pinpoint, "prepareGuestProxy")[0]!;
      expect(contractSchema("prepareGuestProxy").safeParse({ ...proxyInput, url: previewUrl }).success).toBe(false);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("keeps a guest's preview error to that guest", async () => {
    const previewUrl = "http://preview.example.test/";
    const instance = await reviewHost(fullPinpoint(previewUrl), {
      hostRpc: ({ input }) => {
        if ((input as { url: string }).url.includes("/private-path-a")) throw new Error("connection refused");
        return hostFetch();
      },
    });
    try {
      await plugin(instance.bb);
      const { share, cookie: cookieA } = await startReview(instance);
      const { cookie: cookieB } = await joinGuest(share, (await invite(instance, share, "reviewer", "Second guest")).secret);
      const tokenA = await proxyTokenOf(share, cookieA);
      const tokenB = await proxyTokenOf(share, cookieB);

      expect((await fetch(`${share.localUrl}preview/${tokenA}/private-path-a`)).status).toBeGreaterThanOrEqual(500);
      expect(await proxyErrorOf(share, cookieA)).toContain("/private-path-a");
      expect(await proxyErrorOf(share, cookieB)).toBeNull();

      // B's own success does not clear A's error, and A's error never reaches B.
      expect((await fetch(`${share.localUrl}preview/${tokenB}/`)).status).toBe(200);
      expect(await proxyErrorOf(share, cookieA)).toContain("/private-path-a");
      expect(await proxyErrorOf(share, cookieB)).toBeNull();
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("drops a preview error from a request that outlives a guest removal", async () => {
    const previewUrl = "http://preview.example.test/";
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
    const instance = await reviewHost(fullPinpoint(previewUrl), {
      hostRpc: async ({ input }) => {
        if ((input as { url: string }).url.includes("/old-epoch")) {
          markStarted();
          await gate;
          throw new Error("connection refused");
        }
        return hostFetch();
      },
    });
    try {
      await plugin(instance.bb);
      const { share, guest, cookie } = await startReview(instance);
      const token = await proxyTokenOf(share, cookie);
      const old = fetch(`${share.localUrl}preview/${token}/old-epoch`).then((response) => response.status, () => 0);
      await started;
      await instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: guest.id });
      release();
      expect(await old).not.toBe(200);
      const fresh = await joinGuest(share, (await invite(instance, share)).secret);
      expect(await proxyErrorOf(share, fresh.cookie)).toBeNull();
      expect(await (await fetch(`${share.localUrl}api/state`, { headers: { cookie: fresh.cookie } })).text()).not.toContain("old-epoch");
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  // Pinpoint as it behaves: a renewal replaces the pass and the old one is
  // refused at once. Every pass is inside the renewal window, so each guest
  // call renews it. `hold` pauses the next call to a method.
  function renewingPinpoint(previewUrl: string, passTtlMs = 60_000) {
    const base = fullPinpoint(previewUrl);
    const gates = new Map<string, { started: () => void; gate: Promise<void> }>();
    const state = { issued: 0, live: "", results: [] as Array<{ method: string; pass: string | undefined; ok: boolean }> };
    const pause = async (method: string) => {
      const held = gates.get(method);
      if (!held) return;
      gates.delete(method);
      held.started();
      await held.gate;
    };
    return {
      state,
      hold(method: string) {
        const started = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        gates.set(method, { started: started.resolve, gate: gate.promise });
        return { started: started.promise, release: () => gate.resolve() };
      },
      async handler(method: string, input: PinpointInput) {
        await pause(method);
        const ok = input.pass === undefined || input.pass === state.live;
        state.results.push({ method, pass: input.pass, ok });
        if (!ok) throw Object.assign(new Error("forbidden"), { code: "forbidden" });
        return base(method, input);
      },
      async issue(input: PinpointInput) {
        await pause("issueGuestPass");
        state.issued += 1;
        state.live = `pass_${state.issued}`;
        return { reviewRef: input.reviewRef, pass: state.live, expiresAt: Date.now() + passTtlMs };
      },
    };
  }
  const resultsOf = (pinpoint: ReturnType<typeof renewingPinpoint>, method: string) =>
    pinpoint.state.results.filter((result) => result.method === method);

  it("retries a reply once with the new pass after a concurrent renewal refused the old one", async () => {
    const previewUrl = "http://preview.example.test/";
    const pinpoint = renewingPinpoint(previewUrl);
    const instance = await reviewHost(pinpoint.handler, { issue: pinpoint.issue, hostRpc: () => hostFetch() });
    try {
      await plugin(instance.bb);
      const { share, cookie, csrfToken } = await startReview(instance);
      const token = await proxyTokenOf(share, cookie);
      const held = pinpoint.hold("replyGuest");
      const reply = guestPost(share, cookie, csrfToken, "api/feedback", {
        comment: "Agreed", intent: { id: "ann_guest", action: "reply", text: "Agreed" },
      });
      await held.started;
      // A preview fetch renews the pass while the reply waits in Pinpoint.
      expect((await fetch(`${share.localUrl}preview/${token}/`)).status).toBe(200);
      held.release();
      expect((await reply).status).toBe(200);
      const replies = resultsOf(pinpoint, "replyGuest");
      expect(replies.map((result) => result.ok)).toEqual([false, true]);
      expect(replies[0]!.pass).not.toBe(replies[1]!.pass);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("retries a guest row read when a preview fetch renews the pass during it", async () => {
    const previewUrl = "http://preview.example.test/";
    const pinpoint = renewingPinpoint(previewUrl);
    const instance = await reviewHost(pinpoint.handler, { issue: pinpoint.issue, hostRpc: () => hostFetch() });
    try {
      await plugin(instance.bb);
      const { share, cookie } = await startReview(instance);
      const token = await proxyTokenOf(share, cookie);
      const before = resultsOf(pinpoint, "listGuest").length;
      const held = pinpoint.hold("listGuest");
      const state = fetch(`${share.localUrl}api/state`, { headers: { cookie } });
      await held.started;
      expect((await fetch(`${share.localUrl}preview/${token}/`)).status).toBe(200);
      held.release();
      expect((await state).status).toBe(200);
      expect(resultsOf(pinpoint, "listGuest").slice(before).map((result) => result.ok)).toEqual([false, true]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("never sends a retried reply after a guest removal lands during the pass renewal", async () => {
    const previewUrl = "http://preview.example.test/";
    const pinpoint = renewingPinpoint(previewUrl);
    const instance = await reviewHost(pinpoint.handler, { issue: pinpoint.issue, hostRpc: () => hostFetch() });
    try {
      await plugin(instance.bb);
      const { share, guest, cookie, csrfToken } = await startReview(instance);
      const token = await proxyTokenOf(share, cookie);
      const reply = pinpoint.hold("replyGuest");
      const posted = guestPost(share, cookie, csrfToken, "api/feedback", {
        comment: "Agreed", intent: { id: "ann_guest", action: "reply", text: "Agreed" },
      }).then((response) => response.status, () => 0);
      await reply.started;
      // A concurrent renewal makes Pinpoint refuse the reply's pass.
      expect((await fetch(`${share.localUrl}preview/${token}/`)).status).toBe(200);
      // The retry's renewal waits until the removal has landed.
      const renewal = pinpoint.hold("issueGuestPass");
      reply.release();
      await renewal.started;
      const removed = instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: guest.id });
      await new Promise((resolve) => setTimeout(resolve, 50));
      renewal.release();
      await removed;
      expect(await posted).not.toBe(200);
      expect(resultsOf(pinpoint, "replyGuest").map((result) => result.ok)).toEqual([false]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("never uploads a screenshot after a guest removal lands while the upload gets its pass", async () => {
    const previewUrl = "http://preview.example.test/";
    const pinpoint = renewingPinpoint(previewUrl);
    const instance = await reviewHost(pinpoint.handler, { issue: pinpoint.issue, hostRpc: () => hostFetch() });
    try {
      await plugin(instance.bb);
      const { share, guest, cookie, csrfToken } = await startReview(instance);
      expect((await guestPost(share, cookie, csrfToken, "api/feedback", {
        comment: "Bigger", pinpoint: { url: previewUrl, comment: "Bigger", clientId: "cap_1", screenshotExpected: true },
      })).status).toBe(200);
      const renewal = pinpoint.hold("issueGuestPass");
      const upload = guestPost(share, cookie, csrfToken, "api/preview-screenshot-upload", {
        clientId: "cap_1", kind: "element", mime: "image/png", screenshot: "aGk=", url: previewUrl,
      }).then((response) => response.status, () => 0);
      await renewal.started;
      const removed = instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: guest.id });
      await new Promise((resolve) => setTimeout(resolve, 50));
      renewal.release();
      await removed;
      expect(await upload).not.toBe(200);
      expect(resultsOf(pinpoint, "uploadGuestScreenshot")).toEqual([]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("keeps the revoke until a renewal that was in flight at the stop has surely expired", async () => {
    const previewUrl = "http://preview.example.test/";
    const pinpoint = renewingPinpoint(previewUrl);
    const instance = await reviewHost(pinpoint.handler, {
      issue: pinpoint.issue, hostRpc: () => hostFetch(),
      // Pinpoint is down, so the revoke stays queued and its drop time matters.
      revoke: async () => { throw new Error("Pinpoint is unavailable"); },
    });
    try {
      await plugin(instance.bb);
      const { share, cookie } = await startReview(instance);
      const token = await proxyTokenOf(share, cookie);
      const issued = () => callsOf(instance.pinpoint, "issueGuestPass");
      const renewal = pinpoint.hold("issueGuestPass");
      const preview = fetch(`${share.localUrl}preview/${token}/`).then((response) => response.status, () => 0);
      await renewal.started;
      const inFlight = issued().at(-1)!;
      const stopAt = Date.now();
      await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
      const [key] = await instance.bb.storage.kv.list("revoked-share:");
      expect(key).toBe(`revoked-share:${share.id}`);
      const { revokedAt: queuedAt, reviewRef } = (await instance.bb.storage.kv.get(key!)) as { revokedAt: number; reviewRef: string };
      expect(reviewRef).toBe(inFlight.reviewRef);
      // Pinpoint refuses the renewal after its deadline, and a pass it issues
      // by then lives one TTL. The revoke must outlive that pass.
      const { deadline } = inFlight;
      expect(deadline).toBeTypeOf("number");
      expect(deadline!).toBeLessThanOrEqual(stopAt + PASS_ISSUE_DEADLINE_MS);
      expect(queuedAt).toBeGreaterThanOrEqual(stopAt);
      expect(queuedAt + PASS_REVOKE_MAX_AGE_MS).toBeGreaterThan(deadline! + PINPOINT_PASS_TTL_MS);
      const before = issued().length;
      renewal.release();
      expect(await preview).not.toBe(200);
      // No issue starts after the stop.
      expect(await fetch(`${share.localUrl}preview/${token}/`).then((response) => response.status, () => 0)).not.toBe(200);
      expect(issued()).toHaveLength(before);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("retries a failed pass revoke with backoff until Pinpoint is back", async () => {
    let pinpointDown = true;
    const instance = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { rows: [] }), {
      revoke: async () => {
        if (pinpointDown) throw new Error("Pinpoint is unavailable");
        return { ok: true };
      },
    });
    try {
      await plugin(instance.bb);
      const { share } = await startReview(instance);
      const reviewRef = callsOf(instance.pinpoint, "issueGuestPass")[0]!.reviewRef!;
      await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
      await vi.waitFor(async () => expect(await instance.bb.storage.kv.list("revoked-share:")).toEqual([`revoked-share:${share.id}`]));
      expect(callsOf(instance.pinpoint, "revokeGuestPass")).toHaveLength(1);
      pinpointDown = false;
      await vi.waitFor(async () => {
        expect(callsOf(instance.pinpoint, "revokeGuestPass")).toEqual([{ reviewRef }, { reviewRef }]);
        expect(await instance.bb.storage.kv.list("revoked-share:")).toEqual([]);
      }, { timeout: 5_000 });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("keeps retrying a failed pass revoke after a restart", async () => {
    let pinpointDown = true;
    let instance: FakePluginHost = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { rows: [] }), {
      revoke: async () => {
        if (pinpointDown) throw new Error("Pinpoint is unavailable");
        return { ok: true };
      },
    });
    const calls = (instance as FakePluginHost & { pinpoint: PinpointCall[] }).pinpoint;
    try {
      await plugin(instance.bb);
      const { share } = await startReview(instance);
      const reviewRef = callsOf(calls, "issueGuestPass")[0]!.reviewRef!;
      await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
      await vi.waitFor(async () => expect(await instance.bb.storage.kv.list("revoked-share:")).toEqual([`revoked-share:${share.id}`]));
      instance = await instance.harness.lifecycle.reload(plugin);
      // The new runtime waits for its backoff before it retries.
      expect(callsOf(calls, "revokeGuestPass")).toHaveLength(1);
      pinpointDown = false;
      await vi.waitFor(async () => {
        expect(callsOf(calls, "revokeGuestPass")).toEqual([{ reviewRef }, { reviewRef }]);
        expect(await instance.bb.storage.kv.list("revoked-share:")).toEqual([]);
      }, { timeout: 5_000 });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  // Lets a test fail kv writes or reads for revokes, as a busy disk would.
  const isRevokeKey = (key: string) => key.startsWith("pass-revoke:") || key.startsWith("revoked-share:");
  function kvFaults(instance: FakePluginHost) {
    const faults = { failSet: false, failList: 0, holdSet: null as Promise<void> | null };
    const kv = instance.bb.storage.kv;
    const set = kv.set.bind(kv);
    const list = kv.list.bind(kv);
    kv.set = (async (key: string, value: unknown) => {
      if (faults.holdSet && isRevokeKey(key)) await faults.holdSet;
      if (faults.failSet && isRevokeKey(key)) throw new Error("SQLITE_BUSY: database is locked");
      return set(key, value as never);
    }) as typeof kv.set;
    kv.list = (async (prefix?: string) => {
      if (faults.failList > 0 && prefix === "pass-revoke:") {
        faults.failList -= 1;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      return list(prefix);
    }) as typeof kv.list;
    return faults;
  }

  it("keeps every undelivered revoke until its pass has surely expired", async () => {
    const instance = await reviewHost(async () => ({ ok: true }), {
      revoke: async () => { throw new Error("Pinpoint is unavailable"); },
    });
    try {
      // All young enough that a pass may live.
      const young = Array.from({ length: 300 }, (_, index) => `pass-revoke:review_${String(index).padStart(4, "0")}`);
      for (const key of young) await instance.bb.storage.kv.set(key, { queuedAt: Date.now() - 60 * 60_000 });
      await instance.bb.storage.kv.set("pass-revoke:review_stale", { queuedAt: Date.now() - PASS_REVOKE_MAX_AGE_MS - 1 });
      await plugin(instance.bb);
      await vi.waitFor(async () => {
        expect((await instance.bb.storage.kv.list("pass-revoke:")).sort()).toEqual(young);
      });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("caps the pass revokes that wait, and drops the oldest first", async () => {
    const instance = await reviewHost(async () => ({ ok: true }), {
      revoke: async () => { throw new Error("Pinpoint is unavailable"); },
    });
    try {
      const keys = Array.from({ length: MAX_PENDING_PASS_REVOKES + 3 }, (_, index) => `pass-revoke:review_${String(index).padStart(5, "0")}`);
      for (const key of keys) await instance.bb.storage.kv.set(key, { queuedAt: Date.now() });
      await plugin(instance.bb);
      await vi.waitFor(async () => {
        expect((await instance.bb.storage.kv.list("pass-revoke:")).sort()).toEqual(keys.slice(3));
      });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 20_000);

  it("keeps the cap when a row delete leaves revokes that wait for their pass only", async () => {
    const instance = await reviewHost(async () => ({ ok: true }), {
      revoke: async () => { throw new Error("Pinpoint is unavailable"); },
    });
    try {
      const passKeys = Array.from({ length: MAX_PENDING_PASS_REVOKES }, (_, index) => `pass-revoke:review_${String(index).padStart(5, "0")}`);
      for (const key of passKeys) await instance.bb.storage.kv.set(key, { queuedAt: Date.now() });
      // Three revoked shares whose rows the first batch deletes. Each still has a pass to end.
      for (const index of [0, 1, 2]) {
        await instance.bb.storage.kv.set(`revoked-share:share_cap_${index}`, { revokedAt: Date.now() - 1_000, reviewRef: `review_cap_${index}` });
      }
      await plugin(instance.bb);
      // The batch turns them into pass-only revokes. The cap drops the oldest, so the total stays at the limit.
      await vi.waitFor(async () => {
        expect(await instance.bb.storage.kv.list("revoked-share:")).toEqual([]);
        expect((await instance.bb.storage.kv.list("pass-revoke:")).sort()).toEqual(passKeys);
      }, { timeout: 5_000 });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 20_000);

  it("never starts a second revoke call for a review whose call is still in flight", async () => {
    const { promise: pinpointBack, resolve: answer } = Promise.withResolvers<void>();
    const instance = await reviewHost(async () => ({ ok: true }), {
      revoke: async (reviewRef) => {
        if (reviewRef === "review_fail") throw new Error("Pinpoint is unavailable");
        await pinpointBack;
        return { ok: true };
      },
    });
    const revokesOf = (reviewRef: string) => callsOf((instance as typeof instance & { pinpoint: PinpointCall[] }).pinpoint, "revokeGuestPass")
      .filter((input) => input.reviewRef === reviewRef);
    try {
      await instance.bb.storage.kv.set("pass-revoke:review_hang", { queuedAt: Date.now() });
      await instance.bb.storage.kv.set("pass-revoke:review_fail", { queuedAt: Date.now() });
      await plugin(instance.bb);
      // review_fail keeps failing, so retry timers keep firing while review_hang waits.
      await vi.waitFor(() => expect(revokesOf("review_fail").length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
      expect(revokesOf("review_hang")).toHaveLength(1);
      answer();
      await vi.waitFor(async () => expect(await instance.bb.storage.kv.list("pass-revoke:")).toEqual(["pass-revoke:review_fail"]));
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 10_000);

  it("bounds revoke calls in flight and sends the rest when slots free up", async () => {
    const { promise: pinpointBack, resolve: answer } = Promise.withResolvers<void>();
    const instance = await reviewHost(async () => ({ ok: true }), {
      revoke: async () => {
        await pinpointBack;
        return { ok: true };
      },
    });
    const revokes = () => callsOf((instance as typeof instance & { pinpoint: PinpointCall[] }).pinpoint, "revokeGuestPass");
    try {
      const keys = Array.from({ length: 20 }, (_, index) => `pass-revoke:review_${String(index).padStart(2, "0")}`);
      for (const key of keys) await instance.bb.storage.kv.set(key, { queuedAt: Date.now() });
      await plugin(instance.bb);
      await vi.waitFor(() => expect(revokes()).toHaveLength(MAX_PASS_REVOKES_IN_FLIGHT), { timeout: 3_000 });
      // Later retries find every slot busy and the same reviews still in flight.
      await new Promise((resolve) => setTimeout(resolve, 3_500));
      expect(revokes()).toHaveLength(MAX_PASS_REVOKES_IN_FLIGHT);
      expect(new Set(revokes().map((input) => input.reviewRef)).size).toBe(MAX_PASS_REVOKES_IN_FLIGHT);
      answer();
      // Freed slots send the rest without another backoff.
      await vi.waitFor(async () => {
        expect(new Set(revokes().map((input) => input.reviewRef)).size).toBe(keys.length);
        expect(await instance.bb.storage.kv.list("pass-revoke:")).toEqual([]);
      }, { timeout: 2_000 });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("moves a failing revoke to the back, so failing revokes at the front never block a healthy one", async () => {
    const instance = await reviewHost(async () => ({ ok: true }), {
      revoke: async (reviewRef) => {
        if (reviewRef.startsWith("review_bad")) throw new Error("Pinpoint refused");
        return { ok: true };
      },
    });
    const revokes = () => callsOf(instance.pinpoint, "revokeGuestPass").map((input) => input.reviewRef!);
    try {
      // Eight failing revokes fill every slot ahead of one healthy revoke.
      const failing = Array.from({ length: MAX_PASS_REVOKES_IN_FLIGHT }, (_, index) => `review_bad${index}`);
      for (const reviewRef of [...failing, "review_good"]) {
        await instance.bb.storage.kv.set(`pass-revoke:${reviewRef}`, { queuedAt: Date.now() });
      }
      await plugin(instance.bb);
      // The first round fills every slot with failing revokes. The next round sends the healthy one first.
      await vi.waitFor(() => expect(revokes()).toContain("review_good"), { timeout: 4_000 });
      expect(revokes().indexOf("review_good")).toBe(MAX_PASS_REVOKES_IN_FLIGHT);
      // The healthy revoke leaves the queue. The failing ones stay on the queue backoff.
      await vi.waitFor(async () => expect((await instance.bb.storage.kv.list("pass-revoke:")).sort())
        .toEqual(failing.map((reviewRef) => `pass-revoke:${reviewRef}`).sort()));
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("warns the owner when a pass revoke cannot be saved, and saves it on a later retry", async () => {
    let pinpointDown = true;
    const instance = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { rows: [] }), {
      revoke: async () => {
        if (pinpointDown) throw new Error("Pinpoint is unavailable");
        return { ok: true };
      },
    });
    const faults = kvFaults(instance);
    try {
      await plugin(instance.bb);
      const { share } = await startReview(instance);
      const reviewRef = callsOf(instance.pinpoint, "issueGuestPass")[0]!.reviewRef!;
      faults.failSet = true;
      expect(await instance.harness.behavior.callRpc("revoke", { shareId: share.id })).toEqual({
        stopped: true,
        warning: PASS_REVOKE_NOT_SAVED_WARNING,
      });
      expect(await instance.bb.storage.kv.list("revoked-share:")).toEqual([]);
      faults.failSet = false;
      // The retry timer writes the record, so a restart now keeps the revoke.
      await vi.waitFor(async () => expect(await instance.bb.storage.kv.list("revoked-share:")).toEqual([`revoked-share:${share.id}`]), { timeout: 5_000 });
      pinpointDown = false;
      await vi.waitFor(async () => expect(await instance.bb.storage.kv.list("revoked-share:")).toEqual([]), { timeout: 5_000 });
      expect(callsOf(instance.pinpoint, "revokeGuestPass").at(-1)).toEqual({ reviewRef });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("settles the owner's revoke as soon as Pinpoint accepts it, even while the save is pending", async () => {
    const instance = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { rows: [] }));
    const faults = kvFaults(instance);
    const { promise: saveGate, resolve: releaseSave } = Promise.withResolvers<void>();
    try {
      await plugin(instance.bb);
      const { share } = await startReview(instance);
      faults.holdSet = saveGate;
      const startedAt = performance.now();
      // Pinpoint accepts the revoke at once. The kv write hangs.
      expect(await instance.harness.behavior.callRpc("revoke", { shareId: share.id })).toEqual({ stopped: true });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect(callsOf(instance.pinpoint, "revokeGuestPass")).toHaveLength(1);
    } finally {
      releaseSave();
      await instance.harness.lifecycle.dispose();
    }
  });

  it("bounds the owner's revoke overall, including a slow synchronous stop", async () => {
    const { promise: pinpointBack, resolve: answer } = Promise.withResolvers<void>();
    const instance = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { rows: [] }), {
      revoke: async () => {
        await pinpointBack;
        return { ok: true };
      },
    });
    const faults = kvFaults(instance);
    const { promise: saveGate, resolve: releaseSave } = Promise.withResolvers<void>();
    const publish = instance.bb.realtime.publish.bind(instance.bb.realtime);
    try {
      await plugin(instance.bb);
      const { share } = await startReview(instance);
      faults.holdSet = saveGate;
      // The stop itself blocks for 2 s, like a slow SQLite delete.
      instance.bb.realtime.publish = ((channel: string, payload: { state?: string }) => {
        if (payload?.state === "stopped") {
          const until = Date.now() + 2_000;
          while (Date.now() < until) { /* blocks */ }
        }
        return publish(channel as never, payload as never);
      }) as typeof instance.bb.realtime.publish;
      const startedAt = performance.now();
      const revoked = await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
      const elapsed = performance.now() - startedAt;
      expect(revoked).toEqual({ stopped: true, warning: PASS_REVOKE_NOT_SAVED_WARNING });
      // 5 s in total, not 2 s of stop plus 5 s of waiting.
      expect(elapsed).toBeGreaterThanOrEqual(4_900);
      expect(elapsed).toBeLessThan(5_600);
    } finally {
      answer();
      releaseSave();
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("retries a failed startup read of stored revokes", async () => {
    const instance = await reviewHost(async () => ({ ok: true }));
    const faults = kvFaults(instance);
    try {
      await instance.bb.storage.kv.set("pass-revoke:review_left", { queuedAt: Date.now() });
      faults.failList = 1;
      await plugin(instance.bb);
      await vi.waitFor(async () => {
        expect(callsOf(instance.pinpoint, "revokeGuestPass")).toEqual([{ reviewRef: "review_left" }]);
        expect(await instance.bb.storage.kv.list("pass-revoke:")).toEqual([]);
      }, { timeout: 5_000 });
      expect(faults.failList).toBe(0);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("refuses a preview on another port of a loopback BB app URL, and refuses that port at connect", async () => {
    for (const previewUrl of ["http://127.0.0.1:4000/", "http://localhost:4000/", "http://[::1]:4000/"]) {
      const instance = await reviewHost(fullPinpoint(previewUrl), { appUrl: "http://localhost:4000", hostRpc: () => hostFetch() });
      try {
        await plugin(instance.bb);
        await expect(startReview(instance), previewUrl).rejects.toThrow(/cannot be a shared preview target/);
        expect(callsOf(instance.pinpoint, "issueGuestPass"), previewUrl).toEqual([]);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    }
    const hostCalls: Array<{ refusedPorts: number[] }> = [];
    const previewUrl = "http://preview.example.test/";
    const instance = await reviewHost(fullPinpoint(previewUrl), {
      appUrl: "http://localhost:4000",
      hostRpc: ({ input }) => {
        hostCalls.push(input as { refusedPorts: number[] });
        return hostFetch();
      },
    });
    try {
      await plugin(instance.bb);
      const { share, cookie } = await startReview(instance);
      expect((await fetch(`${share.localUrl}preview/${await proxyTokenOf(share, cookie)}/`)).status).toBe(200);
      expect(hostCalls.map((call) => [...call.refusedPorts].sort())).toEqual([[38886, 4000].sort()]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("refuses a review whose preview names BB's own server, and never fetches it", async () => {
    // The fake BB server listens on 127.0.0.1:38886 and is served at https://bb.example.test.
    const aliases = [
      "https://owner--38886.getbb.app./",
      "https://bb.example.test./",
      "https://BB.example.test../",
      // The same host on the other scheme is still BB.
      "http://bb.example.test/",
      "http://bb.example.test:443/",
      "http://localhost..:38886/",
      "http://localhost.localdomain:38886/",
      "http://localhost6:38886/",
      "http://localhost6.localdomain6:38886/",
      "http://ip6-localhost:38886/",
      "http://ip6-loopback:38886/",
      "http://[::ffff:0:7f00:1]:38886/",
      "http://[64:ff9b:1::7f00:1]:38886/",
      "http://[::1]:38886/",
      "http://0.0.0.0:38886/",
      "http://bb-rebind.example.test:38886/",
    ];
    for (const previewUrl of aliases) {
      const hostCalls: unknown[] = [];
      const instance = await reviewHost(fullPinpoint(previewUrl), {
        appUrl: "https://bb.example.test",
        hostRpc: (call) => {
          hostCalls.push(call.input);
          return hostFetch();
        },
      });
      try {
        await plugin(instance.bb);
        await expect(startReview(instance), previewUrl).rejects.toThrow(/cannot be a shared preview target/);
        expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
        expect(hostCalls, previewUrl).toEqual([]);
        expect(callsOf(instance.pinpoint, "prepareGuestProxy"), previewUrl).toEqual([]);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    }
  }, 30_000);

  it("gives each guest its own preview position; guests never move the owner or each other", async () => {
    const previewUrl = "http://preview.example.test/";
    let ownerUrl = previewUrl;
    const instance = await reviewHost(async (method) => {
      if (method === "liveTarget") return { url: ownerUrl };
      if (method === "listGuest") return { rows: [] };
      return { ok: true };
    });
    try {
      await plugin(instance.bb);
      const { share, cookie: cookieA, csrfToken: csrfA } = await startReview(instance);
      const { cookie: cookieB, csrfToken: csrfB } = await joinGuest(share, (await invite(instance, share, "reviewer", "Second guest")).secret);

      expect((await guestNavigate(share, cookieA, csrfA, `${previewUrl}a`)).status).toBe(200);
      expect(await guestPosition(share, cookieA)).toBe(`${previewUrl}a`);
      expect(await guestPosition(share, cookieB)).toBe(previewUrl);

      expect((await guestNavigate(share, cookieB, csrfB, `${previewUrl}b`)).status).toBe(200);
      expect(await guestPosition(share, cookieA)).toBe(`${previewUrl}a`);
      expect(await guestPosition(share, cookieB)).toBe(`${previewUrl}b`);

      // Each guest's Pinpoint calls use its own position and its own participant.
      const listed = callsOf(instance.pinpoint, "listGuest");
      const byParticipant = new Map<string, Set<string>>();
      for (const input of listed) byParticipant.set(input.participantRef!, (byParticipant.get(input.participantRef!) ?? new Set()).add(input.url!));
      expect(byParticipant.size).toBe(2);
      const [aUrls, bUrls] = [...byParticipant.values()];
      expect(aUrls).not.toContain(`${previewUrl}b`);
      expect(bUrls).not.toContain(`${previewUrl}a`);

      // The owner's move still reaches every guest.
      ownerUrl = `${previewUrl}owner`;
      expect(await guestPosition(share, cookieA)).toBe(`${previewUrl}owner`);
      expect(await guestPosition(share, cookieB)).toBe(`${previewUrl}owner`);

      // No guest action asks Pinpoint to move the owner's panel.
      const methods = new Set(instance.pinpoint.map((call) => call.method));
      expect(methods).toEqual(new Set(["issueGuestPass", "liveTarget", "listGuest"]));
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("drops a removed guest's position", async () => {
    const previewUrl = "http://preview.example.test/";
    const instance = await reviewHost(async (method) => {
      if (method === "liveTarget") return { url: previewUrl };
      if (method === "listGuest") return { rows: [] };
      return { ok: true };
    });
    try {
      await plugin(instance.bb);
      const { share, guest, cookie, csrfToken } = await startReview(instance);
      expect((await guestNavigate(share, cookie, csrfToken, `${previewUrl}next`)).status).toBe(200);
      await instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: guest.id });
      expect((await fetch(`${share.localUrl}api/state`, { headers: { cookie } })).status).toBe(401);
      // A new guest must not see the old guest's position.
      const fresh = await joinGuest(share, (await invite(instance, share)).secret);
      expect(await guestPosition(share, fresh.cookie)).toBe(previewUrl);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("refuses a queued guest navigation that waits across a guest removal", async () => {
    const previewUrl = "http://preview.example.test/";
    let lookupGate: Promise<void> | null = null;
    let lookupStarted: (() => void) | null = null;
    const instance = await reviewHost(async (method) => {
      if (method === "liveTarget") {
        lookupStarted?.();
        if (lookupGate) await lookupGate;
        return { url: previewUrl };
      }
      if (method === "listGuest") return { rows: [] };
      return { ok: true };
    });
    try {
      await plugin(instance.bb);
      const { share, guest, cookie, csrfToken } = await startReview(instance);
      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
      lookupGate = gate;
      lookupStarted = markStarted;
      // The poll holds the guest queue, so the move waits behind it.
      const poll = fetch(`${share.localUrl}api/state`, { headers: { cookie } }).then((response) => response.status, () => 0);
      await started;
      const navigating = guestNavigate(share, cookie, csrfToken, `${previewUrl}next`).then((response) => response.status);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: guest.id });
      lookupGate = null;
      release();
      await poll;
      expect(await navigating).toBe(401);
      const fresh = await joinGuest(share, (await invite(instance, share)).secret);
      expect(await guestPosition(share, fresh.cookie)).toBe(previewUrl);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  function storedIds(instance: FakePluginHost): string[] {
    const database = instance.bb.storage.database() as unknown as Database.Database;
    return (database.prepare("SELECT id FROM persistent_shares").all() as Array<{ id: string }>).map((row) => row.id);
  }

  async function runRestoreOnce(instance: FakePluginHost) {
    const service = instance.harness.behavior.runService("restore-shares");
    await new Promise((resolve) => setTimeout(resolve, 300));
    service.controller.abort();
    await service.done;
  }

  it("upgrade to 0.10.0: revokes Tailscale and quick shares with their guests and sessions, and restores a custom share", async () => {
    tunnel.start.mockClear();
    const instance = shareHost(await availablePort());
    try {
      // An old store: one share per removed way in, a tailnet guest by login
      // with a session, and a custom share.
      const database = instance.bb.storage.database() as unknown as Database.Database;
      instance.bb.storage.migrate(database as never, [...SHARE_MIGRATIONS]);
      const store = createShareStore(database as never);
      const startedAt = Date.now();
      for (const id of ["funnel_old", "serve_old", "quick_old", "custom_kept"]) {
        store.save({
          id: `share_${id}`, threadId: `thr_${id}`, title: `Session ${id}`, mode: "view", savedBefore012: false, tunnelMode: "custom",
          publicUrl: `https://share.example.test/s/share_${id}/`, passwordShare: false, previewUrl: null,
          startedAt, expiresAt: startedAt + 3_600_000, reviewRef: "", guestChat: false,
        });
      }
      database.exec(`
        UPDATE persistent_shares SET tunnel_mode = 'funnel' WHERE id = 'share_funnel_old';
        UPDATE persistent_shares SET tunnel_mode = 'serve' WHERE id = 'share_serve_old';
        UPDATE persistent_shares SET tunnel_mode = 'quick' WHERE id = 'share_quick_old';
        INSERT INTO share_guests (id, share_id, name, role, invite_hash, created_at, login)
          VALUES ('guest_tailnet', 'share_serve_old', 'Tailnet guest', 'viewer', randomblob(32), ${startedAt}, 'guest@example.com');
        INSERT INTO guest_sessions (token_hash, proxy_hash, share_id, guest_id, participant_ref, created_at, expires_at, listener)
          VALUES (randomblob(32), randomblob(32), 'share_serve_old', 'guest_tailnet', 'participant_tailnet', ${startedAt}, ${startedAt + 3_600_000}, 'serve');
        INSERT INTO share_guests (id, share_id, name, role, invite_hash, created_at)
          VALUES ('guest_quick', 'share_quick_old', 'Quick guest', 'viewer', randomblob(32), ${startedAt});
        INSERT INTO guest_sessions (token_hash, proxy_hash, share_id, guest_id, participant_ref, created_at, expires_at, listener)
          VALUES (randomblob(32), randomblob(32), 'share_quick_old', 'guest_quick', 'participant_quick', ${startedAt}, ${startedAt + 3_600_000}, 'quick')`);
      const rowsOf = (shareId: string) => database.prepare(
        "SELECT (SELECT count(*) FROM share_guests WHERE share_id = ?) AS guests, (SELECT count(*) FROM guest_sessions WHERE share_id = ?) AS sessions",
      ).get(shareId, shareId);
      expect(rowsOf("share_quick_old")).toEqual({ guests: 1, sessions: 1 });

      const warn = vi.spyOn(instance.bb.log, "warn");
      await plugin(instance.bb);
      // Before the restore runs, no RPC shows a share of a removed way in.
      const listed = (await instance.harness.behavior.callRpc("list", null)) as { shares: Array<{ id: string }> };
      expect(listed.shares.map((share) => share.id)).toEqual(["share_custom_kept"]);
      expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_quick_old" })).toEqual({ share: null });
      expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_serve_old" })).toEqual({ share: null });

      await runRestoreOnce(instance);
      const restored = (await instance.harness.behavior.callRpc("list", null)) as { shares: Array<{ id: string; ready: boolean }> };
      expect(restored.shares).toEqual([expect.objectContaining({ id: "share_custom_kept", ready: true })]);
      for (const id of ["funnel_old", "serve_old"]) {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`revoking shared session share_${id}: its Tailscale way in was removed`));
      }
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("revoking shared session share_quick_old: its Cloudflare quick tunnel was removed"),
      );
      // The rows, the tailnet and quick guests and their sessions are gone. Only the custom tunnel ran.
      await vi.waitFor(() => {
        expect(database.prepare("SELECT id FROM persistent_shares").all()).toEqual([{ id: "share_custom_kept" }]);
        expect(rowsOf("share_quick_old")).toEqual({ guests: 0, sessions: 0 });
        expect(database.prepare("SELECT count(*) AS count FROM share_guests").get()).toEqual({ count: 0 });
        expect(database.prepare("SELECT count(*) AS count FROM guest_sessions").get()).toEqual({ count: 0 });
      });
      expect(tunnel.start.mock.calls.map((call) => (call as unknown as [{ customHostname: string }])[0].customHostname)).toEqual(["share.example.test"]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("closes access and keeps a saved revoke when the row delete fails", async () => {
    let instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_delete_fails");
      const { cookie } = await inviteCookie(instance, share);
      tunnel.stop.mockClear();
      storeFaults.failDelete = true;

      const revoked = await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
      // The kv marker is saved, so the revoke is durable without the row delete.
      expect(revoked).toEqual({ stopped: true });
      expect(await instance.bb.storage.kv.list("revoked-share:")).toEqual([`revoked-share:${share.id}`]);
      const state = await fetch(`${share.localUrl}api/state`, { headers: { cookie } }).then((response) => response.status, () => 0);
      expect([0, 401, 404]).toContain(state);
      await vi.waitFor(() => expect(tunnel.stop).toHaveBeenCalled());
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
      expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_delete_fails" })).toEqual({ share: null });
      // The row is still on disk, so only the revoke marker keeps it closed.
      expect(storedIds(instance)).toEqual([share.id]);

      tunnel.start.mockClear();
      instance = await instance.harness.lifecycle.reload(plugin);
      await runRestoreOnce(instance);
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });

      // The retry removes the row and the marker once the database works.
      storeFaults.failDelete = false;
      await vi.waitFor(async () => {
        expect(storedIds(instance)).toEqual([]);
        expect(await instance.bb.storage.kv.list("revoked-share:")).toEqual([]);
      }, { timeout: 5_000, interval: 100 });
    } finally {
      storeFaults.failDelete = false;
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("stops a live share by thread even when data.db reads fail", async () => {
    const instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_read_fails");
      const { cookie } = await inviteCookie(instance, share);
      storeFaults.failRead = true;
      expect(await instance.harness.behavior.callRpc("stop", { threadId: "thr_read_fails" })).toEqual({ stopped: true });
      const cli = await instance.harness.behavior.runCli(["stop", "thr_read_fails"], {} as never) as { stdout?: string };
      expect(cli.stdout).toContain("No stored share");
      const state = await fetch(`${share.localUrl}api/state`, { headers: { cookie } }).then((response) => response.status, () => 0);
      expect([0, 401, 404]).toContain(state);
    } finally {
      storeFaults.failRead = false;
      await instance.harness.lifecycle.dispose();
    }
  });

  it("warns that access can come back when both the row delete and the marker write fail", async () => {
    const instance = shareHost(await availablePort());
    const faults = kvFaults(instance);
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_both_fail");
      storeFaults.failDelete = true;
      faults.failSet = true;
      expect(await instance.harness.behavior.callRpc("revoke", { shareId: share.id })).toEqual({ stopped: true, warning: REVOKE_NOT_SAVED_WARNING });
      // Access is closed now, and the retry finishes the revoke once the disk works.
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
      storeFaults.failDelete = false;
      faults.failSet = false;
      await vi.waitFor(async () => {
        expect(storedIds(instance)).toEqual([]);
        expect(await instance.bb.storage.kv.list("revoked-share:")).toEqual([]);
      }, { timeout: 5_000, interval: 100 });
    } finally {
      storeFaults.failDelete = false;
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("warns at once when the row delete and the marker write fail but Pinpoint ends the pass", async () => {
    const instance = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { rows: [] }), {
      // Pinpoint answers after the failed marker write.
      revoke: async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { ok: true };
      },
    });
    const faults = kvFaults(instance);
    try {
      await plugin(instance.bb);
      const { share } = await startReview(instance);
      storeFaults.failDelete = true;
      faults.failSet = true;
      const startedAt = performance.now();
      expect(await instance.harness.behavior.callRpc("revoke", { shareId: share.id })).toEqual({ stopped: true, warning: REVOKE_NOT_SAVED_WARNING });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect(callsOf(instance.pinpoint, "revokeGuestPass")).toHaveLength(1);
    } finally {
      storeFaults.failDelete = false;
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("warns at once when the marker write fails while Pinpoint is still ending the pass", async () => {
    const answer = Promise.withResolvers<void>();
    const instance = await reviewHost(async (method) => (method === "liveTarget" ? { url: "http://preview.example.test/" } : { rows: [] }), {
      // Pinpoint answers only after the owner has the result.
      revoke: async () => {
        await answer.promise;
        return { ok: true };
      },
    });
    const faults = kvFaults(instance);
    try {
      await plugin(instance.bb);
      const { share } = await startReview(instance);
      storeFaults.failDelete = true;
      faults.failSet = true;
      const startedAt = performance.now();
      expect(await instance.harness.behavior.callRpc("revoke", { shareId: share.id })).toEqual({ stopped: true, warning: REVOKE_NOT_SAVED_WARNING });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
    } finally {
      answer.resolve();
      storeFaults.failDelete = false;
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("keeps stored shares closed until the revoke markers can be read", async () => {
    let instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      const revoked = await start(instance, "thr_markers_revoked");
      await start(instance, "thr_markers_live");
      // The revoked row stays on disk. Only its kv marker keeps it closed.
      storeFaults.failDelete = true;
      await instance.harness.behavior.callRpc("revoke", { shareId: revoked.id });
      tunnel.start.mockClear();
      let failReads = 2;
      instance = await instance.harness.lifecycle.reload((bb) => {
        const list = bb.storage.kv.list.bind(bb.storage.kv);
        bb.storage.kv.list = (async (prefix?: string) => {
          if (failReads > 0) {
            failReads -= 1;
            throw new Error("SQLITE_BUSY: database is locked");
          }
          return list(prefix);
        }) as typeof bb.storage.kv.list;
        return plugin(bb);
      });
      // Fail closed: nothing is listed or restored while the markers are unread.
      await expect(instance.harness.behavior.callRpc("list", null)).rejects.toThrow(/still reading its revoked shares/);
      await runRestoreOnce(instance);
      expect(tunnel.start).not.toHaveBeenCalled();
      // The retry reads the markers. Then only the live share comes back.
      await vi.waitFor(async () => expect(failReads).toBe(0), { timeout: 5_000 });
      await vi.waitFor(async () => {
        const { shares } = await instance.harness.behavior.callRpc("list", null) as { shares: Array<{ threadId: string }> };
        expect(shares.map((share) => share.threadId)).toEqual(["thr_markers_live"]);
      }, { timeout: 5_000 });
      await runRestoreOnce(instance);
      expect(tunnel.start).toHaveBeenCalledTimes(1);
    } finally {
      storeFaults.failDelete = false;
      await instance.harness.lifecycle.dispose();
    }
  }, 20_000);

  it("expires a share without throwing from the timer when the row delete fails", async () => {
    const port = await availablePort();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let instance = shareHost(port);
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_expiry_delete_fails");
      storeFaults.failDelete = true;
      // An exception in the timer callback would surface here.
      await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
      expect(storedIds(instance)).toEqual([share.id]);
      vi.useRealTimers();

      tunnel.start.mockClear();
      instance = await instance.harness.lifecycle.reload(plugin);
      await runRestoreOnce(instance);
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
      storeFaults.failDelete = false;
      await vi.waitFor(() => expect(storedIds(instance)).toEqual([]), { timeout: 5_000, interval: 100 });
    } finally {
      storeFaults.failDelete = false;
      vi.useRealTimers();
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("does not open a tunnel for a share revoked while it restores", async () => {
    let threadGate: Promise<void> | null = null;
    let threadLookupStarted: (() => void) | null = null;
    let instance = shareHost(await availablePort(), {
      threads: {
        get: async ({ threadId }) => {
          threadLookupStarted?.();
          if (threadGate) await threadGate;
          return makeThreadResponse({ id: threadId, title: `Session ${threadId}`, environmentId: null });
        },
        timeline: async () => ({ rows: [] }) as never,
      },
    });
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_restore_revoke");
      instance = await instance.harness.lifecycle.reload(plugin);
      tunnel.start.mockClear();

      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
      threadGate = gate;
      threadLookupStarted = markStarted;
      const service = instance.harness.behavior.runService("restore-shares");
      await started;
      expect(await instance.harness.behavior.callRpc("revoke", { shareId: share.id })).toEqual({ stopped: true });
      release();
      await new Promise((resolve) => setTimeout(resolve, 300));
      service.controller.abort();
      await service.done;

      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
      expect(storedIds(instance)).toEqual([]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("applies the live-share cap to restored shares", async () => {
    let instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      for (let index = 0; index < 100; index += 1) await start(instance, `thr_restore_${index}`);
      instance = await instance.harness.lifecycle.reload(plugin);
      // Rows written before the cap existed can exceed it.
      const database = instance.bb.storage.database() as unknown as Database.Database;
      database.exec(`INSERT INTO persistent_shares
        (id, thread_id, title, mode, tunnel_mode, public_url, access_code, access_code_salt, access_code_hash, preview_url, started_at, expires_at, review_ref)
        SELECT 'share_legacy_' || substr(id, 7), 'thr_legacy_' || substr(id, 7), title, mode, tunnel_mode, public_url, '',
          access_code_salt, access_code_hash, preview_url, 1, expires_at, review_ref
        FROM persistent_shares LIMIT 3`);
      const legacy = database.prepare("SELECT id FROM persistent_shares WHERE id LIKE 'share_legacy_%'").all() as Array<{ id: string }>;
      expect(legacy).toHaveLength(3);

      const service = instance.harness.behavior.runService("restore-shares");
      await vi.waitFor(async () => {
        const listed = (await instance.harness.behavior.callRpc("list", null)) as { shares: Array<{ id: string; ready: boolean }> };
        expect(listed.shares.filter((share) => share.ready)).toHaveLength(100);
      }, { timeout: 20_000, interval: 100 });
      await new Promise((resolve) => setTimeout(resolve, 200));
      service.controller.abort();
      await service.done;
      const listed = (await instance.harness.behavior.callRpc("list", null)) as { shares: Array<{ id: string; ready: boolean; localUrl: string }> };
      expect(listed.shares.filter((share) => share.ready)).toHaveLength(100);
      const origin = new URL(listed.shares.find((share) => share.ready)!.localUrl).origin;
      for (const { id } of legacy) expect((await fetch(`${origin}/s/${id}/`)).status).toBe(404);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 60_000);

  it("caps the number of live shares", async () => {
    const instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      for (let index = 0; index < 100; index += 1) await start(instance, `thr_cap_${index}`);
      await expect(start(instance, "thr_cap_100")).rejects.toThrow(/At most 100 can be live/);
      const first = (await instance.harness.behavior.callRpc("share", { threadId: "thr_cap_0" })) as { share: StartedShare };
      await instance.harness.behavior.callRpc("revoke", { shareId: first.share.id });
      await expect(start(instance, "thr_cap_100")).resolves.toMatchObject({ id: expect.stringMatching(/^share_/) });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 30_000);

  it("adds named guests by RPC and CLI with a one-time invite link that is never listed", async () => {
    const instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_guests");
      const byRpc = await invite(instance, share, "reviewer", "Ada");
      expect(byRpc.link).toMatch(/^https:\/\/share\.example\.test\/s\/share_[\w-]+\/#invite=[A-Za-z0-9_-]{43}$/);
      expect(byRpc.guest).toMatchObject({ id: expect.stringMatching(/^guest-[0-9a-f]{32}$/), name: "Ada", role: "reviewer", redeemedAt: null });

      const cli = await instance.harness.behavior.runCli(["guest", "thr_guests", "--name", "Lin", "--role", "viewer"], {} as never);
      expect(cli.exitCode).toBe(0);
      const cliSecret = /#invite=([A-Za-z0-9_-]+)/.exec(cli.stdout ?? "")?.[1];
      expect(cliSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(cli.stdout).toContain("Lin (viewer)");
      expect(cliSecret).not.toBe(byRpc.secret);

      const { guests } = (await instance.harness.behavior.callRpc("guests", { shareId: share.id })) as { guests: AddedGuest["guest"][] };
      expect(guests).toEqual([
        expect.objectContaining({ id: byRpc.guest.id, name: "Ada", role: "reviewer", redeemedAt: null }),
        expect.objectContaining({ name: "Lin", role: "viewer", redeemedAt: null }),
      ]);
      const views = [
        guests,
        await instance.harness.behavior.callRpc("list", null),
        await instance.harness.behavior.callRpc("status", { threadId: "thr_guests" }),
        await instance.harness.behavior.callRpc("share", { threadId: "thr_guests" }),
        await instance.harness.behavior.runCli(["list"], {} as never),
        await instance.harness.behavior.runCli(["status", "thr_guests"], {} as never),
      ];
      for (const view of views) {
        expect(JSON.stringify(view)).not.toContain(byRpc.secret);
        expect(JSON.stringify(view)).not.toContain(cliSecret!);
        expect(JSON.stringify(view)).not.toContain("#invite=");
      }
      expect(JSON.stringify(views[5])).toContain("Guest: Ada (reviewer)");
      // The database keeps only hashes of the secrets.
      const database = instance.bb.storage.database() as unknown as Database.Database;
      const dump = JSON.stringify(database.prepare("SELECT * FROM share_guests").all());
      expect(dump).not.toContain(byRpc.secret);
      expect(dump).not.toContain(cliSecret!);

      expect((await redeem(share, byRpc.secret)).status).toBe(200);
      const after = (await instance.harness.behavior.callRpc("guests", { shareId: share.id })) as { guests: AddedGuest["guest"][] };
      expect(after.guests.find((guest) => guest.id === byRpc.guest.id)?.redeemedAt).toEqual(expect.any(Number));
      await expect(instance.harness.behavior.callRpc("addGuest", { shareId: "share_missing", name: "Eve", role: "viewer" })).rejects.toThrow(/not live/);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("refuses the removed guest --login flag and creates no invite", async () => {
    const instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_login");
      const cli = await instance.harness.behavior.runCli(["guest", "thr_login", "--name", "Lin", "--login", "lin@example.test"], {} as never);
      expect(cli).toMatchObject({ exitCode: 2, stderr: "--login was removed in 0.8.0. Use --name to make an invite link.\n" });
      expect(cli.stdout ?? "").not.toContain("#invite=");
      const { guests } = (await instance.harness.behavior.callRpc("guests", { shareId: share.id })) as { guests: unknown[] };
      expect(guests).toEqual([]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("accepts each invite once", async () => {
    const instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_once");
      const { secret } = await invite(instance, share);
      const first = await redeem(share, secret);
      expect(first.status).toBe(200);
      const second = await redeem(share, secret);
      expect(second.status).toBe(401);
      expect(second.headers.get("set-cookie")).toBeNull();
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("keeps a redeemed guest signed in across a restart", async () => {
    let instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_restart");
      const { cookie, guest } = await inviteCookie(instance, share, "viewer");
      instance = await instance.harness.lifecycle.reload(plugin);
      await runRestoreOnce(instance);
      const { share: restored } = (await instance.harness.behavior.callRpc("share", { threadId: "thr_restart" })) as { share: StartedShare & { ready: boolean } };
      expect(restored).toMatchObject({ id: share.id, ready: true });
      const state = await fetch(`${restored.localUrl}api/state`, { headers: { cookie } });
      expect(state.status).toBe(200);
      expect(await state.json()).toMatchObject({ guest: { name: guest.name, role: "viewer" } });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("keeps a stopped share and a revoked share closed after a restart", async () => {
    let instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      const stopped = await start(instance, "thr_stopped");
      const revoked = await start(instance, "thr_revoked");
      const stoppedGuest = await inviteCookie(instance, stopped);
      const revokedGuest = await inviteCookie(instance, revoked);
      const unused = await invite(instance, revoked);
      expect(await instance.harness.behavior.callRpc("stop", { threadId: "thr_stopped" })).toEqual({ stopped: true });
      expect(await instance.harness.behavior.callRpc("revoke", { shareId: revoked.id })).toEqual({ stopped: true });

      tunnel.start.mockClear();
      instance = await instance.harness.lifecycle.reload(plugin);
      await runRestoreOnce(instance);
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
      expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_stopped" })).toEqual({ share: null });
      expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_revoked" })).toEqual({ share: null });
      expect(storedIds(instance)).toEqual([]);
      const database = instance.bb.storage.database() as unknown as Database.Database;
      expect(database.prepare("SELECT count(*) AS count FROM guest_sessions").get()).toEqual({ count: 0 });
      expect(database.prepare("SELECT count(*) AS count FROM share_guests").get()).toEqual({ count: 0 });

      // A later share brings the guest server back. Old cookies and invites stay dead.
      const next = await start(instance, "thr_next_share");
      const origin = new URL(next.localUrl).origin;
      for (const [share, guest] of [[stopped, stoppedGuest], [revoked, revokedGuest]] as const) {
        const local = { localUrl: `${origin}/s/${share.id}/` };
        const state = await fetch(`${local.localUrl}api/state`, { headers: { cookie: guest.cookie } });
        expect(state.status).not.toBe(200);
        expect((await redeem(local, unused.secret)).status).not.toBe(200);
      }
      expect((await fetch(`${next.localUrl}api/state`, { headers: { cookie: revokedGuest.cookie } })).status).toBe(401);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  it("sends the guest's own id to Pinpoint as its participant", async () => {
    const previewUrl = "http://preview.example.test/";
    const instance = await reviewHost(fullPinpoint(previewUrl), { hostRpc: () => hostFetch() });
    try {
      await plugin(instance.bb);
      const { share, guest, cookie, csrfToken } = await startReview(instance);
      const second = await invite(instance, share, "reviewer", "Second guest");
      const other = await joinGuest(share, second.secret);
      expect((await guestPost(share, cookie, csrfToken, "api/feedback", {
        comment: "Bigger", pinpoint: { url: previewUrl, comment: "Bigger", clientId: "cap_1" },
      })).status).toBe(200);
      expect((await guestPost(share, other.cookie, other.csrfToken, "api/feedback", {
        comment: "Smaller", pinpoint: { url: previewUrl, comment: "Smaller", clientId: "cap_2" },
      })).status).toBe(200);
      const captures = callsOf(instance.pinpoint, "captureGuest");
      expect(captures.map((input) => input.participantRef)).toEqual([guest.id, second.guest.id]);
      expect(guest.id).toMatch(/^guest-[0-9a-f]{32}$/);
      // Every guest call carries the participant of the guest who made it.
      const participants = new Set(instance.pinpoint
        .filter((call) => GUEST_METHODS.has(call.method))
        .map((call) => call.input.participantRef));
      expect(participants).toEqual(new Set([guest.id, second.guest.id]));
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("lets a viewer look at a review but never write to Pinpoint", async () => {
    const previewUrl = "http://preview.example.test/";
    const instance = await reviewHost(fullPinpoint(previewUrl), { hostRpc: () => hostFetch() });
    try {
      await plugin(instance.bb);
      const { share, cookie, csrfToken } = await startReview(instance, "thr_review", "viewer");
      const state = await fetch(`${share.localUrl}api/state`, { headers: { cookie } });
      expect(state.status).toBe(200);
      expect(await state.json()).toMatchObject({ guest: { role: "viewer" } });
      const capture = await guestPost(share, cookie, csrfToken, "api/feedback", {
        comment: "Bigger", pinpoint: { url: previewUrl, comment: "Bigger", clientId: "cap_1" },
      });
      expect(capture.status).toBe(403);
      const reply = await guestPost(share, cookie, csrfToken, "api/feedback", {
        comment: "Agreed", intent: { id: "ann_guest", action: "reply", text: "Agreed" },
      });
      expect(reply.status).toBe(403);
      expect(callsOf(instance.pinpoint, "captureGuest")).toEqual([]);
      expect(callsOf(instance.pinpoint, "replyGuest")).toEqual([]);
      expect(callsOf(instance.pinpoint, "deleteGuest")).toEqual([]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("upgrade to 0.11.0: revokes a stored password share on load, and its link stops working", async () => {
    const instance = shareHost(await availablePort());
    const warn = vi.spyOn(instance.bb.log, "warn");
    try {
      await plugin(instance.bb);
      const live = await start(instance, "thr_live");
      const id = await seedPasswordShare(instance, "thr_legacy");
      // Before the restore runs, no RPC shows it and it takes no guests.
      const listed = (await instance.harness.behavior.callRpc("list", null)) as { shares: Array<{ id: string }> };
      expect(listed.shares.map((share) => share.id)).toEqual([live.id]);
      expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_legacy" })).toEqual({ share: null });
      await expect(instance.harness.behavior.callRpc("addGuest", { shareId: id, name: "Pat", role: "viewer" }))
        .rejects.toThrow(/not live/);

      await runRestoreOnce(instance);
      expect(warn).toHaveBeenCalledWith(`revoking shared session ${id}: access codes were removed`);
      expect(storedIds(instance)).toEqual([live.id]);
      const origin = new URL(live.localUrl).origin;
      expect((await fetch(`${origin}/s/${id}/`)).status).toBe(404);
      expect((await fetch(`${origin}/s/${id}/api/state`)).status).toBe(404);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("upgrade to 0.12.0: ends an old review share, so it never shows the conversation, and restores an old view share at messages", async () => {
    const previewUrl = "http://preview.example.test/";
    const instance = await reviewHost(fullPinpoint(previewUrl));
    const warn = vi.spyOn(instance.bb.log, "warn");
    try {
      await plugin(instance.bb);
      const live = await start(instance, "thr_live_012");
      const database = instance.bb.storage.database() as unknown as Database.Database;
      const store = createShareStore(database as never);
      const seed = (threadId: string, mode: "view" | "review") => {
        const id = `share_${randomBytes(18).toString("base64url")}`;
        store.save({
          id, threadId, title: `Session ${threadId}`, mode, savedBefore012: false, tunnelMode: "custom",
          publicUrl: `https://share.example.test/s/${id}/`, passwordShare: false,
          previewUrl: mode === "review" ? previewUrl : null,
          startedAt: Date.now(), expiresAt: Date.now() + 3_600_000, reviewRef: mode === "review" ? `review_${id}` : "", guestChat: mode === "review",
        });
        // A row saved before 0.12.0 has no detail level.
        database.prepare("UPDATE persistent_shares SET detail_level = NULL WHERE id = ?").run(id);
        return id;
      };
      const oldReview = seed("thr_old_review", "review");
      const oldView = seed("thr_old_view", "view");

      await runRestoreOnce(instance);
      expect(warn).toHaveBeenCalledWith(`revoking shared session ${oldReview}: review shares from before 0.12.0 end on upgrade`);
      expect(storedIds(instance).sort()).toEqual([live.id, oldView].sort());
      const origin = new URL(live.localUrl).origin;
      expect((await fetch(`${origin}/s/${oldReview}/`)).status).toBe(404);
      expect((await fetch(`${origin}/s/${oldReview}/api/state`)).status).toBe(404);
      expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_old_review" })).toEqual({ share: null });
      const { share: view } = (await instance.harness.behavior.callRpc("share", { threadId: "thr_old_view" })) as { share: { id: string } };
      expect(view).toMatchObject({ id: oldView });
      expect(view).not.toHaveProperty("detailLevel");
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("stops the tunnel when no share is live", async () => {
    // Changed in 0.3.0: a custom tunnel used to keep running with no shares.
    tunnel.start.mockClear();
    tunnel.stop.mockClear();
    const port = await availablePort();
    let instance: FakePluginHost = createFakePluginHost({
      pluginId: "session-share",
      settings: { viewerPort: String(port), customHostname: "share.example.test", tunnelToken: "test-token" },
      sdk: { threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId, environmentId: null }) } },
    });
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_tunnel");
      expect(tunnel.start).toHaveBeenCalledTimes(1);
      await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
      expect(tunnel.stop).toHaveBeenCalledTimes(1);
      await expect(fetch(share.localUrl)).rejects.toThrow();

      instance = await instance.harness.lifecycle.reload(plugin);
      const service = instance.harness.behavior.runService("restore-shares");
      await new Promise((resolve) => setTimeout(resolve, 100));
      service.controller.abort();
      await service.done;
      expect(tunnel.start).toHaveBeenCalledTimes(1);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  // ---- Remove a guest (0.6.0) -------------------------------------------------

  async function guestsOf(instance: FakePluginHost, shareId: string) {
    return (await instance.harness.behavior.callRpc("guests", { shareId })) as { guests: AddedGuest["guest"][] };
  }

  it("removes one guest while two are signed in: only that guest loses state, preview and Pinpoint", async () => {
    const previewUrl = "http://preview.example.test/";
    const pinpoint = renewingPinpoint(previewUrl);
    const instance = await reviewHost(pinpoint.handler, { issue: pinpoint.issue, hostRpc: () => hostFetch() });
    try {
      await plugin(instance.bb);
      const removed = await startReview(instance);
      const { share } = removed;
      const kept = await joinGuest(share, (await invite(instance, share, "reviewer", "Kept")).secret);
      const unused = await invite(instance, share, "viewer", "Unused");
      const removedToken = await proxyTokenOf(share, removed.cookie);
      const keptToken = await proxyTokenOf(share, kept.cookie);
      expect((await fetch(`${share.localUrl}preview/${removedToken}/`)).status).toBe(200);

      expect(await instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: removed.guest.id })).toEqual({ removed: true });
      expect(await instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: unused.guest.id })).toEqual({ removed: true });
      // Removing a guest that is gone is a no-op.
      expect(await instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: removed.guest.id })).toEqual({ removed: false });
      const captures = resultsOf(pinpoint, "captureGuest").length;

      // The removed guest: no state, no preview, no Pinpoint write, no unused link.
      expect((await fetch(`${share.localUrl}api/state`, { headers: { cookie: removed.cookie } })).status).toBe(401);
      expect((await fetch(`${share.localUrl}preview/${removedToken}/`)).status).not.toBe(200);
      expect((await guestPost(share, removed.cookie, removed.csrfToken, "api/feedback", {
        comment: "Bigger", pinpoint: { url: previewUrl, comment: "Bigger", clientId: "cap_removed" },
      })).status).toBe(401);
      expect((await redeem(share, unused.secret)).status).toBe(401);
      expect(resultsOf(pinpoint, "captureGuest")).toHaveLength(captures);

      // The other guest keeps everything.
      expect((await fetch(`${share.localUrl}api/state`, { headers: { cookie: kept.cookie } })).status).toBe(200);
      expect((await fetch(`${share.localUrl}preview/${keptToken}/`)).status).toBe(200);
      expect((await guestPost(share, kept.cookie, kept.csrfToken, "api/feedback", {
        comment: "Smaller", pinpoint: { url: previewUrl, comment: "Smaller", clientId: "cap_kept" },
      })).status).toBe(200);
      expect((await guestsOf(instance, share.id)).guests.map((guest) => guest.name)).toEqual(["Kept"]);
      expect(instance.harness.inspection.realtimeSignals).toContainEqual(expect.objectContaining({
        channel: "session-share", payload: expect.objectContaining({ shareId: share.id, state: "guest-removed" }),
      }));
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("stores nothing from a capture that is in flight when its guest is removed", async () => {
    const previewUrl = "http://preview.example.test/";
    const pinpoint = renewingPinpoint(previewUrl);
    const instance = await reviewHost(pinpoint.handler, { issue: pinpoint.issue, hostRpc: () => hostFetch() });
    try {
      await plugin(instance.bb);
      const { share, guest, cookie, csrfToken } = await startReview(instance);
      const held = pinpoint.hold("captureGuest");
      const capture = guestPost(share, cookie, csrfToken, "api/feedback", {
        comment: "Bigger", pinpoint: { url: previewUrl, comment: "Bigger", clientId: "cap_1" },
      }).then((response) => response.status, () => 0);
      await held.started;
      // The capture is inside Pinpoint. Remove returns after the pass it holds is dead.
      expect(await instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: guest.id })).toEqual({ removed: true });
      held.release();
      expect(await capture).not.toBe(200);
      expect(resultsOf(pinpoint, "captureGuest").map((result) => result.ok)).toEqual([false]);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("warns when Pinpoint cannot confirm the cut-off of a removed guest", async () => {
    const previewUrl = "http://preview.example.test/";
    let issues = 0;
    const instance = await reviewHost(fullPinpoint(previewUrl), {
      hostRpc: () => hostFetch(),
      issue: async (input) => {
        issues += 1;
        if (issues > 1) throw new Error("Pinpoint is unavailable");
        return { reviewRef: input.reviewRef, pass: "pass_1", expiresAt: Date.now() + 3_600_000 };
      },
    });
    try {
      await plugin(instance.bb);
      const { share, guest, cookie } = await startReview(instance);
      expect(await instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: guest.id }))
        .toEqual({ removed: true, warning: CUT_OFF_NOT_CONFIRMED_WARNING });
      // Access is closed either way.
      expect((await fetch(`${share.localUrl}api/state`, { headers: { cookie } })).status).toBe(401);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("keeps the newest pass when two renewals would finish in reverse order", async () => {
    const previewUrl = "http://preview.example.test/";
    // A long pass, so Session Share keeps it cached between calls.
    const pinpoint = renewingPinpoint(previewUrl, 3_600_000);
    const instance = await reviewHost(pinpoint.handler, { issue: pinpoint.issue, hostRpc: () => hostFetch() });
    try {
      await plugin(instance.bb);
      const first = await startReview(instance);
      const { share } = first;
      const second = await invite(instance, share, "viewer", "Second");
      await joinGuest(share, second.secret);
      const kept = await joinGuest(share, (await invite(instance, share, "reviewer", "Kept")).secret);
      // The first removal's renewal stays inside Pinpoint. The second one
      // would reach Pinpoint first if it did not wait for it.
      const held = pinpoint.hold("issueGuestPass");
      const removeFirst = instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: first.guest.id });
      await held.started;
      const removeSecond = instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: second.guest.id });
      await new Promise((resolve) => setTimeout(resolve, 50));
      held.release();
      expect(await removeFirst).toEqual({ removed: true });
      expect(await removeSecond).toEqual({ removed: true });

      // The other guest's next calls use the pass Pinpoint holds.
      const before = pinpoint.state.results.length;
      for (const clientId of ["cap_a", "cap_b"]) {
        expect((await guestPost(share, kept.cookie, kept.csrfToken, "api/feedback", {
          comment: "Smaller", pinpoint: { url: previewUrl, comment: "Smaller", clientId },
        })).status).toBe(200);
      }
      expect(pinpoint.state.results.slice(before).every((result) => result.ok)).toBe(true);

      // Pinpoint holds another pass. The retry asks for a new one; it does not reuse the cached one.
      pinpoint.state.live = "pass_elsewhere";
      const issued = pinpoint.state.issued;
      const mark = pinpoint.state.results.length;
      expect((await guestPost(share, kept.cookie, kept.csrfToken, "api/feedback", {
        comment: "Smaller", pinpoint: { url: previewUrl, comment: "Smaller", clientId: "cap_c" },
      })).status).toBe(200);
      expect(pinpoint.state.issued).toBe(issued + 1);
      const after = pinpoint.state.results.slice(mark);
      expect(after.map(({ method, ok }) => ({ method, ok }))).toEqual([{ method: "captureGuest", ok: false }, { method: "captureGuest", ok: true }]);
      expect(after[1]!.pass).toBe(pinpoint.state.live);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("warns when a guest is removed before its review is restored", async () => {
    const previewUrl = "http://preview.example.test/";
    const pinpoint = renewingPinpoint(previewUrl);
    const first = await reviewHost(pinpoint.handler, { issue: pinpoint.issue, hostRpc: () => hostFetch() });
    let instance: FakePluginHost = first;
    try {
      await plugin(instance.bb);
      const { share, guest, cookie } = await startReview(first);
      instance = await instance.harness.lifecycle.reload(plugin);
      // The review is not restored, so its pass cannot be renewed yet.
      expect(await instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: guest.id }))
        .toEqual({ removed: true, warning: CUT_OFF_NOT_CONFIRMED_WARNING });
      await runRestoreOnce(instance);
      const { share: restored } = (await instance.harness.behavior.callRpc("share", { threadId: "thr_review" })) as { share: StartedShare };
      expect((await fetch(`${restored.localUrl}api/state`, { headers: { cookie } })).status).toBe(401);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("removes a guest by name from the CLI after a restart", async () => {
    let instance = shareHost(await availablePort());
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_remove_restart");
      const ada = await inviteCookie(instance, share, "viewer");
      const lin = await invite(instance, share, "viewer", "Lin");
      const linCookie = (await redeem(share, lin.secret)).headers.get("set-cookie")!.split(";", 1)[0]!;
      instance = await instance.harness.lifecycle.reload(plugin);
      await runRestoreOnce(instance);
      const { share: restored } = (await instance.harness.behavior.callRpc("share", { threadId: "thr_remove_restart" })) as { share: StartedShare };

      const cli = await instance.harness.behavior.runCli(["guest", "remove", "thr_remove_restart", "lin"], {} as never);
      expect(cli.exitCode).toBe(0);
      expect(cli.stdout).toContain("Lin");
      expect((await fetch(`${restored.localUrl}api/state`, { headers: { cookie: linCookie } })).status).toBe(401);
      expect((await fetch(`${restored.localUrl}api/state`, { headers: { cookie: ada.cookie } })).status).toBe(200);

      const missing = await instance.harness.behavior.runCli(["guest", "remove", "thr_remove_restart", "Nobody"], {} as never);
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toMatch(/No guest "Nobody"/);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  }, 15_000);

  describe("messages only, secrets and images", () => {
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    const githubToken = () => "ghp_" + "a".repeat(36);
    const awsKey = () => "AKIA" + "B".repeat(16);

    // Two lines of a private key body, with no key header.
    const keyBody = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ", "C7VJTUt9Us8cKjMzEfYyjiWA4R4ypbHyHbTHcXyZ2z0tP5Rk1cQ"];

    // A thread with a message, a command, an edit with a diff, an edit of a
    // secret file, and an image.
    function sharedHost(
      port: number,
      attachmentRead = vi.fn(async (_input: { projectId: string; path: string }) => ({ bytes: PNG, mimeType: "image/png", sizeBytes: PNG.length })),
      review = false,
    ) {
      let rows: unknown[] = [
        {
          ...conversationRow("u1", `Here is my key ${githubToken()}\n\nDB_PASSWORD="hunter two, ok!"\n\n${keyBody.join("\n")}`, 1),
          attachments: { localImagePaths: ["/attachments/shot.png"], imageUrls: [`data:image/png;base64,${PNG.toString("base64")}`, "https://evil.example.test/x.png"] },
        },
        {
          kind: "work", id: "w1", workKind: "command", status: "completed", createdAt: 2, sourceSeqStart: 2, sourceSeqEnd: 2,
          command: `curl -H "Authorization: Bearer ${"t".repeat(30)}" --token tok_flag_value_1 --password 'pass phrase x' api`, output: "TOP SECRET OUTPUT",
        },
        {
          kind: "work", id: "w2", workKind: "file-change", status: "completed", createdAt: 3, sourceSeqStart: 3, sourceSeqEnd: 3,
          change: {
            path: "/root/project/src/config.ts", diffStats: { added: 3, removed: 0 },
            diff: `--- a/src/config.ts\n+++ b/src/config.ts\n@@ -0,0 +1,3 @@\n+AWS_ACCESS_KEY_ID=${awsKey()}\n+${keyBody[0]}\n+${keyBody[1]}\n`,
          },
        },
        {
          kind: "work", id: "w3", workKind: "file-change", status: "completed", createdAt: 4, sourceSeqStart: 4, sourceSeqEnd: 4,
          change: {
            path: "/root/project/.env.local", diffStats: { added: 1, removed: 0 },
            diff: "--- a/.env.local\n+++ b/.env.local\n@@ -0,0 +1 @@\n+FEATURE_FLAG=plain-env-value\n",
          },
        },
        { kind: "conversation", id: "a1", role: "assistant", text: "Done.\n\n```openui-lang\nroot = Card([Text(\"private card\")])\n```", createdAt: 5, sourceSeqStart: 5, sourceSeqEnd: 5 },
      ];
      const threadChanged: Array<(event: { id: string; changes: string[] }) => void> = [];
      // While set, timeline reads wait for it.
      let hold: Promise<void> | null = null;
      let status = "idle";
      const instance = createFakePluginHost({
        pluginId: "session-share",
        settings: { viewerPort: String(port) },
        sdk: {
          subscribe: ((input: { event: string; callback: (event: { id: string; changes: string[] }) => void }) => {
            if (input.event !== "thread:changed") return () => {};
            threadChanged.push(input.callback);
            return () => threadChanged.splice(threadChanged.indexOf(input.callback), 1);
          }) as never,
          threads: {
            get: async ({ threadId }) => makeThreadResponse({ id: threadId, title: `Session ${threadId}`, environmentId: review ? "env_review" : null, status: status as never }),
            timeline: async () => {
              await hold;
              return { rows, maxSeq: 5 } as never;
            },
            events: { list: async () => [] as never },
          },
          projects: { attachments: { read: attachmentRead } } as never,
          ...(review ? {
            environments: { get: async () => ({ hostId: "host_review" }) as never },
            plugins: {
              list: (async () => ({ plugins: [{ id: "pinpoint", enabled: true, version: PINPOINT_REVIEW_MIN_VERSION }] })) as never,
              callRpc: (async ({ method, input }: { method: string; input: PinpointInput }) => {
                if (method === "issueGuestPass") return { reviewRef: input.reviewRef, pass: "pass_1", expiresAt: Date.now() + 3_600_000 };
                if (method === "liveTarget") return { url: "http://preview.example.test/" };
                if (method === "listGuest") return { rows: [] };
                return { ok: true };
              }) as never,
            },
          } : {}),
        },
      });
      return {
        instance,
        attachmentRead,
        setRows: (next: (current: unknown[]) => unknown[]) => { rows = next(rows); },
        setHold: (next: Promise<void> | null) => { hold = next; },
        setStatus: (next: string) => { status = next; },
        changed: (threadId: string, changes: string[]) => { for (const callback of [...threadChanged]) callback({ id: threadId, changes }); },
      };
    }

    // Every secret value in the thread, and the secret file's plain value.
    const secrets = () => [
      githubToken(), awsKey(), "t".repeat(30), "hunter two", "tok_flag_value_1", "pass phrase x", ...keyBody, "plain-env-value",
    ];

    async function startAt(instance: FakePluginHost, threadId: string, mode = "view") {
      return ((await instance.harness.behavior.callRpc("start", {
        threadId, durationMinutes: 60, mode,
      })) as { share: StartedShare }).share;
    }

    type StateMessage = { id: string; role: string; text: string; html: string; images?: number };
    async function guestState(share: StartedShare, cookie: string, query = "") {
      const response = await fetch(`${share.localUrl}api/state${query}`, { headers: { cookie } });
      expect(response.status).toBe(200);
      return await response.json() as { share: Record<string, unknown>; messages: StateMessage[] };
    }

    // Reads the stream for a short time and returns its raw text.
    async function streamText(share: StartedShare, cookie: string, query = "") {
      const controller = new AbortController();
      const response = await fetch(`${share.localUrl}api/stream${query}`, { headers: { cookie }, signal: controller.signal });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline && !text.includes("\n\n")) {
        const next = await Promise.race([reader.read(), new Promise<null>((resolve) => setTimeout(() => resolve(null), 200))]);
        if (next && !next.done) text += decoder.decode(next.value, { stream: true });
        if (next?.done) break;
      }
      controller.abort();
      return text;
    }

    it("has no detail level: the status shows none, and a start that asks for one is refused", async () => {
      const { instance } = sharedHost(await availablePort());
      try {
        await plugin(instance.bb);
        const share = await startAt(instance, "thr_no_level");
        expect(share).not.toHaveProperty("detailLevel");
        const status = await instance.harness.behavior.runCli(["status", "thr_no_level"], {} as never);
        expect(status.stdout).toContain('"Session thr_no_level" (view)');
        for (const detailLevel of ["messages", "tools", "changes"]) {
          await expect(instance.harness.behavior.callRpc("start", {
            threadId: "thr_asks_for_level", durationMinutes: 60, mode: "view", detailLevel,
          })).rejects.toThrow();
        }
        expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_asks_for_level" })).toEqual({ share: null });
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("never sends tool or diff data to a guest, on the first load or the live stream, even when the guest asks", async () => {
      const { instance, setRows, changed } = sharedHost(await availablePort());
      const toolData = (body: string) => {
        for (const text of ["tool-row", "curl", ".env", "diff", "TOP SECRET", "AWS_ACCESS_KEY_ID", "config.ts", "plain-env-value", "w1", "w2", "w3"]) {
          expect(body, text).not.toContain(text);
        }
      };
      try {
        await plugin(instance.bb);
        const share = await startAt(instance, "thr_messages_only");
        const { cookie } = await inviteCookie(instance, share, "viewer");
        for (const query of ["", "?detail=tools", "?detail=changes&level=changes"]) {
          const state = await guestState(share, cookie, query);
          expect(state.share).not.toHaveProperty("detailLevel");
          expect(state.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
          const body = JSON.stringify(state);
          toolData(body);
          // A quoted value and a key body with no header are masked in messages too.
          for (const secret of secrets()) expect(body).not.toContain(secret);
          expect(body).toContain("DB_PASSWORD");
          expect(body).toContain("[redacted]");
          // The card is a placeholder. Its content is never sent.
          expect(body).toContain("Not shared");
          expect(body).not.toContain("private card");
        }
        const stream = await streamText(share, cookie, "?detail=changes");
        expect(stream).toContain("u1");
        for (const secret of secrets()) expect(stream).not.toContain(secret);
        toolData(stream);
        expect(stream).not.toContain("private card");

        // A new tool call and a new message arrive live. Only the message is sent.
        setRows((rows) => [
          ...rows,
          { kind: "work", id: "w4", workKind: "command", status: "completed", createdAt: 6, sourceSeqStart: 6, sourceSeqEnd: 6, command: "cat .env", output: "TOP SECRET OUTPUT" },
          conversationRow("a2", "All set.", 7),
        ]);
        changed("thr_messages_only", ["history-rewritten"]);
        const live = await streamText(share, cookie, "?detail=tools");
        expect(live).toContain("a2");
        expect(live).not.toContain("w4");
        toolData(live);
        for (const secret of secrets()) expect(live).not.toContain(secret);
        const after = await guestState(share, cookie, "?detail=tools");
        expect(after.messages.map((message) => message.id)).toEqual(["u1", "a1", "a2"]);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("restores a share stored at tools or changes as messages only", async () => {
      const { instance } = sharedHost(await availablePort());
      try {
        await plugin(instance.bb);
        await startAt(instance, "thr_live_013");
        const database = instance.bb.storage.database() as unknown as Database.Database;
        const store = createShareStore(database as never);
        const seeded: Record<string, string> = {};
        for (const level of ["tools", "changes"]) {
          const id = `share_${randomBytes(18).toString("base64url")}`;
          store.save({
            id, threadId: `thr_stored_${level}`, title: `Session ${level}`, mode: "view", savedBefore012: false, tunnelMode: "custom",
            publicUrl: `https://share.example.test/s/${id}/`, passwordShare: false, previewUrl: null,
            startedAt: Date.now(), expiresAt: Date.now() + 3_600_000, reviewRef: "", guestChat: false,
          });
          // A row saved by 0.12.0 at a wider level.
          database.prepare("UPDATE persistent_shares SET detail_level = ? WHERE id = ?").run(level, id);
          seeded[level] = id;
        }

        await runRestoreOnce(instance);
        for (const [level, id] of Object.entries(seeded)) {
          const { share } = (await instance.harness.behavior.callRpc("share", { threadId: `thr_stored_${level}` })) as { share: StartedShare | null };
          expect(share, level).toMatchObject({ id });
          expect(share).not.toHaveProperty("detailLevel");
          const { cookie } = await inviteCookie(instance, share!, "viewer");
          const state = await guestState(share!, cookie, `?detail=${level}`);
          expect(state.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
          const body = JSON.stringify(state);
          for (const text of ["tool-row", "curl", "diff", "TOP SECRET", ".env"]) expect(body, text).not.toContain(text);
          for (const secret of secrets()) expect(body).not.toContain(secret);
        }
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("keeps the conversation, messages only, in a review share's state", async () => {
      const { instance } = sharedHost(await availablePort(), undefined, true);
      try {
        await plugin(instance.bb);
        const share = await startAt(instance, "thr_review_messages", "review");
        const { cookie } = await inviteCookie(instance, share, "reviewer");
        const state = await guestState(share, cookie);
        expect(state.share).toMatchObject({ mode: "review" });
        expect(state.share).not.toHaveProperty("detailLevel");
        expect(state.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("serves only the shared message's own images, through the guest session", async () => {
      const { instance, attachmentRead } = sharedHost(await availablePort());
      try {
        await plugin(instance.bb);
        const share = await startAt(instance, "thr_images");
        const { cookie } = await inviteCookie(instance, share, "viewer");
        const state = await guestState(share, cookie);
        // The remote URL is never offered. The attachment and the data URL are.
        expect(state.messages.find((message) => message.id === "u1")!.images).toBe(2);
        expect(JSON.stringify(state)).not.toContain("evil.example.test");

        const image = (query: string, headers: Record<string, string> = { cookie }) => fetch(`${share.localUrl}api/image${query}`, { headers });
        expect((await image("?m=u1&i=0", {})).status).toBe(401);
        expect((await image("?m=u1&i=0", { cookie, origin: "https://evil.example.test" })).status).toBe(403);
        expect((await image("?m=u1&i=0", { cookie, "sec-fetch-site": "cross-site" })).status).toBe(403);

        const first = await image("?m=u1&i=0", { cookie, "sec-fetch-site": "same-origin" });
        expect(first.status).toBe(200);
        expect(first.headers.get("content-type")).toBe("image/png");
        expect(first.headers.get("x-content-type-options")).toBe("nosniff");
        expect(first.headers.get("cache-control")).toContain("no-store");
        expect(first.headers.get("content-security-policy")).toContain("sandbox");
        expect(first.headers.get("cross-origin-resource-policy")).toBe("same-origin");
        expect(Buffer.from(await first.arrayBuffer())).toEqual(PNG);
        expect(attachmentRead).toHaveBeenCalledTimes(1);
        expect(attachmentRead.mock.calls[0]![0]).toMatchObject({ projectId: "project-1", path: "/attachments/shot.png" });

        expect((await image("?m=u1&i=1")).status).toBe(200);
        for (const query of ["?m=u1&i=2", "?m=u1&i=99", "?m=a1&i=0", "?m=w2&i=0", "?m=u1&i=-1", "?m=u1&i=0x", "?m=&i=0", "?path=/etc/passwd", `?m=${"u".repeat(201)}&i=0`]) {
          expect((await image(query)).status, query).toBe(404);
        }
        // No guest input ever reaches the attachment read as a path.
        expect(attachmentRead).toHaveBeenCalledTimes(1);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("refuses a non-image attachment", async () => {
      const read = vi.fn(async () => ({ bytes: Buffer.from("<svg onload=alert(1)>"), mimeType: "image/png", sizeBytes: 21 }));
      const { instance } = sharedHost(await availablePort(), read);
      try {
        await plugin(instance.bb);
        const share = await startAt(instance, "thr_not_image");
        const { cookie } = await inviteCookie(instance, share, "viewer");
        await guestState(share, cookie);
        expect((await fetch(`${share.localUrl}api/image?m=u1&i=0`, { headers: { cookie } })).status).toBe(404);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("stops serving images after guest removal and revoke", async () => {
      const { instance } = sharedHost(await availablePort());
      try {
        await plugin(instance.bb);
        const share = await startAt(instance, "thr_image_access");
        const removed = await inviteCookie(instance, share, "viewer");
        const kept = await inviteCookie(instance, share, "viewer");
        await guestState(share, kept.cookie);
        const image = (cookie: string) => fetch(`${share.localUrl}api/image?m=u1&i=1`, { headers: { cookie } });
        expect((await image(removed.cookie)).status).toBe(200);
        await instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: removed.guest.id });
        expect((await image(removed.cookie)).status).toBe(401);
        expect((await image(kept.cookie)).status).toBe(200);
        await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
        const after = await image(kept.cookie).catch(() => null);
        expect(after === null || after.status !== 200).toBe(true);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("stops serving images when the share expires", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { instance } = sharedHost(await availablePort());
      try {
        await plugin(instance.bb);
        const share = await startAt(instance, "thr_image_expiry");
        const { cookie } = await inviteCookie(instance, share, "viewer");
        await guestState(share, cookie);
        expect((await fetch(`${share.localUrl}api/image?m=u1&i=1`, { headers: { cookie } })).status).toBe(200);
        await vi.advanceTimersByTimeAsync(60 * 60_000 + 1_000);
        const after = await fetch(`${share.localUrl}api/image?m=u1&i=1`, { headers: { cookie } }).catch(() => null);
        expect(after === null || after.status !== 200).toBe(true);
      } finally {
        await instance.harness.lifecycle.dispose();
        vi.useRealTimers();
      }
    });

    it("masks a key whose header and body lines come in separate rows, in the state and the stream", async () => {
      const { instance, setRows } = sharedHost(await availablePort());
      const lines = [
        "MIIEowIBAAKCAQEA7bq98s7Xl2mQ4vZpRj3nT6kLw9yHc0dFgUi5oPa1sBe8tN2r",
        "Qx4Lm8Zp2Rt6Vb0Nc3Jh7Yk1Wd5Fs9Ga2Pe6Ui0Ol4Ky8Tj3Hn7Bm1Cv5Xz9Aq2",
      ];
      setRows((rows) => [
        ...rows,
        conversationRow("k0", "-----BEGIN RSA PRIVATE KEY-----", 6),
        conversationRow("k1", lines[0]!, 7),
        conversationRow("k2", lines[1]!, 8),
      ]);
      try {
        await plugin(instance.bb);
        const share = await startAt(instance, "thr_split_key");
        const { cookie } = await inviteCookie(instance, share, "viewer");
        const state = await guestState(share, cookie);
        expect(state.messages.map((message) => message.id)).toEqual(expect.arrayContaining(["k0", "k1", "k2"]));
        const stream = await streamText(share, cookie);
        expect(stream).toContain("k2");
        for (const body of [JSON.stringify(state), stream]) {
          expect(body).not.toContain("BEGIN RSA");
          for (const line of lines) {
            expect(body).not.toContain(line.slice(0, 12));
            expect(body).not.toContain(line.slice(-12));
          }
        }
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("refuses an image whose row went away while its attachment was read", async () => {
      let release!: () => void;
      const reading = vi.fn(async () => {
        await new Promise<void>((resolve) => { release = resolve; });
        return { bytes: PNG, mimeType: "image/png", sizeBytes: PNG.length };
      });
      const { instance, setRows, changed } = sharedHost(await availablePort(), reading);
      try {
        await plugin(instance.bb);
        const share = await startAt(instance, "thr_image_race");
        const { cookie } = await inviteCookie(instance, share, "viewer");
        await guestState(share, cookie);
        const pending = fetch(`${share.localUrl}api/image?m=u1&i=0`, { headers: { cookie } });
        await vi.waitFor(() => expect(reading).toHaveBeenCalledTimes(1));
        setRows((rows) => rows.filter((row) => (row as { id: string }).id !== "u1"));
        changed("thr_image_race", ["history-rewritten"]);
        release();
        expect((await pending).status).toBe(404);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("stops serving an image as soon as the follower drops its copy", async () => {
      const { instance, setRows, setHold, changed } = sharedHost(await availablePort());
      try {
        await plugin(instance.bb);
        const share = await startAt(instance, "thr_image_drop");
        const { cookie } = await inviteCookie(instance, share, "viewer");
        await guestState(share, cookie);
        const image = () => fetch(`${share.localUrl}api/image?m=u1&i=1`, { headers: { cookie } });
        expect((await image()).status).toBe(200);

        // The message is removed. The next read waits, so only the drop can stop the image.
        let release!: () => void;
        setHold(new Promise<void>((resolve) => { release = resolve; }));
        setRows((rows) => rows.filter((row) => (row as { id: string }).id !== "u1"));
        changed("thr_image_drop", ["history-rewritten"]);
        expect((await image()).status).toBe(404);

        release();
        setHold(null);
        const state = await guestState(share, cookie);
        expect(state.messages.map((message) => message.id)).not.toContain("u1");
        expect((await image()).status).toBe(404);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("refuses the removed --detail flag in the CLI with a clear error", async () => {
      const { instance } = sharedHost(await availablePort());
      try {
        await plugin(instance.bb);
        for (const args of [["--detail", "messages"], ["--detail", "changes"], ["--detail"], ["--detail=tools"]]) {
          const bad = await instance.harness.behavior.runCli(["start", "thr_cli_detail", ...args], {} as never);
          expect(bad.exitCode, args.join(" ")).toBe(2);
          expect(bad.stderr).toBe("--detail was removed in 0.13.0. Guests see messages only.\n");
        }
        expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_cli_detail" })).toEqual({ share: null });
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("refuses --detail before it looks for a thread", async () => {
      const { instance } = sharedHost(await availablePort());
      try {
        await plugin(instance.bb);
        for (const args of [["--detail=tools"], ["--detail", "tools"]]) {
          // No thread id and no thread context.
          const bad = await instance.harness.behavior.runCli(["start", ...args], {} as never);
          expect(bad.exitCode, args.join(" ")).toBe(2);
          expect(bad.stderr).toBe("--detail was removed in 0.13.0. Guests see messages only.\n");
        }
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("sends only plain user and agent messages: no tool results or notices, on the first load, the live stream or the image index", async () => {
      const attachmentRead = vi.fn(async (_input: { projectId: string; path: string }) => ({ bytes: PNG, mimeType: "image/png", sizeBytes: PNG.length }));
      const { instance, setRows, changed } = sharedHost(await availablePort(), attachmentRead);
      // BB puts these in user rows too. None is a plain user message.
      const notice = (id: string, initiator: string, systemMessageKind: string, seq: number) => ({
        ...conversationRow(id, `NOTICE_${id} ${githubToken()}`, seq),
        initiator, systemMessageKind,
        attachments: { localImagePaths: [`/attachments/${id}.png`], imageUrls: [`data:image/png;base64,${PNG.toString("base64")}`] },
      });
      const notices = [
        notice("tr1", "system", "tool-result-delivered", 6),
        notice("tr2", "agent", "tool-result-delivered", 7),
        notice("cc1", "system", "child-completed", 8),
        notice("st1", "system", "unlabeled", 9),
        notice("ag1", "agent", "unlabeled", 10),
      ];
      const absent = (body: string) => {
        for (const item of notices) expect(body, item.id).not.toContain(`NOTICE_${item.id}`);
        expect(body).not.toContain(githubToken());
      };
      try {
        await plugin(instance.bb);
        setRows((rows) => [...rows, ...notices]);
        const share = await startAt(instance, "thr_allow_list");
        const { cookie } = await inviteCookie(instance, share, "viewer");
        const state = await guestState(share, cookie);
        expect(state.messages.map((message) => message.id)).toEqual(["u1", "a1"]);
        absent(JSON.stringify(state));
        absent(await streamText(share, cookie));
        for (const item of notices) {
          expect((await fetch(`${share.localUrl}api/image?m=${item.id}&i=0`, { headers: { cookie } })).status, item.id).toBe(404);
        }

        // A new tool result arrives live. It is not sent either.
        const live = notice("tr3", "system", "tool-result-delivered", 11);
        notices.push(live);
        setRows((rows) => [...rows, live, conversationRow("u2", "Thanks.", 12)]);
        changed("thr_allow_list", ["history-rewritten"]);
        const stream = await streamText(share, cookie);
        expect(stream).toContain("u2");
        absent(stream);
        expect((await guestState(share, cookie)).messages.map((message) => message.id)).toEqual(["u1", "a1", "u2"]);
        expect((await fetch(`${share.localUrl}api/image?m=tr3&i=0`, { headers: { cookie } })).status).toBe(404);
        for (const call of attachmentRead.mock.calls) expect(call[0].path).toBe("/attachments/shot.png");
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("shows complete words only for the newest agent reply while the thread runs, whatever rows follow it", async () => {
      const { instance, setRows, setStatus, changed } = sharedHost(await availablePort());
      const token = githubToken();
      const reply = (text: string) => ({ kind: "conversation", id: "a2", role: "assistant", text, createdAt: 6, sourceSeqStart: 6, sourceSeqEnd: 6 });
      // Rows a guest never sees. They follow the reply while it streams.
      const after = [
        { ...conversationRow("tr1", "tool result", 7), initiator: "system", systemMessageKind: "tool-result-delivered" },
        { kind: "work", id: "w9", workKind: "command", status: "in-progress", createdAt: 8, sourceSeqStart: 8, sourceSeqEnd: 8, command: "ls", output: "" },
      ];
      const shownText = async (share: StartedShare, cookie: string, id: string) =>
        (await guestState(share, cookie)).messages.find((message) => message.id === id)?.text;
      try {
        await plugin(instance.bb);
        // The reply stops inside a token. Its first part alone is too short to match.
        setRows((rows) => [...rows, reply(`Your token is ${token.slice(0, 10)}`), ...after]);
        setStatus("active");
        const share = await startAt(instance, "thr_partial");
        const { cookie } = await inviteCookie(instance, share, "viewer");
        for (const body of [JSON.stringify(await guestState(share, cookie)), await streamText(share, cookie)]) {
          expect(body).toContain("Your token is");
          expect(body).not.toContain(token.slice(0, 10));
        }

        // The owner steers while the reply streams. The one-word steer shows
        // in full, and the earlier reply is still trimmed.
        setRows((rows) => [...rows, conversationRow("u2", "Continue", 9)]);
        changed("thr_partial", ["history-rewritten"]);
        const steered = await streamText(share, cookie);
        expect(steered).toContain("u2");
        const state = await guestState(share, cookie);
        expect(state.messages.find((message) => message.id === "u2")?.text).toBe("Continue");
        for (const body of [JSON.stringify(state), steered]) {
          expect(body).toContain("Your token is");
          expect(body).not.toContain(token.slice(0, 10));
        }

        // The thread is idle. The whole reply is sent, with the secret removed.
        setRows((rows) => rows.filter((row) => (row as { id: string }).id !== "u2")
          .map((row) => (row as { id: string }).id === "a2" ? reply(`Your token is ${token} ok`) : row));
        setStatus("idle");
        changed("thr_partial", ["history-rewritten"]);
        await streamText(share, cookie);
        const done = await shownText(share, cookie, "a2");
        expect(done).toContain("ok");
        expect(done).toContain("[redacted]");
        expect(done).not.toContain(token.slice(0, 10));
        // Idle, a reply ending in a word with no space shows in full.
        setRows((rows) => rows.map((row) => (row as { id: string }).id === "a2" ? reply("All done") : row));
        changed("thr_partial", ["history-rewritten"]);
        await streamText(share, cookie);
        expect(await shownText(share, cookie, "a2")).toBe("All done");
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });
  });

  describe("reviewer chat", () => {
    type ThreadOverrides = Parameters<typeof makeThreadResponse>[0];
    type SeenRow = { id: string; rendererId: string; title?: string; payload?: unknown; presentation?: unknown };

    // A review host whose owner chat answers reviewer rows the way BB does.
    async function chatHost(thread: ThreadOverrides = {}, options: { failRow?: "list" | "respond" } = {}) {
      const seen: SeenRow[] = [];
      const responded: Array<{ interactionId: string; value: unknown }> = [];
      let current: FakePluginHost | null = null;
      const instance = shareHost(await availablePort(), {
        threads: {
          get: async ({ threadId }) => makeThreadResponse({ id: threadId, environmentId: "env_review", ...thread }),
          timeline: async () => ({ rows: [] }) as never,
          interactions: {
            list: (async () => {
              if (options.failRow === "list") throw new Error("list failed");
              return (current?.harness.inspection.pendingInteractions ?? []).map((item) => {
              seen.push(item as SeenRow);
              return { id: item.id, origin: { kind: "plugin", pluginId: "session-share", rendererId: item.rendererId }, payload: { kind: "plugin", data: item.payload } };
              });
            }) as never,
            respond: (async ({ interactionId, value }: { interactionId: string; value: unknown }) => {
              if (options.failRow === "respond") throw new Error("respond failed");
              responded.push({ interactionId, value });
              current?.harness.behavior.submitInteraction(interactionId, value as never);
              return {} as never;
            }) as never,
          },
        },
        environments: { get: async () => ({ hostId: "host_review" }) as never },
        plugins: {
          list: (async () => ({ plugins: [{ id: "pinpoint", enabled: true, version: PINPOINT_REVIEW_MIN_VERSION }] })) as never,
          callRpc: (async ({ method, input }: { method: string; input: PinpointInput }) => {
            if (method === "issueGuestPass") return { reviewRef: input.reviewRef, pass: "pass_chat", expiresAt: Date.now() + 3_600_000 };
            if (method === "liveTarget") return { url: "http://preview.example.test/" };
            if (method === "listGuest") return { rows: [] };
            return { ok: true };
          }) as never,
        },
      });
      current = instance;
      return { instance, seen, responded, use: (next: FakePluginHost) => { current = next; } };
    }

    function send(share: StartedShare, cookie: string, csrfToken: string, text: string, clientId = randomBytes(8).toString("hex")) {
      return fetch(`${share.localUrl}api/message`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json", "x-share-csrf": csrfToken, origin: new URL(share.localUrl).origin },
        body: JSON.stringify({ text, clientId }),
      });
    }

    type ShownMessage = { id: string; role: string; text: string; name?: string; tone?: number };
    async function shown(share: StartedShare, cookie: string): Promise<ShownMessage[]> {
      const response = await fetch(`${share.localUrl}api/state`, { headers: { cookie } });
      expect(response.status).toBe(200);
      return ((await response.json()) as { messages: ShownMessage[] }).messages.filter((message) => message.role === "guest");
    }

    function storedTexts(instance: FakePluginHost): string[] {
      const database = instance.bb.storage.database() as unknown as Database.Database;
      return (database.prepare("SELECT text FROM guest_chat_messages").all() as Array<{ text: string }>).map((row) => row.text);
    }

    it("cuts a row title to BB's 80-unit label limit without splitting an emoji", () => {
      const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
      const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
      for (const emoji of ["👍🏽", "👨‍👩‍👧‍👦", "🇳🇴", "😀"]) {
        for (const pad of ["", "a", "ab", "abc"]) {
          const title = chatRowTitle("Grace", pad + emoji.repeat(40));
          expect(title.length).toBeLessThanOrEqual(80);
          expect(title.endsWith("\u2026")).toBe(true);
          expect(title).not.toMatch(loneSurrogate);
          const parts = Array.from(segmenter.segment(title.slice(`Grace: ${pad}`.length, -1)), (part) => part.segment);
          expect(parts.length).toBeGreaterThan(0);
          expect(parts.every((part) => part === emoji)).toBe(true);
        }
      }
      const short = chatRowTitle("Grace", "👍🏽 looks good");
      expect(short).toBe("Grace: 👍🏽 looks good");
    });

    it("shows a reviewer message in the owner chat as an answered row that holds only its id", async () => {
      const { instance, seen, responded } = await chatHost();
      try {
        await plugin(instance.bb);
        const { share, cookie, csrfToken } = await startReview(instance);
        const text = "The header is too tall on mobile and the menu button covers the logo when narrow.";
        const response = await send(share, cookie, csrfToken, text);
        expect(response.status).toBe(200);
        const { message } = (await response.json()) as { message: ShownMessage };
        expect(message).toMatchObject({ role: "guest", name: "Guest", tone: 0, text });

        await vi.waitFor(() => expect(responded).toHaveLength(1));
        const title = chatRowTitle("Guest", text);
        expect([...title]).toHaveLength(60);
        expect(title.endsWith("\u2026")).toBe(true);
        const row = seen.find((item) => item.rendererId === "guest-message")!;
        expect(row.title).toBe(title);
        expect(row.payload).toEqual({ messageId: message.id });
        expect(row.presentation).toMatchObject({
          label: { pending: title, completed: title },
          icon: { glyph: "MessageSquare" },
          tint: GUEST_TONE_TINTS[0],
        });
        expect(responded[0]).toEqual({ interactionId: row.id, value: { ok: true } });
        await vi.waitFor(() => expect(instance.harness.inspection.pendingInteractions).toEqual([]));

        expect(await instance.harness.behavior.callRpc("chatMessage", { messageId: message.id }))
          .toEqual({ message: { name: "Guest", text, tone: 0 } });
        expect(await shown(share, cookie)).toEqual([expect.objectContaining({ id: message.id, name: "Guest", text })]);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("removes a secret from a message before it is stored or shown", async () => {
      const { instance, seen, responded } = await chatHost();
      const secret = `ghp_${"A1b2C3d4".repeat(5)}`;
      try {
        await plugin(instance.bb);
        const { share, cookie, csrfToken } = await startReview(instance);
        const response = await send(share, cookie, csrfToken, `Use ${secret} for the deploy`);
        expect(response.status).toBe(200);
        const { message } = (await response.json()) as { message: ShownMessage };
        await vi.waitFor(() => expect(responded).toHaveLength(1));
        const everything = JSON.stringify([
          message,
          await shown(share, cookie),
          storedTexts(instance),
          seen,
          await instance.harness.behavior.callRpc("chatMessage", { messageId: message.id }),
        ]);
        expect(everything).not.toContain(secret);
        expect(everything).not.toContain("ghp_");
        expect(message.text.startsWith("Use ")).toBe(true);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    for (const parentNotifications of ["auto", "stuck"] as const) {
      it(`adds no owner row on a child thread whose parent notifications are ${parentNotifications}`, async () => {
        const { instance, seen } = await chatHost({ parentThreadId: "thr_parent", parentNotifications });
        try {
          await plugin(instance.bb);
          const { share, cookie, csrfToken } = await startReview(instance);
          const before = instance.harness.inspection.sdk.callsTo("threads.get").length;
          expect((await send(share, cookie, csrfToken, "Looks good")).status).toBe(200);
          // The row step reads the thread once, then stops.
          await vi.waitFor(() => expect(instance.harness.inspection.sdk.callsTo("threads.get").length).toBeGreaterThan(before));
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(instance.harness.inspection.sdk.callsTo("threads.interactions.list")).toHaveLength(0);
          expect(instance.harness.inspection.pendingInteractions).toEqual([]);
          expect(seen).toEqual([]);
          // Guests still see the message.
          expect(await shown(share, cookie)).toEqual([expect.objectContaining({ text: "Looks good" })]);
        } finally {
          await instance.harness.lifecycle.dispose();
        }
      });
    }

    it("adds the owner row on a child thread whose parent notifications are off", async () => {
      const { instance, responded } = await chatHost({ parentThreadId: "thr_parent", parentNotifications: "off" });
      try {
        await plugin(instance.bb);
        const { share, cookie, csrfToken } = await startReview(instance);
        expect((await send(share, cookie, csrfToken, "Looks good")).status).toBe(200);
        await vi.waitFor(() => expect(responded).toHaveLength(1));
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("keeps messages across a plugin restart and deletes them when the share ends", async () => {
      const host = await chatHost();
      let instance = host.instance;
      try {
        await plugin(instance.bb);
        const { share, cookie, csrfToken } = await startReview(instance);
        expect((await send(share, cookie, csrfToken, "First note")).status).toBe(200);
        await vi.waitFor(() => expect(host.responded).toHaveLength(1));

        instance = await instance.harness.lifecycle.reload(plugin);
        host.use(instance);
        const service = instance.harness.behavior.runService("restore-shares");
        await vi.waitFor(async () => {
          const { shares } = (await instance.harness.behavior.callRpc("list", null)) as { shares: Array<{ ready: boolean }> };
          expect(shares).toEqual([expect.objectContaining({ ready: true })]);
        });
        service.controller.abort();
        await service.done;
        const { share: restored } = (await instance.harness.behavior.callRpc("status", { threadId: "thr_review" })) as { share: StartedShare };
        const live = { ...share, localUrl: restored.localUrl };
        expect((await shown(live, cookie)).map((message) => message.text)).toEqual(["First note"]);
        expect((await send(live, cookie, csrfToken, "Second note")).status).toBe(200);
        expect((await shown(live, cookie)).map((message) => message.text)).toEqual(["First note", "Second note"]);

        await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
        expect(storedTexts(instance)).toEqual([]);
        const late = await send(live, cookie, csrfToken, "Too late").then((response) => response.status, () => 0);
        expect(late).not.toBe(200);
        expect(storedTexts(instance)).toEqual([]);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("refuses a send at once after the owner removes the guest", async () => {
      const { instance } = await chatHost();
      try {
        await plugin(instance.bb);
        const { share, guest, cookie, csrfToken } = await startReview(instance);
        expect((await send(share, cookie, csrfToken, "Before")).status).toBe(200);
        await instance.harness.behavior.callRpc("removeGuest", { shareId: share.id, guestId: guest.id });
        expect((await send(share, cookie, csrfToken, "After")).status).toBe(401);
        expect(storedTexts(instance)).toEqual(["Before"]);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("refuses a send that is still arriving when the plugin is disabled", async () => {
      const { instance } = await chatHost();
      let disposed = false;
      try {
        await plugin(instance.bb);
        const { share, cookie, csrfToken } = await startReview(instance);
        expect((await send(share, cookie, csrfToken, "Before")).status).toBe(200);
        expect(storedTexts(instance)).toEqual(["Before"]);
        // Headers now, body after the dispose.
        const target = new URL(`${share.localUrl}api/message`);
        const { promise: answered, resolve: answer } = Promise.withResolvers<number>();
        const pending = request(target, {
          method: "POST",
          headers: { cookie, "content-type": "application/json", "x-share-csrf": csrfToken, origin: target.origin },
        }, (response) => { answer(response.statusCode ?? 0); response.resume(); });
        pending.on("error", () => answer(0));
        pending.flushHeaders();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await instance.harness.lifecycle.dispose();
        disposed = true;
        pending.end(JSON.stringify({ text: "After", clientId: "after_dispose" }));
        expect(await answered).not.toBe(200);
      } finally {
        if (!disposed) await instance.harness.lifecycle.dispose();
      }
    });

    it("gives the message text only to the owner's app, and only while the share is live", async () => {
      const { instance, responded } = await chatHost();
      try {
        await plugin(instance.bb);
        const { share, cookie, csrfToken } = await startReview(instance);
        const response = await send(share, cookie, csrfToken, "Private note");
        const { message } = (await response.json()) as { message: ShownMessage };
        await vi.waitFor(() => expect(responded).toHaveLength(1));
        // Another plugin saw the id in interaction events. The id alone reads nothing.
        expect(await instance.harness.behavior.callRpc("chatMessage", { messageId: message.id }, {
          experimental_caller: { kind: "plugin", pluginId: "spy" },
        })).toEqual({ message: null });
        expect(await instance.harness.behavior.callRpc("chatMessage", { messageId: message.id }))
          .toEqual({ message: { name: "Guest", text: "Private note", tone: 0 } });

        await instance.harness.behavior.callRpc("revoke", { shareId: share.id });
        // A row that outlives the revoke, as while a delete retry waits, is not read either.
        const database = instance.bb.storage.database() as unknown as Database.Database;
        database.prepare(`INSERT INTO guest_chat_messages (id, share_id, guest_id, client_id, name, tone, text, created_at)
          VALUES (?, ?, 'guest-x', 'late', 'Guest', 0, 'Private note', 1)`).run(message.id, share.id);
        expect(await instance.harness.behavior.callRpc("chatMessage", { messageId: message.id })).toEqual({ message: null });
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("gives no composer to reviewers of a share stored before reviewer chat", async () => {
      const host = await chatHost();
      let instance = host.instance;
      try {
        await plugin(instance.bb);
        const { share, cookie, csrfToken } = await startReview(instance);
        // The row as 0.13.x left it: no chat flag.
        (instance.bb.storage.database() as unknown as Database.Database)
          .prepare("UPDATE persistent_shares SET guest_chat = 0").run();

        instance = await instance.harness.lifecycle.reload(plugin);
        host.use(instance);
        const service = instance.harness.behavior.runService("restore-shares");
        await vi.waitFor(async () => {
          const { shares } = (await instance.harness.behavior.callRpc("list", null)) as { shares: Array<{ ready: boolean }> };
          expect(shares).toEqual([expect.objectContaining({ ready: true })]);
        });
        service.controller.abort();
        await service.done;
        const { share: restored } = (await instance.harness.behavior.callRpc("status", { threadId: "thr_review" })) as { share: StartedShare };
        const live = { ...share, localUrl: restored.localUrl };
        const state = (await (await fetch(`${live.localUrl}api/state`, { headers: { cookie } })).json()) as { guest: { canMessage: boolean } };
        expect(state.guest.canMessage).toBe(false);
        expect((await send(live, cookie, csrfToken, "Hello")).status).toBe(403);
        expect(storedTexts(instance)).toEqual([]);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    it("keeps every message and refuses new sends once the chat is full", async () => {
      const { instance } = await chatHost();
      try {
        await plugin(instance.bb);
        const { share, cookie, csrfToken } = await startReview(instance);
        expect((await send(share, cookie, csrfToken, "First")).status).toBe(200);
        const database = instance.bb.storage.database() as unknown as Database.Database;
        const insert = database.prepare(`INSERT INTO guest_chat_messages (id, share_id, guest_id, client_id, name, tone, text, created_at)
          VALUES (?, ?, 'guest-other', ?, 'Other', 1, 'Filler', ?)`);
        database.transaction(() => {
          for (let index = 1; index < MAX_CHAT_MESSAGES_PER_SHARE; index += 1) insert.run(`gm_fill_${index}`, share.id, `fill_${index}`, 10 + index);
        })();
        const full = await send(share, cookie, csrfToken, "One too many");
        expect(full.status).toBe(409);
        expect(await full.json()).toEqual({ error: "This chat is full." });
        const texts = storedTexts(instance);
        expect(texts).toHaveLength(MAX_CHAT_MESSAGES_PER_SHARE);
        expect(texts).toContain("First");
        expect(texts).not.toContain("One too many");
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });

    for (const failRow of ["list", "respond"] as const) {
      it(`leaves no owner row waiting when ${failRow} fails`, async () => {
        const { instance } = await chatHost({}, { failRow });
        try {
          await plugin(instance.bb);
          const { share, cookie, csrfToken } = await startReview(instance);
          expect((await send(share, cookie, csrfToken, "Hello")).status).toBe(200);
          await vi.waitFor(() => expect(instance.harness.inspection.sdk.callsTo(`threads.interactions.${failRow}`).length).toBeGreaterThan(0));
          await vi.waitFor(() => expect(instance.harness.inspection.pendingInteractions).toEqual([]));
        } finally {
          await instance.harness.lifecycle.dispose();
        }
      });
    }

    it("gives viewers no way to send", async () => {
      const { instance } = await chatHost();
      try {
        await plugin(instance.bb);
        const { share, cookie, csrfToken } = await startReview(instance, "thr_review", "viewer");
        const state = (await (await fetch(`${share.localUrl}api/state`, { headers: { cookie } })).json()) as { guest: { canMessage: boolean } };
        expect(state.guest.canMessage).toBe(false);
        expect((await send(share, cookie, csrfToken, "Hello")).status).toBe(403);
        expect(storedTexts(instance)).toEqual([]);
      } finally {
        await instance.harness.lifecycle.dispose();
      }
    });
  });
});
