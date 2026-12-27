import { writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudflaredEnvironment, startCloudflareTunnel } from "./tunnel.js";

const executables: string[] = [];

/** A fake cloudflared that connects, then runs until it is stopped. */
async function fakeCloudflared(lines: string[]): Promise<string> {
  const executable = join(tmpdir(), `bb-session-share-cloudflared-${process.pid}-${Date.now()}-${executables.length}`);
  executables.push(executable);
  await writeFile(executable, ["#!/usr/bin/env node", ...lines].join("\n"), { mode: 0o700 });
  return executable;
}

const connectsAndWaits = [
  "process.stderr.write('Registered tunnel connection\\n', () => {",
  "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);",
  "});",
];

afterEach(async () => {
  await Promise.all(executables.splice(0).map((path) => rm(path, { force: true })));
});

describe("startCloudflareTunnel", () => {
  it("recognizes a named tunnel connection and redacts its token from logs", async () => {
    const executable = await fakeCloudflared([
      "process.stderr.write(JSON.stringify({args:process.argv.slice(2),tokenPresent:process.env.TUNNEL_TOKEN==='secret-tunnel-token',envKeys:Object.keys(process.env).sort()}) + '\\n');",
      "process.stderr.write(process.env.TUNNEL_TOKEN.slice(0,8), () => {",
      "  process.stderr.write(process.env.TUNNEL_TOKEN.slice(8)+'\\nRegistered tunnel connection\\n');",
      "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);",
      "});",
    ]);
    const logs: string[] = [];
    process.env.SESSION_SHARE_UNRELATED_SECRET = "must-not-leak";

    try {
      const tunnel = await startCloudflareTunnel({
        cloudflaredPath: executable,
        customHostname: "review.example.com",
        tunnelToken: "secret-tunnel-token",
        heardNonce: () => true,
        log: (message) => logs.push(message),
        checkReachability: async () => true,
      });
      await tunnel.reachable;
      expect(tunnel.publicUrl).toBe("https://review.example.com");
      const first = JSON.parse(logs[0]!) as { args: string[]; tokenPresent: boolean; envKeys: string[] };
      expect(first.args).toEqual(["tunnel", "--no-autoupdate", "run"]);
      expect(first.tokenPresent).toBe(true);
      expect(first.envKeys).toContain("PATH");
      expect(first.envKeys).toContain("TUNNEL_TOKEN");
      expect(first.envKeys).not.toContain("SESSION_SHARE_UNRELATED_SECRET");
      for (const key of first.envKeys) expect(["HOME", "PATH", "SystemRoot", "TUNNEL_TOKEN"]).toContain(key);
      expect(logs.join("\n")).not.toContain("secret-tunnel-token");
      await tunnel.stop();
      await tunnel.closed;
    } finally {
      delete process.env.SESSION_SHARE_UNRELATED_SECRET;
    }
  });

  it("gives cloudflared the configured token and no unrelated variables", () => {
    expect(
      cloudflaredEnvironment(
        { tunnelToken: "secret-tunnel-token" },
        { PATH: "/bin", HOME: "/home/a", OPENAI_API_KEY: "sk-test", TUNNEL_TOKEN: "stale" },
      ),
    ).toEqual({ PATH: "/bin", HOME: "/home/a", TUNNEL_TOKEN: "secret-tunnel-token" });
  });

  it("keeps the tunnel and its URL through slow and failed checks, then becomes reachable", async () => {
    const executable = await fakeCloudflared(connectsAndWaits);
    const checked: string[] = [];
    const tunnel = await startCloudflareTunnel({
      cloudflaredPath: executable,
      customHostname: "review.example.com",
      tunnelToken: "token",
      heardNonce: () => true,
      log: () => undefined,
      checkReachability: async (url) => {
        checked.push(url);
        // First try is slow and fails, second fails fast, third answers.
        if (checked.length === 1) await new Promise((resolve) => setTimeout(resolve, 300));
        return checked.length >= 3;
      },
    });
    let exited = false;
    void tunnel.closed.then(() => { exited = true; });
    try {
      await tunnel.reachable;
      expect(checked).toEqual(Array(3).fill("https://review.example.com"));
      expect(exited).toBe(false);
      expect(tunnel.publicUrl).toBe("https://review.example.com");
    } finally {
      await tunnel.stop();
    }
  }, 15_000);

  it("stops checking and rejects reachable only when cloudflared exits", async () => {
    const executable = await fakeCloudflared(connectsAndWaits);
    let checks = 0;
    const tunnel = await startCloudflareTunnel({
      cloudflaredPath: executable,
      customHostname: "review.example.com",
      tunnelToken: "token",
      heardNonce: () => true,
      log: () => undefined,
      checkReachability: async () => { checks += 1; return false; },
    });
    const outcome = tunnel.reachable.then(() => "reachable", (error: Error) => error.message);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await tunnel.stop();
    expect(await outcome).toBe("cloudflared exited before the public URL answered");
    expect(checks).toBe(1);
  });

  it("passes the listener's nonce check to each check", async () => {
    const executable = await fakeCloudflared(connectsAndWaits);
    const heardNonce = () => true;
    const seen: unknown[] = [];
    const tunnel = await startCloudflareTunnel({
      cloudflaredPath: executable,
      customHostname: "review.example.com",
      tunnelToken: "token",
      heardNonce,
      log: () => undefined,
      checkReachability: async (_url, heard) => { seen.push(heard); return true; },
    });
    await tunnel.reachable;
    await tunnel.stop();
    expect(seen).toEqual([heardNonce]);
  });

  it("is not reachable when cloudflared exits while a check is running", async () => {
    const executable = await fakeCloudflared(connectsAndWaits);
    const answer = Promise.withResolvers<boolean>();
    const tunnel = await startCloudflareTunnel({
      cloudflaredPath: executable,
      customHostname: "review.example.com",
      tunnelToken: "token",
      heardNonce: () => true,
      log: () => undefined,
      checkReachability: () => answer.promise,
    });
    const outcome = tunnel.reachable.then(() => "reachable", (error: Error) => error.message);
    await tunnel.stop();
    // The check succeeds only after the exit. It does not count.
    answer.resolve(true);
    expect(await outcome).toBe("cloudflared exited before the public URL answered");
  });

  it("stops a cloudflared that is still connecting when its start is aborted", async () => {
    // Never connects. It prints its pid, then waits.
    const executable = await fakeCloudflared([
      "process.stderr.write(`pid ${process.pid}\\n`, () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0));",
    ]);
    const logs: string[] = [];
    const abort = new AbortController();
    const started = Date.now();
    const start = startCloudflareTunnel({
      cloudflaredPath: executable,
      customHostname: "review.example.com",
      tunnelToken: "token",
      heardNonce: () => true,
      log: (message) => logs.push(message),
      signal: abort.signal,
    });
    await vi.waitFor(() => expect(logs[0]).toMatch(/^pid \d+$/));
    abort.abort();
    await expect(start).rejects.toThrow("cloudflared start was cancelled");
    // Well before the 30 second connect timeout, and the child is gone.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(() => process.kill(Number(logs[0]!.slice(4)), 0)).toThrow();
  });

  it("rejects a missing executable without hanging during cleanup", async () => {
    await expect(startCloudflareTunnel({
      cloudflaredPath: join(tmpdir(), "session-share-executable-does-not-exist"),
      customHostname: "review.example.com",
      tunnelToken: "token",
      heardNonce: () => true,
      log: () => undefined,
      checkReachability: async () => true,
    })).rejects.toThrow("cloudflared was not found");
  });
});
