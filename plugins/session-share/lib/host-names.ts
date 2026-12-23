/**
 * One rule for "this machine" host names. Pinpoint and Session Share each keep
 * an identical copy of this file (lib/host-names.ts), because packages never
 * import each other. Change both copies together; both test suites walk the
 * same alias list.
 */

/** Names that hosts files commonly map to this machine. Resolvers differ, so they are listed here too. */
const LOCAL_NAMES = new Set([
  "localhost", "localhost.localdomain", "localhost6", "localhost6.localdomain6",
  "ip6-localhost", "ip6-loopback",
]);

/** Lowercase, and strip every trailing dot: `Example.TEST..` and `example.test` are one host. */
export function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

/** The origin of `url` with a normalized host and an explicit port. */
export function normalizedOrigin(url: URL): string {
  return `${url.protocol}//${normalizeHostname(url.hostname)}:${effectivePort(url)}`;
}

/** The port a URL connects to. */
export function effectivePort(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

/** IPv6 text (no brackets, no zone) as eight 16-bit groups, or null. Accepts a dotted IPv4 tail. */
function ipv6Groups(text: string): number[] | null {
  let source = text;
  const dotted = source.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const octets = dotted.slice(2, 6).map(Number);
    if (octets.some((octet) => octet > 255)) return null;
    const [a, b, c, d] = octets as [number, number, number, number];
    source = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail, extra] = source.split("::");
  if (extra !== undefined) return null;
  const parse = (part: string | undefined) => (part ? part.split(":") : []).map((group) => {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return Number.NaN;
    return Number.parseInt(group, 16);
  });
  const left = parse(head);
  const right = parse(tail);
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array<number>(tail === undefined ? 0 : missing).fill(0), ...right];
  return groups.some(Number.isNaN) ? null : groups;
}

/** True when an IPv4 first octet names this machine: 127.0.0.0/8 or 0.0.0.0/8. */
const localFirstOctet = (octet: number) => octet === 127 || octet === 0;

/** True for a literal IPv4 or IPv6 address, with or without URL brackets. */
export function isIpLiteral(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return bare.includes(":") && ipv6Groups(bare.replace(/%.*$/, "")) !== null;
}

/**
 * True for every name of this machine: the names above, *.localhost,
 * 127.0.0.0/8, 0.0.0.0/8, [::], [::1], and IPv4-mapped (::ffff:0:0/96),
 * IPv4-compatible (::/96), SIIT (::ffff:0:0:0/96) and NAT64 well-known
 * (64:ff9b::/96) forms of those. NAT64 fails closed: RFC 6052 §2.2 puts the
 * IPv4 address in different bits for /32, /40, /48, /56 and /64 prefixes, so
 * every other address in 64:ff9b::/32, including all of local-use NAT64
 * (64:ff9b:1::/48), counts as possibly this machine.
 * Takes a URL hostname (IPv6 in brackets) or a resolver address (no brackets).
 * WHATWG URL parsing already folds decimal, octal and hex IPv4.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (LOCAL_NAMES.has(host) || host.endsWith(".localhost")) return true;
  const ipv4 = host.match(/^(\d+)\.\d+\.\d+\.\d+$/);
  if (ipv4) return localFirstOctet(Number(ipv4[1]));
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!bare.includes(":")) return false;
  const groups = ipv6Groups(bare.replace(/%.*$/, ""));
  if (!groups) return false;
  const [a, b, c, d, e, f, g, h] = groups as [number, number, number, number, number, number, number, number];
  const zeroPrefix = a === 0 && b === 0 && c === 0 && d === 0;
  if (zeroPrefix && e === 0 && f === 0 && g === 0 && (h === 0 || h === 1)) return true;
  if (a === 0x64 && b === 0xff9b) {
    const wellKnown = c === 0 && d === 0 && e === 0 && f === 0;
    // Any other NAT64 layout may hide 127.0.0.0/8 in other bits. Fail closed.
    return !wellKnown || localFirstOctet(g >> 8);
  }
  const embeds =
    (zeroPrefix && e === 0 && (f === 0 || f === 0xffff)) || // IPv4-compatible, IPv4-mapped
    (zeroPrefix && e === 0xffff && f === 0); // SIIT
  return embeds && localFirstOctet(g >> 8);
}

/** True when two URLs reach the same server: one host and one port, on http or https. */
export function sameServer(left: URL, right: URL): boolean {
  if (normalizeHostname(left.hostname) !== normalizeHostname(right.hostname)) return false;
  // `http://bb` and `https://bb` are one server to a guest: the scheme is not a boundary.
  return effectivePort(left) === effectivePort(right) || (left.port === "" && right.port === "");
}

/** BB Connect share names: `<owner>--<port>.getbb.app`. Returns the shared local port, or null. */
export function connectSharePort(hostname: string): string | null {
  const port = normalizeHostname(hostname).match(/^[a-z0-9-]+--([1-9]\d{0,4})\.getbb\.app$/)?.[1];
  return port && Number(port) <= 65_535 ? port : null;
}

/** The local port a URL reaches on this machine, or null when it is not a loopback name or a BB Connect share. */
export function localPort(url: URL): string | null {
  const connectPort = connectSharePort(url.hostname);
  if (connectPort) return connectPort;
  if (!isLoopbackHost(url.hostname)) return null;
  return effectivePort(url);
}

/** BB's local ports: the port of every BB URL that is a loopback name or a BB Connect share. */
export function bbLocalPorts(bbUrls: readonly string[]): Set<string> {
  const ports = new Set<string>();
  for (const value of bbUrls) {
    const port = localPort(new URL(value));
    if (port !== null) ports.add(port);
  }
  return ports;
}
