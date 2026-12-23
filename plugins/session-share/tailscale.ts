import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { WayInAvailability } from "./contract.js";
import type { TunnelHandle } from "./tunnel.js";

const execFileAsync = promisify(execFile);
const TAILSCALE_TIMEOUT_MS = 15_000;
const DNS_NAME_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const FUNNEL_CAPABILITIES = ["funnel", "https://tailscale.com/cap/funnel"];
const FUNNEL_PORTS_CAPABILITY = "https://tailscale.com/cap/funnel-ports";

/** The default HTTPS port of each Tailscale way in. Both are plugin settings. */
export const TAILSCALE_PORTS = { serve: 443, funnel: 8443 } as const;
export type TailscaleWayIn = keyof typeof TAILSCALE_PORTS;

async function runTailscale(tailscalePath: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(tailscalePath, args, {
    timeout: TAILSCALE_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

function shortError(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const text = typeof stderr === "string" && stderr.trim() ? stderr : error instanceof Error ? error.message : String(error);
  return text.trim().split("\n")[0]!.slice(0, 200);
}

interface TailscaleNode {
  dnsName: string;
  funnelAllowed: boolean;
  /** The node's allowed Funnel ports, such as "443,8443,10000". Empty when none. */
  funnelPorts: string;
}

/** Tailscale's own rule: a list of ports and ranges, such as "443,8000-9000". */
export function funnelPortAllowed(ports: string, port: number): boolean {
  return ports.split(",").some((part) => {
    const [first, last] = part.split("-");
    if (last === undefined) return first === String(port);
    return Number(first) <= port && port <= Number(last);
  });
}

/** This node's MagicDNS name and Funnel permission, or why Tailscale cannot be used. */
export async function tailscaleNode(tailscalePath: string): Promise<TailscaleNode | { reason: string }> {
  let output: string;
  try {
    output = await runTailscale(tailscalePath, ["status", "--json"]);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return { reason: "Tailscale is not installed." };
    return { reason: `Tailscale is not running: ${shortError(error)}` };
  }
  let status: {
    BackendState?: unknown;
    Self?: { DNSName?: unknown; CapMap?: unknown; Capabilities?: unknown };
  };
  try {
    status = JSON.parse(output) as typeof status;
  } catch {
    return { reason: "Tailscale status was not readable." };
  }
  if (status.BackendState !== "Running") return { reason: "Tailscale is not logged in on this machine." };
  const dnsName = typeof status.Self?.DNSName === "string" ? status.Self.DNSName.replace(/\.$/, "").toLowerCase() : "";
  if (!DNS_NAME_PATTERN.test(dnsName)) return { reason: "This node has no MagicDNS name. Turn on MagicDNS and HTTPS." };
  const capMap = status.Self?.CapMap;
  const capabilities = Array.isArray(status.Self?.Capabilities) ? status.Self.Capabilities : [];
  const names = [
    ...(capMap !== null && typeof capMap === "object" ? Object.keys(capMap) : []),
    ...capabilities.filter((capability): capability is string => typeof capability === "string"),
  ];
  const funnelAllowed = FUNNEL_CAPABILITIES.some((capability) => names.includes(capability));
  const portsAttribute = names.find((name) => name.startsWith(`${FUNNEL_PORTS_CAPABILITY}?`));
  let funnelPorts = "";
  try {
    if (portsAttribute) funnelPorts = new URL(portsAttribute).searchParams.get("ports") ?? "";
  } catch {
    // A malformed attribute allows no port, as in Tailscale.
  }
  return { dnsName, funnelAllowed, funnelPorts };
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Json, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || (isRecord(value) && Object.keys(value).length === 0);
}

/**
 * How one layer of `tailscale serve status --json` uses the port. It fails
 * closed: "idle" only when nothing names the port, "ours" only when the port
 * holds exactly our one root handler, and "busy" for anything else.
 */
function layerUse(layer: Json, port: number, wayIn: TailscaleWayIn, ownTarget: string | null): "idle" | "ours" | "busy" {
  const { TCP: tcp, Web: web, AllowFunnel: allowFunnel } = layer;
  if (!(isEmpty(tcp) || isRecord(tcp)) || !(isEmpty(web) || isRecord(web)) || !(isEmpty(allowFunnel) || isRecord(allowFunnel))) {
    return "busy";
  }
  const tcpEntry = isRecord(tcp) ? tcp[String(port)] : undefined;
  const webEntries = Object.entries(isRecord(web) ? web : {}).filter(([hostPort]) => hostPort.endsWith(`:${port}`));
  const funnelFlags = Object.entries(isRecord(allowFunnel) ? allowFunnel : {})
    .filter(([hostPort]) => hostPort.endsWith(`:${port}`))
    .map(([, flag]) => flag);
  if (funnelFlags.some((flag) => typeof flag !== "boolean")) return "busy";
  const funnelOn = funnelFlags.includes(true);
  if (tcpEntry === undefined) return webEntries.length > 0 || funnelOn ? "busy" : "idle";
  // Our entry is exactly what `tailscale serve --https=PORT <socket>` writes.
  if (!isRecord(tcpEntry) || tcpEntry.HTTPS !== true || !hasOnlyKeys(tcpEntry, ["HTTPS"])) return "busy";
  if (webEntries.length !== 1) return "busy";
  const entry = webEntries[0]![1];
  if (!isRecord(entry) || !hasOnlyKeys(entry, ["Handlers"]) || !isRecord(entry.Handlers)) return "busy";
  const handlers = Object.entries(entry.Handlers);
  if (handlers.length !== 1 || handlers[0]![0] !== "/") return "busy";
  const handler = handlers[0]![1];
  if (!isRecord(handler) || !hasOnlyKeys(handler, ["Proxy"]) || ownTarget === null || handler.Proxy !== ownTarget) return "busy";
  // Serve must never start, or stay, on a port that Funnel makes public.
  if (funnelOn && wayIn === "serve") return "busy";
  return "ours";
}

/**
 * How the whole Serve config uses the port, including foreground sessions.
 * Only this runtime's exact socket is ours. A handler left by another
 * runtime, or by a run that died, is busy.
 */
export function portUse(config: unknown, port: number, wayIn: TailscaleWayIn, ownTarget: string | null): "idle" | "ours" | "busy" {
  if (!isRecord(config)) return "busy";
  // Any other top-level key, such as Services, may route the port.
  for (const [key, value] of Object.entries(config)) {
    if (!["TCP", "Web", "AllowFunnel", "Foreground", "ETag"].includes(key) && !isEmpty(value)) return "busy";
  }
  const foreground = config.Foreground;
  if (!(isEmpty(foreground) || isRecord(foreground))) return "busy";
  const layers: unknown[] = [config, ...Object.values(isRecord(foreground) ? foreground : {})];
  let ours = false;
  for (const [index, layer] of layers.entries()) {
    if (isEmpty(layer)) continue;
    if (!isRecord(layer)) return "busy";
    // A foreground session holds no nested sessions.
    if (index > 0) {
      for (const [key, value] of Object.entries(layer)) {
        if (!["TCP", "Web", "AllowFunnel", "ETag"].includes(key) && !isEmpty(value)) return "busy";
      }
    }
    const use = layerUse(layer, port, wayIn, ownTarget);
    if (use === "busy") return "busy";
    if (use === "ours") ours = true;
  }
  return ours ? "ours" : "idle";
}

/** The parsed `tailscale serve status --json`. Empty output is an empty config. */
async function serveConfig(tailscalePath: string): Promise<{ config: unknown } | { reason: string }> {
  try {
    return { config: JSON.parse((await runTailscale(tailscalePath, ["serve", "status", "--json"])).trim() || "{}") as unknown };
  } catch (error) {
    return { reason: `Tailscale Serve status was not readable: ${shortError(error)}` };
  }
}

/** Why this way in cannot use the port, or null when it can. Never changes anything. */
async function portProblem(
  tailscalePath: string, node: TailscaleNode, wayIn: TailscaleWayIn, port: number, ownTarget: string | null,
): Promise<string | null> {
  if (wayIn === "funnel" && !funnelPortAllowed(node.funnelPorts, port)) {
    return `Funnel is not allowed on port ${port} for this node. Pick another port in Configuration.`;
  }
  const read = await serveConfig(tailscalePath);
  if ("reason" in read) return read.reason;
  if (portUse(read.config, port, wayIn, ownTarget) === "busy") {
    // A crash can leave this plugin's handler behind. It counts as busy, so say how to clear it.
    return `Port ${port} already serves something else. Pick another port in Configuration. If it is a stale Session Share handler from a crash, check with "tailscale serve status" and remove it with "tailscale serve --https=${port} --set-path=/ off".`;
  }
  return null;
}

/** The root handler on the port in the background config, or undefined when there is none. */
function rootHandler(config: unknown, port: number): unknown {
  const web = isRecord(config) && isRecord(config.Web) ? config.Web : {};
  for (const [hostPort, entry] of Object.entries(web)) {
    if (!hostPort.endsWith(`:${port}`) || !isRecord(entry) || !isRecord(entry.Handlers)) continue;
    if (entry.Handlers["/"] !== undefined) return entry.Handlers["/"];
  }
  return undefined;
}

/** The root handler's proxy target on the port, in the background config. */
function rootProxy(config: unknown, port: number): unknown {
  const root = rootHandler(config, port);
  return root === undefined ? undefined : isRecord(root) ? root.Proxy ?? null : null;
}

/**
 * Whether `tailscale serve --bg --yes --https=PORT --set-path=/ <Proxy>` writes
 * another app's root back exactly as it is, with Funnel off. Tailscale v1.104.7:
 * - cmd/tailscale/cli/serve_v2.go:1250-1297 applyWebServe builds a new handler
 *   that holds only Proxy (plus AcceptAppCaps, which we never pass), from
 *   ipn/serve.go:763-841 ExpandProxyTargetValue. A `unix:` target comes back
 *   unchanged (:777-788). A local `http://127.0.0.1:N`, `localhost:N` or
 *   `[::1]:N` comes back unchanged: :810 treats all three as local, and :834
 *   rebuilds the host with net.JoinHostPort, which brackets ::1 again.
 *   serve_v2.go:1203 isRemote also treats them as local, so no remote warning.
 * - ipn/serve.go:426-468 SetWebHandler replaces only the `/` mount. It also
 *   sets TCP[PORT] to {HTTPS: true}, so that entry must already be exactly that.
 * - serve_v2.go:1029-1031 then calls applyFunnel(..., false), and :1356-1369
 *   with ipn/serve.go:516-533 SetFunnel deletes AllowFunnel for the port.
 * Any other shape (Path, Text, Redirect, app caps, a remote host) is not
 * written back exactly, so the caller fails loudly instead.
 */
function servesBackExactly(config: unknown, port: number, root: unknown): root is { Proxy: string } {
  if (!isRecord(root) || !hasOnlyKeys(root, ["Proxy"]) || typeof root.Proxy !== "string") return false;
  const local = /^(https?|https\+insecure):\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(\/[A-Za-z0-9._~/-]*)?$/.exec(root.Proxy);
  if (!/^unix:[^\n]+$/.test(root.Proxy) && !(local && Number(local[3]) <= 65535)) return false;
  const tcp = isRecord(config) && isRecord(config.TCP) ? config.TCP[String(port)] : undefined;
  return isRecord(tcp) && tcp.HTTPS === true && hasOnlyKeys(tcp, ["HTTPS"]);
}

/** Whether any AllowFunnel flag for the port is still on, in the background config. */
function funnelOnPort(config: unknown, port: number): boolean {
  const flags = isRecord(config) && isRecord(config.AllowFunnel) ? config.AllowFunnel : {};
  return Object.entries(flags).some(([hostPort, flag]) => hostPort.endsWith(`:${port}`) && flag !== false);
}

/**
 * Whether the stop is proven: the status parses, Funnel is off for the port
 * (for Funnel), and no handler on the port points at our socket. Anything
 * else, such as `[]` or null, is not proof.
 */
function stopConfirmed(config: unknown, port: number, wayIn: TailscaleWayIn, target: string): boolean {
  if (!isRecord(config)) return false;
  const { Web: web, AllowFunnel: allowFunnel } = config;
  if (!(isEmpty(web) || isRecord(web)) || !(isEmpty(allowFunnel) || isRecord(allowFunnel))) return false;
  if (wayIn === "funnel" && funnelOnPort(config, port)) return false;
  for (const [hostPort, entry] of Object.entries(isRecord(web) ? web : {})) {
    if (!hostPort.endsWith(`:${port}`)) continue;
    if (!isRecord(entry) || !(isEmpty(entry.Handlers) || isRecord(entry.Handlers))) return false;
    const handlers = Object.values(isRecord(entry.Handlers) ? entry.Handlers : {});
    if (handlers.some((handler) => !isRecord(handler) || handler.Proxy === target)) return false;
  }
  return true;
}

/** The start failed because another app changed the port while it ran. */
export class TailscalePortChanged extends Error {
  /** Set when the undo failed too: what may still be on. */
  cleanup?: string;
}

/** Whether this Tailscale way in can start now. `ownTarget` is the open socket, if any. */
export async function tailscaleAvailability(
  tailscalePath: string, wayIn: TailscaleWayIn, port: number, ownTarget: string | null = null,
): Promise<WayInAvailability> {
  const node = await tailscaleNode(tailscalePath);
  if ("reason" in node) return { available: false, reason: node.reason };
  if (wayIn === "funnel" && !node.funnelAllowed) {
    return { available: false, reason: "Funnel is not allowed for this node in the tailnet policy." };
  }
  const problem = await portProblem(tailscalePath, node, wayIn, port, ownTarget);
  return problem ? { available: false, reason: problem } : { available: true, reason: null };
}

/**
 * Point `tailscale serve` or `tailscale funnel` at a Unix socket target, in
 * the background, at the root of one HTTPS port. Refuses a port that serves
 * anything else. Never runs `tailscale up` or changes login state.
 */
export async function startTailscaleWayIn(options: {
  tailscalePath: string;
  wayIn: TailscaleWayIn;
  port: number;
  /** `unix:<path>` of the way-in socket. */
  target: string;
  /** A cancelled start changes nothing in Tailscale. */
  signal?: AbortSignal;
}): Promise<TunnelHandle> {
  const { tailscalePath, wayIn, port, target, signal } = options;
  if (!target.startsWith("unix:/")) throw new Error("Tailscale needs a Unix socket target.");
  const node = await tailscaleNode(tailscalePath);
  if ("reason" in node) throw new Error(node.reason);
  if (wayIn === "funnel" && !node.funnelAllowed) throw new Error("Funnel is not allowed for this node in the tailnet policy.");
  const problem = await portProblem(tailscalePath, node, wayIn, port, target);
  if (problem) throw new Error(problem);
  if (signal?.aborted) throw new Error("The start was cancelled.");
  try {
    await runTailscale(tailscalePath, [wayIn, "--bg", "--yes", `--https=${port}`, target]);
  } catch (error) {
    throw new Error(`tailscale ${wayIn} did not start: ${shortError(error)}`);
  }
  // Another app may have changed the port between the check and the command.
  // Check again, and undo at once if the port holds anything but our root.
  // shortcut: a change in the milliseconds between two tailscale commands is
  // still possible; the CLI has no compare-and-set. Use the LocalAPI with
  // ETags if that window matters.
  const after = await serveConfig(tailscalePath);
  if ("reason" in after || portUse(after.config, port, wayIn, target) !== "ours") {
    const changed = `Another app changed port ${port} while ${wayIn === "funnel" ? "Funnel" : "Tailnet"} started, so the share did not start.`;
    try {
      await stopTailscaleWayIn(tailscalePath, wayIn, port, target);
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error);
      throw Object.assign(new TailscalePortChanged(`${changed} ${problem}`), { cleanup: problem });
    }
    throw new TailscalePortChanged(`${changed}${wayIn === "funnel" ? " Funnel is off for the port." : ""} No other handler changed.`);
  }
  let stopped: Promise<void> | null = null;
  return {
    publicUrl: port === 443 ? `https://${node.dnsName}` : `https://${node.dnsName}:${port}`,
    // tailscaled keeps the handler. There is no child process to watch.
    reachable: Promise.resolve(),
    closed: new Promise<void>(() => {}),
    stop() {
      // Remove only the root handler, and only while it is still ours.
      // Without --set-path, `off` removes every handler on the port.
      // A failure rejects, so the owner never sees a clean stop.
      stopped ??= stopTailscaleWayIn(tailscalePath, wayIn, port, target);
      return stopped;
    },
  };
}

/**
 * Take this way in off the port and prove it. We turned Funnel on, so we turn
 * it off, even when another app now holds the port. Tailscale v1.104.7 has no
 * "Funnel off only" command:
 * - `tailscale funnel|serve --https=PORT off` runs unsetServe
 *   (cmd/tailscale/cli/serve_v2.go:1374-1398, "TODO remove funnel" at :1395)
 *   and removeWebServe (:1535-1592), which deletes handlers: every mount on
 *   the port without --set-path. AllowFunnel goes only with the last handler
 *   (ipn/serve.go:538-563 RemoveWebHandler, :549).
 * - A `serve` set (not funnel) clears AllowFunnel for the port
 *   (serve_v2.go:1029-1031 and :1356-1369; ipn/serve.go:516-533 SetFunnel)
 *   and replaces only the mount it names (ipn/serve.go:426-468).
 * So: when `/` is ours or gone, a `serve` set of our own socket at `/` clears
 * the flag, then `off` removes our `/`. When another app holds `/`, a `serve`
 * set of its exact target writes it back unchanged with Funnel off (see
 * servesBackExactly). For any other `/`, it fails with the command to run.
 * Other mounts are never touched. Each step re-reads the status first.
 * shortcut: another app can still change `/` in the milliseconds between a
 * read and the next command; the CLI has no compare-and-set. Use the LocalAPI
 * with ETags if that window matters.
 */
async function stopTailscaleWayIn(tailscalePath: string, wayIn: TailscaleWayIn, port: number, target: string): Promise<void> {
  const read = async () => {
    const result = await serveConfig(tailscalePath);
    if ("reason" in result) throw new Error(`Could not check port ${port} after stop. ${result.reason}`);
    return result.config;
  };
  if (wayIn === "funnel" && funnelOnPort(await read(), port)) {
    // Read again right before the set, so a root another app took meanwhile is written back as it is.
    const config = await read();
    const root = rootHandler(config, port);
    let setTarget = target;
    if (root !== undefined && rootProxy(config, port) !== target) {
      if (!servesBackExactly(config, port, root)) {
        throw new Error(`Funnel is still on for port ${port}. Another app's handler holds its root, and Session Share cannot turn Funnel off without changing it. Run "tailscale serve status --json" to see it. "tailscale funnel --https=${port} off" turns Funnel off, but it also removes every handler on port ${port}.`);
      }
      setTarget = root.Proxy;
    }
    try {
      await runTailscale(tailscalePath, ["serve", "--bg", "--yes", `--https=${port}`, "--set-path=/", setTarget]);
    } catch (error) {
      throw new Error(`Funnel is still on for port ${port}: ${shortError(error)}`);
    }
  }
  if (rootProxy(await read(), port) === target) {
    try {
      await runTailscale(tailscalePath, ["serve", `--https=${port}`, "--set-path=/", "off"]);
    } catch (error) {
      throw new Error(`tailscale ${wayIn} did not stop on port ${port}: ${shortError(error)}`);
    }
  }
  const config = await read();
  if (wayIn === "funnel" && isRecord(config) && funnelOnPort(config, port)) throw new Error(`Funnel is still on for port ${port}.`);
  if (!stopConfirmed(config, port, wayIn, target)) {
    throw new Error(`Tailscale did not confirm that ${wayIn === "funnel" ? "Funnel" : "Tailnet"} stopped on port ${port}. Run "tailscale serve status" and check it.`);
  }
}
