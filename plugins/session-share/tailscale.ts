import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { WayInAvailability } from "./contract.js";
import type { TunnelHandle } from "./tunnel.js";

const execFileAsync = promisify(execFile);
const TAILSCALE_TIMEOUT_MS = 15_000;
const DNS_NAME_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const FUNNEL_CAPABILITIES = ["funnel", "https://tailscale.com/cap/funnel"];

/**
 * The HTTPS port each Tailscale way in takes on this node.
 * shortcut: Session Share takes these handlers over and removes them on stop.
 * Use a dedicated node (see the setup page) until the owner needs to pick ports.
 */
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
  const funnelAllowed = FUNNEL_CAPABILITIES.some((capability) =>
    (capMap !== null && typeof capMap === "object" && capability in capMap) || capabilities.includes(capability));
  return { dnsName, funnelAllowed };
}

/** Whether this Tailscale way in can start now. */
export async function tailscaleAvailability(tailscalePath: string, wayIn: TailscaleWayIn): Promise<WayInAvailability> {
  const node = await tailscaleNode(tailscalePath);
  if ("reason" in node) return { available: false, reason: node.reason };
  if (wayIn === "funnel" && !node.funnelAllowed) {
    return { available: false, reason: "Funnel is not allowed for this node in the tailnet policy." };
  }
  return { available: true, reason: null };
}

/**
 * Point `tailscale serve` or `tailscale funnel` at a Unix socket target, in
 * the background. Never runs `tailscale up` or changes login state.
 */
export async function startTailscaleWayIn(options: {
  tailscalePath: string;
  wayIn: TailscaleWayIn;
  /** `unix:<path>` of the way-in socket. */
  target: string;
}): Promise<TunnelHandle> {
  const { tailscalePath, wayIn, target } = options;
  if (!target.startsWith("unix:/")) throw new Error("Tailscale needs a Unix socket target.");
  const node = await tailscaleNode(tailscalePath);
  if ("reason" in node) throw new Error(node.reason);
  if (wayIn === "funnel" && !node.funnelAllowed) throw new Error("Funnel is not allowed for this node in the tailnet policy.");
  const port = TAILSCALE_PORTS[wayIn];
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
      stopped ??= runTailscale(tailscalePath, [wayIn, `--https=${port}`, "off"]).then(
        () => undefined,
        () => undefined,
      );
      return stopped;
    },
  };
}
