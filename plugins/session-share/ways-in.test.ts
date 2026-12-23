import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse, type FakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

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

import plugin, { PUBLIC_CONFIRM_RENDERER } from "./server.js";
import { tailscaleAvailability, startTailscaleWayIn } from "./tailscale.js";

/**
 * A fake `tailscale` on PATH. `status --json` prints $FAKE_TAILSCALE_DIR/status.json.
 * Every call is logged, so a test can prove `up` and `login` never run.
 */
let fakeDir: string;
let savedPath: string | undefined;
const nodeStatus = (extra: object = {}) => ({
  BackendState: "Running",
  Self: { DNSName: "node.example.ts.net.", CapMap: { "https://tailscale.com/cap/funnel": null }, ...extra },
});
const setStatus = (status: object | string) =>
  writeFileSync(join(fakeDir, "status.json"), typeof status === "string" ? status : JSON.stringify(status));
const calls = () => readFileSync(join(fakeDir, "calls.log"), "utf8").trim().split("\n").filter(Boolean);

beforeAll(() => {
  fakeDir = mkdtempSync(join(tmpdir(), "fake-tailscale-"));
  writeFileSync(
    join(fakeDir, "tailscale"),
    [
      "#!/bin/sh",
      `echo "$*" >> "${fakeDir}/calls.log"`,
      `if [ "$1" = status ]; then cat "${fakeDir}/status.json"; exit 0; fi`,
      `if [ "$1" = serve ] || [ "$1" = funnel ]; then exit 0; fi`,
      "echo unexpected >&2; exit 3",
    ].join("\n"),
  );
  chmodSync(join(fakeDir, "tailscale"), 0o755);
  savedPath = process.env.PATH;
  process.env.PATH = `${fakeDir}:${process.env.PATH ?? ""}`;
});

