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
 * `serve status --json` prints serve.json, which `serve`/`funnel` start and `off`
 * change the way real Tailscale does. Every call is logged, so a test can prove
 * `up` and `login` never run.
 */
let fakeDir: string;
let savedPath: string | undefined;
const FUNNEL_PORTS = "https://tailscale.com/cap/funnel-ports?ports=443,8443,10000";
const nodeStatus = (extra: object = {}) => ({
  BackendState: "Running",
  Self: { DNSName: "node.example.ts.net.", CapMap: { "https://tailscale.com/cap/funnel": null, [FUNNEL_PORTS]: null }, ...extra },
});
const setStatus = (status: object | string) =>
  writeFileSync(join(fakeDir, "status.json"), typeof status === "string" ? status : JSON.stringify(status));
const setServe = (config: object) => writeFileSync(join(fakeDir, "serve.json"), JSON.stringify(config));
const serveConfig = () => JSON.parse(readFileSync(join(fakeDir, "serve.json"), "utf8")) as {
  TCP?: Record<string, unknown>; Web?: Record<string, { Handlers: Record<string, { Proxy: string }> }>;
};
const calls = () => readFileSync(join(fakeDir, "calls.log"), "utf8").trim().split("\n").filter(Boolean);
/** Another app's tailnet handler, on a sub-path of a port. */
const otherApp = (port: number) => ({
  TCP: { [port]: { HTTPS: true } },
  Web: { [`node.example.ts.net:${port}`]: { Handlers: { "/other/": { Proxy: "unix:/run/other-app/app.sock" } } } },
});

const FAKE_TAILSCALE = `#!/usr/bin/env node
const fs = require("node:fs");
const dir = process.env.FAKE_TAILSCALE_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(dir + "/calls.log", args.join(" ") + "\\n");
const serveFile = dir + "/serve.json";
const read = () => JSON.parse(fs.readFileSync(serveFile, "utf8"));
if (args[0] === "status") { process.stdout.write(fs.readFileSync(dir + "/status.json", "utf8")); process.exit(0); }
if (args[0] === "serve" && args[1] === "status") { process.stdout.write(fs.readFileSync(serveFile, "utf8")); process.exit(0); }
if (args[0] === "serve" || args[0] === "funnel") {
  const config = read();
  const port = args.find((arg) => arg.startsWith("--https=")).slice(8);
  const hostPort = "node.example.ts.net:" + port;
  const setPath = args.find((arg) => arg.startsWith("--set-path="));
  if (args.at(-1) === "off") {
    const handlers = (config.Web?.[hostPort]?.Handlers) ?? {};
    // Real Tailscale: without --set-path, off removes every mount on the port.
    for (const mount of Object.keys(handlers)) if (!setPath || mount === setPath.slice(11)) delete handlers[mount];
    if (Object.keys(handlers).length === 0) {
      delete config.Web?.[hostPort]; delete config.TCP?.[port]; delete config.AllowFunnel?.[hostPort];
    }
  } else {
    config.TCP = { ...config.TCP, [port]: { HTTPS: true } };
    config.Web = { ...config.Web };
    config.Web[hostPort] = { Handlers: { ...config.Web[hostPort]?.Handlers, "/": { Proxy: args.at(-1) } } };
    if (args[0] === "funnel") config.AllowFunnel = { ...config.AllowFunnel, [hostPort]: true };
  }
  fs.writeFileSync(serveFile, JSON.stringify(config));
  process.exit(0);
}
process.stderr.write("unexpected\\n");
process.exit(3);
`;

beforeAll(() => {
  fakeDir = mkdtempSync(join(tmpdir(), "fake-tailscale-"));
  writeFileSync(join(fakeDir, "tailscale"), FAKE_TAILSCALE);
  chmodSync(join(fakeDir, "tailscale"), 0o755);
  setServe({});
  savedPath = process.env.PATH;
  process.env.PATH = `${fakeDir}:${process.env.PATH ?? ""}`;
  process.env.FAKE_TAILSCALE_DIR = fakeDir;
});

