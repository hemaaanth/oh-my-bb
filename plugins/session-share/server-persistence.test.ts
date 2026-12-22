import { createServer, request as httpRequest } from "node:http";
import {
  createFakePluginHost,
  makeThreadResponse,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";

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

import plugin from "./server.js";

async function availablePort(): Promise<number> {
  const server = createServer();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once("listening", resolve);
  server.once("error", reject);
  server.listen(0, "127.0.0.1");
  await promise;
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not reserve a test port");
  }
  const port = address.port;
  await new Promise<void>((closed) => server.close(() => closed()));
  return port;
}

describe("persistent session shares", () => {
  it("restores the same custom URL, path, and access code after reload", async () => {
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
        },
      },
    });

    try {
      await plugin(instance.bb);
      const { share } = (await instance.harness.behavior.callRpc("start", {
        threadId: "thr_durable",
        durationMinutes: 0,
        mode: "view",
        tunnelMode: "custom",
      })) as {
        share: {
          id: string;
          publicUrl: string;
          localUrl: string;
          accessCode: string;
          expiresAt: number | null;
        };
      };
      expect(share.expiresAt).toBeNull();

      instance = await instance.harness.lifecycle.reload(plugin);
      expect(
        await instance.harness.behavior.callRpc("list", null),
      ).toEqual({
        shares: [
          expect.objectContaining({
            id: share.id,
            publicUrl: share.publicUrl,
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
        shares: Array<{ publicUrl: string; accessCode?: string }>;
      };
      expect(restored.shares[0]).toMatchObject({ publicUrl: share.publicUrl });
      // Only the salted hash is stored, so a restored share cannot show its code.
      expect(restored.shares[0]?.accessCode).toBeUndefined();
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
      const unlock = await fetch(
        `${restoredStatus.share.localUrl}api/unlock`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: new URL(restoredStatus.share.localUrl).origin,
          },
          body: JSON.stringify({ accessCode: share.accessCode }),
        },
      );
      expect(unlock.status).toBe(200);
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
      expect(result).toMatchObject({ share: null, cloudflaredAvailable: true, pinpointTargetUrl: null });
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
      await instance.harness.behavior.callRpc("start", { threadId: "thr_long", durationMinutes: 525_600, mode: "view", tunnelMode: "quick" });
      await vi.advanceTimersByTimeAsync(2_147_483_647 + 1);
      expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_long" })).toMatchObject({ share: { threadId: "thr_long" } });
      await vi.advanceTimersByTimeAsync(525_600 * 60_000 - 2_147_483_647);
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
      vi.useRealTimers();
    }
  });

  function quickHost(port: number, sdk: NonNullable<Parameters<typeof createFakePluginHost>[0]>["sdk"] = {}) {
    return createFakePluginHost({
      pluginId: "session-share",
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

  type StartedShare = { id: string; localUrl: string; accessCode?: string; lockedUntil: number | null };

  async function start(instance: FakePluginHost, threadId: string, tunnelMode: "quick" | "custom" = "quick") {
    return ((await instance.harness.behavior.callRpc("start", {
      threadId, durationMinutes: 60, mode: "view", tunnelMode,
    })) as { share: StartedShare }).share;
  }

  function unlock(share: StartedShare, accessCode: string) {
    return fetch(`${share.localUrl}api/unlock`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: new URL(share.localUrl).origin },
      body: JSON.stringify({ accessCode }),
    });
  }

  it("shows the access code once, never lists it, and rotates it", async () => {
    const instance = quickHost(await availablePort());
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_code");
      const firstCode = share.accessCode!;
      expect(firstCode).toMatch(/^[a-z]+-[a-z]+-\d{4}$/);
      const views = [
        await instance.harness.behavior.callRpc("list", null),
        await instance.harness.behavior.callRpc("status", { threadId: "thr_code" }),
        await instance.harness.behavior.callRpc("share", { threadId: "thr_code" }),
        await instance.harness.behavior.runCli(["list"], {} as never),
        await instance.harness.behavior.runCli(["status", "thr_code"], {} as never),
      ];
      for (const view of views) expect(JSON.stringify(view)).not.toContain(firstCode);
      expect(JSON.stringify(views[4])).toContain("Code: hidden");

      const rotatedByRpc = (await instance.harness.behavior.callRpc("rotate", { shareId: share.id })) as { share: StartedShare };
      const secondCode = rotatedByRpc.share.accessCode!;
      expect(secondCode).not.toBe(firstCode);
      expect((await unlock(share, firstCode)).status).toBe(401);
      const guest = await unlock(share, secondCode);
      expect(guest.status).toBe(200);
      const cookie = guest.headers.get("set-cookie")!.split(";", 1)[0]!;

      const cli = await instance.harness.behavior.runCli(["rotate", "thr_code"], {} as never);
      expect(cli.exitCode).toBe(0);
      const thirdCode = /Code: (\S+)/.exec(cli.stdout ?? "")?.[1];
      expect(cli.stdout).toContain("shown once");
      expect(thirdCode).toBeTruthy();
      expect(thirdCode).not.toBe(secondCode);
      // Rotating signs out guests who used the old code.
      expect((await fetch(`${share.localUrl}api/state`, { headers: { cookie } })).status).toBe(401);
      expect((await unlock(share, thirdCode!)).status).toBe(200);
      expect(JSON.stringify(await instance.harness.behavior.callRpc("list", null))).not.toContain(thirdCode!);
      await expect(instance.harness.behavior.callRpc("rotate", { shareId: "share_missing" })).rejects.toThrow(/not live/);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("finishes a revoke within one second while 20 guests poll", async () => {
    let hang = false;
    const instance = quickHost(await availablePort(), {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, environmentId: null }),
        timeline: () => hang ? new Promise<never>(() => undefined) : Promise.resolve({ rows: [] } as never),
      },
    });
    const polls = new AbortController();
    try {
      await plugin(instance.bb);
      const polled = await start(instance, "thr_polled");
      // A second live share keeps the guest server up, so revoke cannot win by closing it.
      await start(instance, "thr_other");
      const guest = await unlock(polled, polled.accessCode!);
      const cookie = guest.headers.get("set-cookie")!.split(";", 1)[0]!;
      hang = true;
      const requests = Array.from({ length: 20 }, () =>
        fetch(`${polled.localUrl}api/state`, { headers: { cookie }, signal: polls.signal }).catch(() => undefined));
      await new Promise((resolve) => setTimeout(resolve, 100));

      const startedAt = performance.now();
      await instance.harness.behavior.callRpc("revoke", { shareId: polled.id });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect(await instance.harness.behavior.callRpc("share", { threadId: "thr_polled" })).toEqual({ share: null });
      polls.abort();
      await Promise.all(requests);
    } finally {
      polls.abort();
      await instance.harness.lifecycle.dispose();
    }
  });

  it("records a lockout and tells the owner by realtime", async () => {
    const instance = quickHost(await availablePort());
    try {
      await plugin(instance.bb);
      const share = await start(instance, "thr_locked");
      const port = Number(new URL(share.localUrl).port);
      const attempts = Array.from({ length: 30 }, (_, index) => new Promise<number>((resolve, reject) => {
        const outgoing = httpRequest({
          host: "127.0.0.1", port, method: "POST", path: `/s/${share.id}/api/unlock`,
          headers: {
            host: "share.example.test",
            origin: "https://share.example.test",
            "cf-connecting-ip": `198.51.100.${index}`,
            "content-type": "application/json",
          },
        }, (incoming) => { incoming.resume(); incoming.on("end", () => resolve(incoming.statusCode ?? 0)); });
        outgoing.on("error", reject);
        outgoing.end(JSON.stringify({ accessCode: "incorrect" }));
      }));
      expect((await Promise.all(attempts)).every((status) => status === 401)).toBe(true);
      const listed = (await instance.harness.behavior.callRpc("list", null)) as { shares: StartedShare[] };
      expect(listed.shares[0]?.lockedUntil).toBeGreaterThan(Date.now());
      expect(instance.harness.inspection.realtimeSignals).toContainEqual(expect.objectContaining({
        channel: "session-share",
        payload: expect.objectContaining({ shareId: share.id, state: "locked" }),
      }));
      const cli = await instance.harness.behavior.runCli(["status", "thr_locked"], {} as never);
      expect(cli.stdout).toMatch(/[Ll]ocked/);
      await instance.harness.behavior.callRpc("rotate", { shareId: share.id });
      const after = (await instance.harness.behavior.callRpc("list", null)) as { shares: StartedShare[] };
      expect(after.shares[0]?.lockedUntil).toBeNull();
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
      const share = await start(instance, "thr_tunnel", "custom");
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
});
