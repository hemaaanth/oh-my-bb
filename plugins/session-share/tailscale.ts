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

/**
 * Whether a Serve proxy target is this plugin's socket for this way in.
 * The socket directory is new on each start, so a handler left by an earlier
 * run of this plugin still counts as its own.
 */
function ownTarget(target: unknown, wayIn: TailscaleWayIn): boolean {
  return typeof target === "string" &&
    new RegExp(`^unix:/.*/bb-session-share-[^/]+/${wayIn}\\.sock$`).test(target);
}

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

interface ServeConfig {
  TCP?: Record<string, { HTTPS?: boolean } | null>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: unknown } | null> } | null>;
  Foreground?: Record<string, ServeConfig | null>;
}

/** The handlers on this node's HTTPS port, from `tailscale serve status --json`. */
async function portHandlers(tailscalePath: string, port: number): Promise<{ mount: string; proxy: unknown }[] | { reason: string }> {
  let config: ServeConfig;
  try {
    config = (JSON.parse((await runTailscale(tailscalePath, ["serve", "status", "--json"])).trim() || "{}") ?? {}) as ServeConfig;
  } catch (error) {
    return { reason: `Tailscale Serve status was not readable: ${shortError(error)}` };
  }
  const handlers: { mount: string; proxy: unknown }[] = [];
  for (const each of [config, ...Object.values(config.Foreground ?? {})]) {
    const tcp = each?.TCP?.[String(port)];
    // A raw TCP forward or plain HTTP on the port is someone else's.
    if (tcp && !tcp.HTTPS) handlers.push({ mount: "", proxy: null });
    for (const [hostPort, web] of Object.entries(each?.Web ?? {})) {
      if (!hostPort.endsWith(`:${port}`)) continue;
      for (const [mount, handler] of Object.entries(web?.Handlers ?? {})) handlers.push({ mount, proxy: handler?.Proxy });
    }
  }
  return handlers;
}

/** Why this way in cannot use the port, or null when it can. Never changes anything. */
async function portProblem(tailscalePath: string, node: TailscaleNode, wayIn: TailscaleWayIn, port: number): Promise<string | null> {
  if (wayIn === "funnel" && !funnelPortAllowed(node.funnelPorts, port)) {
    return `Funnel is not allowed on port ${port} for this node. Pick another port in Configuration.`;
  }
  const handlers = await portHandlers(tailscalePath, port);
  if ("reason" in handlers) return handlers.reason;
  if (handlers.some((handler) => handler.mount !== "/" || !ownTarget(handler.proxy, wayIn))) {
    return `Port ${port} already serves something else. Pick another port in Configuration.`;
  }
  return null;
}

/** Whether this Tailscale way in can start now. */
export async function tailscaleAvailability(tailscalePath: string, wayIn: TailscaleWayIn, port: number): Promise<WayInAvailability> {
  const node = await tailscaleNode(tailscalePath);
  if ("reason" in node) return { available: false, reason: node.reason };
  if (wayIn === "funnel" && !node.funnelAllowed) {
    return { available: false, reason: "Funnel is not allowed for this node in the tailnet policy." };
  }
  const problem = await portProblem(tailscalePath, node, wayIn, port);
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
}): Promise<TunnelHandle> {
  const { tailscalePath, wayIn, port, target } = options;
  if (!target.startsWith("unix:/")) throw new Error("Tailscale needs a Unix socket target.");
  const node = await tailscaleNode(tailscalePath);
  if ("reason" in node) throw new Error(node.reason);
  if (wayIn === "funnel" && !node.funnelAllowed) throw new Error("Funnel is not allowed for this node in the tailnet policy.");
  const problem = await portProblem(tailscalePath, node, wayIn, port);
  if (problem) throw new Error(problem);
  try {
    await runTailscale(tailscalePath, [wayIn, "--bg", "--yes", `--https=${port}`, target]);
  } catch (error) {
    throw new Error(`tailscale ${wayIn} did not start: ${shortError(error)}`);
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
      stopped ??= (async () => {
        const handlers = await portHandlers(tailscalePath, port);
        if ("reason" in handlers || !handlers.some((handler) => handler.mount === "/" && handler.proxy === target)) return;
        await runTailscale(tailscalePath, [wayIn, `--https=${port}`, "--set-path=/", "off"]);
      })().catch(() => undefined);
      return stopped;
    },
  };
}