afterAll(() => {
  process.env.PATH = savedPath;
  delete process.env.FAKE_TAILSCALE_DIR;
  rmSync(fakeDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
  tunnel.start.mockClear();
  tunnel.stop.mockClear();
  writeFileSync(join(fakeDir, "calls.log"), "");
  setStatus(nodeStatus());
  setServe({});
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

/** Let the background start finish whatever it would do. */
const settle = () => new Promise((done) => setTimeout(done, 50));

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
      for (const tunnelMode of ["quick", "funnel"] as const) {
        await startRpc(instance, `thr_${tunnelMode}`, tunnelMode);
        instance.harness.behavior.submitInteraction((await confirmForm(instance)).id, answer as never);
        await vi.waitFor(async () => expect((await threadState(instance, `thr_${tunnelMode}`)).pending).toBeNull());
      }
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(calls().filter((line) => !/^(serve )?status\b/.test(line))).toEqual([]);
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
      await startRpc(instance, "thr_late", "funnel");
      await instance.harness.behavior.callRpc("cancelStart", { threadId: "thr_late" });
      approve();
      await settle();
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(calls().filter((line) => !/^(serve )?status\b/.test(line))).toEqual([]);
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

describe("Tailscale Serve and Funnel", () => {
  it("starts Serve with no confirm, admits listed logins only, and removes the handler on stop", async () => {
    const viewerPort = await freePort();
    const instance = await host({ viewerPort: String(viewerPort) });
    try {
      await plugin(instance.bb);
      const share = (await startRpc(instance, "thr_serve", "serve")).share!;
      expect(instance.harness.inspection.pendingInteractions).toEqual([]);
      // Only the way in in use has a listener: nothing listens on the Cloudflare port.
      await expect(fetch(`http://127.0.0.1:${viewerPort}/`)).rejects.toThrow();
      expect(tunnel.start).not.toHaveBeenCalled();
      expect(share.publicUrl).toBe(`https://node.example.ts.net/s/${share.id}/`);
      const serveCall = calls().find((line) => line.startsWith("serve --bg"))!;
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
      // Real Tailscale sends `Host: localhost` to a Unix socket backend.
      const headers = { host: "localhost" };
      expect(await socketGet(socket, path, { ...headers, "tailscale-user-login": "pat@example.com" })).toBe(200);
      expect(await socketGet(socket, path, { ...headers, "tailscale-user-login": "sam@example.com" })).toBe(403);
      const cli = await instance.harness.behavior.runCli(["audit", "thr_serve"], {} as never) as { stdout: string };
      expect(cli.stdout).toContain("sam@example.com");
      expect(cli.stdout).toContain("login not on the list");

      expect(await instance.harness.behavior.callRpc("stop", { threadId: "thr_serve" })).toEqual({ stopped: true });
      await vi.waitFor(() => expect(calls()).toContain("serve --https=443 --set-path=/ off"));
      expect(serveConfig()).toEqual({ TCP: {}, Web: {} });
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
      const share = await approvedStart(instance, "thr_funnel", "funnel");
      expect(share.publicUrl).toBe(`https://node.example.ts.net:8443/s/${share.id}/`);
      expect(calls().find((line) => line.startsWith("funnel --bg"))).toMatch(/^funnel --bg --yes --https=8443 unix:\/.+\/funnel\.sock$/);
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
      const share = (await startRpc(instance, "thr_status", "serve")).share!;
      expect(share.tunnelMode).toBe("serve");
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("reports a missing or unreadable tailscale without running anything else", async () => {
    expect(await tailscaleAvailability(join(fakeDir, "missing"), "serve", 443)).toEqual({ available: false, reason: "Tailscale is not installed." });
    setStatus("not json");
    expect(await tailscaleAvailability("tailscale", "serve", 443)).toEqual({ available: false, reason: "Tailscale status was not readable." });
    setStatus(nodeStatus({ DNSName: "" }));
    expect((await tailscaleAvailability("tailscale", "serve", 443)).reason).toMatch(/MagicDNS/);
    await expect(startTailscaleWayIn({ tailscalePath: "tailscale", wayIn: "serve", port: 443, target: "http://127.0.0.1:1" }))
      .rejects.toThrow(/Unix socket/);
    expect(calls().every((line) => line === "status --json")).toBe(true);
  });
});

describe("Tailscale ports", () => {
  it("refuses a port that already serves something else, and never turns Funnel on there", async () => {
    setServe(otherApp(8443));
    expect(await tailscaleAvailability("tailscale", "funnel", 8443)).toEqual({
      available: false, reason: "Port 8443 already serves something else. Pick another port in Configuration.",
    });
    await expect(startTailscaleWayIn({ tailscalePath: "tailscale", wayIn: "funnel", port: 8443, target: "unix:/tmp/x/funnel.sock" }))
      .rejects.toThrow(/Port 8443 already serves something else/);
    // A raw TCP forward is someone else's too.
    setServe({ TCP: { 443: { TCPForward: "127.0.0.1:22" } } });
    expect((await tailscaleAvailability("tailscale", "serve", 443)).reason).toMatch(/Port 443 already serves/);
    expect(calls().some((line) => /^(serve|funnel) (--bg|--https)/.test(line))).toBe(false);
  });

  it("refuses a Funnel port the node does not allow", async () => {
    expect((await tailscaleAvailability("tailscale", "funnel", 9000)).reason)
      .toBe("Funnel is not allowed on port 9000 for this node. Pick another port in Configuration.");
    setStatus(nodeStatus({ CapMap: { funnel: null, "https://tailscale.com/cap/funnel-ports?ports=8000-9000": null } }));
    expect(await tailscaleAvailability("tailscale", "funnel", 9000)).toEqual({ available: true, reason: null });
    // No ports attribute: Tailscale denies Funnel on every port.
    setStatus(nodeStatus({ CapMap: { funnel: null } }));
    expect((await tailscaleAvailability("tailscale", "funnel", 8443)).reason).toMatch(/not allowed on port 8443/);
  });

  it("uses the configured ports, and stop leaves other handlers on the port alone", async () => {
    const instance = await host({ tailscaleServePort: "10443" });
    try {
      await plugin(instance.bb);
      setServe(otherApp(443));
      const share = (await startRpc(instance, "thr_port", "serve")).share!;
      expect(share.publicUrl).toBe(`https://node.example.ts.net:10443/s/${share.id}/`);
      const target = serveConfig().Web!["node.example.ts.net:10443"]!.Handlers["/"]!.Proxy;
      expect(target).toMatch(/\/serve\.sock$/);
      // Another app shares our port while we run. Stop removes only our root handler.
      const config = serveConfig();
      config.Web!["node.example.ts.net:10443"]!.Handlers["/other/"] = { Proxy: "unix:/run/other-app/app.sock" };
      setServe(config);
      await instance.harness.behavior.callRpc("stop", { threadId: "thr_port" });
      await vi.waitFor(() => expect(calls()).toContain("serve --https=10443 --set-path=/ off"));
      expect(serveConfig().Web).toEqual({
        "node.example.ts.net:443": otherApp(443).Web["node.example.ts.net:443"],
        "node.example.ts.net:10443": { Handlers: { "/other/": { Proxy: "unix:/run/other-app/app.sock" } } },
      });
    } finally {
      await instance.harness.lifecycle.dispose();
    }
  });

  it("does not remove a root handler that is no longer ours", async () => {
    const handle = await startTailscaleWayIn({ tailscalePath: "tailscale", wayIn: "serve", port: 443, target: "unix:/tmp/bb-session-share-a/serve.sock" });
    setServe({ TCP: { 443: { HTTPS: true } }, Web: { "node.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } });
    await handle.stop();
    expect(calls().some((line) => line.endsWith(" off"))).toBe(false);
    expect(serveConfig().Web!["node.example.ts.net:443"]!.Handlers["/"]!.Proxy).toBe("http://127.0.0.1:3000");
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