afterAll(() => {
  process.env.PATH = savedPath;
  rmSync(fakeDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
  tunnel.start.mockClear();
  tunnel.stop.mockClear();
  writeFileSync(join(fakeDir, "calls.log"), "");
  setStatus(nodeStatus());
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
type WayIn = "quick" | "custom" | "funnel" | "serve";

function startRpc(instance: FakePluginHost, threadId: string, tunnelMode: WayIn) {
  return instance.harness.behavior.callRpc("start", { threadId, durationMinutes: 60, mode: "view", tunnelMode }) as Promise<{ share: Share }>;
}

/** Wait until the public confirm form is open, and return it. */
async function confirmForm(instance: FakePluginHost) {
  await vi.waitFor(() => {
    expect(instance.harness.inspection.pendingInteractions.some((item) => item.rendererId === PUBLIC_CONFIRM_RENDERER)).toBe(true);
  });
  return instance.harness.inspection.pendingInteractions.find((item) => item.rendererId === PUBLIC_CONFIRM_RENDERER)!;
}

function socketGet(socketPath: string, path: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const outgoing = httpRequest({ socketPath, path, headers }, (incoming) => {
      incoming.resume();
      incoming.on("end", () => resolve(incoming.statusCode ?? 0));
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

describe("public confirm", () => {
  it("asks the owner in the thread, with a five-minute expiry, before a public way in opens", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const started = startRpc(instance, "thr_confirm", "quick");
      const form = await confirmForm(instance);
      expect(form).toMatchObject({ threadId: "thr_confirm", timeoutMs: 5 * 60_000, payload: { tunnelMode: "quick" } });
      // Nothing opens while the owner has not answered.
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
      instance.harness.behavior.submitInteraction(form.id, { approve: true });
      expect((await started).share.publicUrl).toMatch(/^https:\/\/first\.example\.test\/s\//);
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
      for (const tunnelMode of ["quick", "funnel"] as const) {
        const started = startRpc(instance, `thr_${tunnelMode}`, tunnelMode);
        instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, answer as never);
        await expect(started).rejects.toThrow(/did not approve/);
      }
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(calls().filter((line) => !line.startsWith("status"))).toEqual([]);
      expect(await instance.harness.behavior.callRpc("list", null)).toEqual({ shares: [] });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("opens nothing when the owner cancels or the form expires", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const cancelled = startRpc(instance, "thr_cancel", "custom");
      instance.harness.behavior.cancelInteraction((await confirmForm(instance)).id);
      await expect(cancelled).rejects.toThrow(/did not approve/);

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
});

describe("Tailscale Serve and Funnel", () => {
  it("starts Serve with no confirm, admits listed logins only, and removes the handler on stop", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const { share } = await startRpc(instance, "thr_serve", "serve");
      expect(instance.harness.inspection.pendingInteractions).toEqual([]);
      expect(share.publicUrl).toBe(`https://node.example.ts.net/s/${share.id}/`);
      const serveCall = calls().find((line) => line.startsWith("serve "))!;
      expect(serveCall).toMatch(/^serve --bg --yes --https=443 unix:\/.+\/serve\.sock$/);
      expect(calls().some((line) => /^(up|login|set|down|logout)\b/.test(line))).toBe(false);

      // A Serve guest is a login, with no link.
      await expect(instance.harness.behavior.callRpc("addGuest", { shareId: share.id, name: "Pat", role: "viewer" }))
        .rejects.toThrow(/tailnet-only/);
      const added = await instance.harness.behavior.callRpc("addGuest", {
        shareId: share.id, name: "Pat", role: "reviewer", login: "Pat@Example.com",
      }) as { guest: { login: string; role: string }; link: string | null };
      expect(added).toMatchObject({ guest: { login: "pat@example.com", role: "reviewer" }, link: null });
      await expect(instance.harness.behavior.callRpc("addGuest", {
        shareId: share.id, name: "Pat again", role: "viewer", login: "PAT@example.com",
      })).rejects.toThrow(/already a guest/);

      const socket = serveCall.split(" unix:")[1]!;
      const path = `/s/${share.id}/api/state`;
      const headers = { host: "node.example.ts.net" };
      expect(await socketGet(socket, path, { ...headers, "tailscale-user-login": "pat@example.com" })).toBe(200);
      expect(await socketGet(socket, path, { ...headers, "tailscale-user-login": "sam@example.com" })).toBe(403);
      const cli = await instance.harness.behavior.runCli(["audit", "thr_serve"], {} as never) as { stdout: string };
      expect(cli.stdout).toContain("sam@example.com");
      expect(cli.stdout).toContain("login not on the list");

      expect(await instance.harness.behavior.callRpc("stop", { threadId: "thr_serve" })).toEqual({ stopped: true });
      await vi.waitFor(() => expect(calls()).toContain("serve --https=443 off"));
      // The last share closed the listener, so the socket is gone.
      const after = await socketGet(socket, path, { ...headers, "tailscale-user-login": "pat@example.com" }).catch(() => 0);
      expect(after).not.toBe(200);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("refuses a login guest on a public share", async () => {
    const instance = await host();
    try {
      await plugin(instance.bb);
      const started = startRpc(instance, "thr_funnel", "funnel");
      instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, { approve: true });
      const { share } = await started;
      expect(share.publicUrl).toBe(`https://node.example.ts.net:8443/s/${share.id}/`);
      expect(calls().find((line) => line.startsWith("funnel "))).toMatch(/^funnel --bg --yes --https=8443 unix:\/.+\/funnel\.sock$/);
      await expect(instance.harness.behavior.callRpc("addGuest", {
        shareId: share.id, name: "Pat", role: "viewer", login: "pat@example.com",
      })).rejects.toThrow(/Only a Tailscale Serve share/);
      // Funnel guests use one-time invite links, like Cloudflare.
      const added = await instance.harness.behavior.callRpc("addGuest", { shareId: share.id, name: "Pat", role: "viewer" }) as { link: string };
      expect(added.link).toMatch(/^https:\/\/node\.example\.ts\.net:8443\/s\/.+#invite=/);
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("shows each way in as available or not, with a reason, and keeps the others working", async () => {
    const instance = await host({ cloudflaredPath: join(fakeDir, "no-cloudflared"), tailscalePath: "tailscale" });
    try {
      await plugin(instance.bb);
      setStatus({ BackendState: "NeedsLogin", Self: { DNSName: "" } });
      const status = async () =>
        ((await instance.harness.behavior.callRpc("status", { threadId: "thr_status" })) as { waysIn: Record<WayIn, { available: boolean; reason: string | null }> }).waysIn;
      expect(await status()).toEqual({
        quick: { available: false, reason: "cloudflared is not installed." },
        custom: { available: false, reason: "cloudflared is not installed." },
        funnel: { available: false, reason: "Tailscale is not logged in on this machine." },
        serve: { available: false, reason: "Tailscale is not logged in on this machine." },
      });
      const cli = await instance.harness.behavior.runCli(["status", "thr_status"], {} as never) as { stdout: string };
      expect(cli.stdout).toContain("serve: not available. Tailscale is not logged in on this machine.");
      setStatus(nodeStatus({ CapMap: {} }));
      expect(await status()).toMatchObject({
        funnel: { available: false, reason: "Funnel is not allowed for this node in the tailnet policy." },
        serve: { available: true, reason: null },
      });
      // Serve still starts while cloudflared is missing.
      const { share } = await startRpc(instance, "thr_status", "serve");
      expect(share.tunnelMode).toBe("serve");
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("reports a missing or unreadable tailscale without running anything else", async () => {
    expect(await tailscaleAvailability(join(fakeDir, "missing"), "serve")).toEqual({ available: false, reason: "Tailscale is not installed." });
    setStatus("not json");
    expect(await tailscaleAvailability("tailscale", "serve")).toEqual({ available: false, reason: "Tailscale status was not readable." });
    setStatus(nodeStatus({ DNSName: "" }));
    expect((await tailscaleAvailability("tailscale", "serve")).reason).toMatch(/MagicDNS/);
    await expect(startTailscaleWayIn({ tailscalePath: "tailscale", wayIn: "serve", target: "http://127.0.0.1:1" }))
      .rejects.toThrow(/Unix socket/);
    expect(calls().every((line) => line === "status --json")).toBe(true);
  });
});

describe("quick tunnel address change", () => {
  it("tells the owner the new address after a restart, and to resend unsent links", async () => {
    let instance = await host();
    try {
      await plugin(instance.bb);
      const started = startRpc(instance, "thr_moved", "quick");
      instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, { approve: true });
      const { share } = await started;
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
