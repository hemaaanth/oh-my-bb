import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { HEALTH_PATH } from "./contract.js";

export interface TunnelHandle {
  publicUrl: string;
  /**
   * Resolves once a request to the public URL reached our guest listener.
   * It never gives up on a slow check. It rejects only when cloudflared exits.
   */
  reachable: Promise<void>;
  closed: Promise<void>;
  stop(): Promise<void>;
}

interface StartTunnelOptions {
  cloudflaredPath: string;
  customHostname: string;
  tunnelToken: string;
  /** Consumes a nonce the guest listener received. Ready needs this to be true. */
  heardNonce(nonce: string): boolean;
  log(message: string): void;
  /** Stops a start that is still connecting, for example when the last share stops. */
  signal?: AbortSignal;
  /** One readiness try. True when this listener answered. Tests pass a fake. */
  checkReachability?(url: string, heardNonce: (nonce: string) => boolean): Promise<boolean>;
}

/**
 * One HTTPS request through the real hostname to the guest listener's health
 * path, with a fresh nonce. Ready only when this listener itself received that
 * nonce, so another connector, another origin or a cached reply cannot pass.
 */
export async function checkPublicUrl(url: string, heardNonce: (nonce: string) => boolean): Promise<boolean> {
  const nonce = randomBytes(16).toString("hex");
  const answered = await fetch(`${url}${HEALTH_PATH}?nonce=${nonce}`, { cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(5_000) })
    .then(async (response) => { await response.body?.cancel(); return response.ok; }).catch(() => false);
  // Consumed even when the request failed, so each nonce counts once.
  return heardNonce(nonce) && answered;
}

/**
 * cloudflared gets only what it needs. Other plugin and host secrets in
 * process.env must not reach it. SystemRoot keeps Windows networking working.
 */
export function cloudflaredEnvironment(
  options: Pick<StartTunnelOptions, "tunnelToken">,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "SystemRoot"]) {
    if (source[name] !== undefined) environment[name] = source[name];
  }
  if (options.tunnelToken) environment.TUNNEL_TOKEN = options.tunnelToken;
  return environment;
}

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || exited(child)) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  child.once("exit", () => resolve());
  return promise;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || exited(child)) return;
  child.kill("SIGTERM");
  const force = setTimeout(() => {
    if (!exited(child)) child.kill("SIGKILL");
  }, 3_000);
  force.unref?.();
  await waitForExit(child);
  clearTimeout(force);
}

export async function startCloudflareTunnel(
  options: StartTunnelOptions,
): Promise<TunnelHandle> {
  const redact = (value: string) => value.replaceAll(options.tunnelToken, "[token]");
  const child = spawn(options.cloudflaredPath, ["tunnel", "--no-autoupdate", "run"], {
    env: cloudflaredEnvironment(options),
    stdio: ["ignore", "pipe", "pipe"],
  });

  let pendingLog = "";
  let output = "";
  const { promise: connected, resolve, reject } = Promise.withResolvers<void>();
  const consume = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    output = (output + text).slice(-16_384);
    pendingLog += text;
    const lines = pendingLog.split("\n");
    pendingLog = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed) options.log(redact(trimmed));
    }
    if (pendingLog.length > 16_384) pendingLog = pendingLog.slice(-16_384);
    if (/registered tunnel connection/i.test(output)) resolve();
  };

  child.stdout?.on("data", consume);
  child.stderr?.on("data", consume);
  child.once("error", (error) => {
    reject(new Error(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? `cloudflared was not found at ${options.cloudflaredPath}`
        : `cloudflared failed to start: ${error.message}`,
    ));
  });
  child.once("exit", (code, signal) => {
    reject(new Error(
      `cloudflared exited before the tunnel was ready (${signal ?? `code ${code ?? "unknown"}`})${output.trim() ? `: ${redact(output).trim().slice(-800)}` : ""}`,
    ));
  });
  const timeout = setTimeout(
    () => reject(new Error("cloudflared did not establish the named tunnel within 30 seconds")),
    30_000,
  );
  timeout.unref?.();
  const cancel = () => reject(new Error("cloudflared start was cancelled"));
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();

  try {
    await connected;
  } catch (error) {
    await stopChild(child);
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", cancel);
  }
  const publicUrl = `https://${options.customHostname}`;
  const closed = waitForExit(child);
  const check = options.checkReachability ?? checkPublicUrl;
  // Retry with backoff until the host answers. A slow check keeps the tunnel.
  const reachable = (async () => {
    for (let wait = 1_000; !exited(child); wait = Math.min(wait * 2, 10_000)) {
      // A result that arrives after cloudflared exited does not count.
      if (await check(publicUrl, options.heardNonce) && !exited(child)) return;
      await Promise.race([delay(wait, undefined, { ref: false }), closed]);
    }
    throw new Error("cloudflared exited before the public URL answered");
  })();
  return { closed, publicUrl, reachable, stop: () => stopChild(child) };
}
