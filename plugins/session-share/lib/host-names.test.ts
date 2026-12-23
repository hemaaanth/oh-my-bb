import { describe, expect, it } from "vitest";
import {
  bbLocalPorts, connectSharePort, isIpLiteral, isLoopbackHost, localPort, normalizedOrigin, normalizeHostname, sameServer,
} from "./host-names";

// Pinpoint and Session Share keep identical copies of host-names.ts and of this test.
const LOOPBACK_URL_HOSTS = [
  "localhost", "LOCALHOST", "localhost.", "localhost..", "app.localhost", "app.localhost.",
  "localhost.localdomain", "localhost6", "localhost6.localdomain6", "ip6-localhost", "ip6-loopback", "ip6-loopback.",
  "127.0.0.1", "127.0.0.2", "127.255.255.254", "0.0.0.0", "0.1.2.3",
  "[::1]", "[::]", "[::ffff:7f00:1]", "[::ffff:127.0.0.1]", "[::ffff:0:0]", "[::7f00:2]",
  "[::ffff:0:7f00:1]", "[64:ff9b::7f00:1]", "[64:ff9b:1::7f00:1]", "[64:ff9b:1:abcd::7f00:1]",
];
const RESOLVER_LOOPBACK = ["127.0.0.1", "::1", "::", "::ffff:127.0.0.1", "::ffff:0:7f00:1", "64:ff9b:1::7f00:1", "::1%lo"];
const NOT_LOOPBACK = [
  "example.test", "localhost.example.test", "mylocalhost", "192.168.1.20", "10.0.0.1", "128.0.0.1",
  "[2001:db8::1]", "[::ffff:c0a8:114]", "[64:ff9b::c0a8:114]", "[100::1]", "2001:db8::1", "[64:ff9a::7f00:1]",
];
// 127.0.0.1 embedded per RFC 6052 §2.2 for each NAT64 prefix length (u = bits 64..71 stay zero).
const NAT64_LOOPBACK_BY_PREFIX: Array<[string, string]> = [
  ["/32", "64:ff9b:7f00:1::"],
  ["/40", "64:ff9b:7f:0:1::"],
  ["/48", "64:ff9b:1:7f00:0:100::"],
  ["/56", "64:ff9b:1:7f:0:1::"],
  ["/64", "64:ff9b:1:0:7f:0:100:0"],
  ["/96 local-use", "64:ff9b:1::7f00:1"],
  ["/96 well-known", "64:ff9b::7f00:1"],
];
// A public IPv4 address in the same layouts. Only the well-known /96 is decoded; the rest fail closed.
const NAT64_PUBLIC_BY_PREFIX: Array<[string, string, boolean]> = [
  ["/32", "64:ff9b:808:808::", true],
  ["/40", "64:ff9b:8:808:8::", true],
  ["/48", "64:ff9b:1:808:8:800::", true],
  ["/56", "64:ff9b:1:8:8:808::", true],
  ["/64", "64:ff9b:1:0:8:808:800:0", true],
  ["/96 local-use", "64:ff9b:1::808:808", true],
  ["/96 well-known", "64:ff9b::808:808", false],
];

describe("host names", () => {
  it("normalizes case and trailing dots once", () => {
    expect(normalizeHostname("Owner--38886.GetBB.app..")).toBe("owner--38886.getbb.app");
    expect(normalizedOrigin(new URL("https://BB.example.test./x"))).toBe("https://bb.example.test:443");
    expect(normalizedOrigin(new URL("http://bb.example.test:80"))).toBe("http://bb.example.test:80");
  });

  it.each(LOOPBACK_URL_HOSTS)("treats URL host %s as this machine", (host) => {
    expect(isLoopbackHost(host)).toBe(true);
    expect(isLoopbackHost(new URL(`http://${host}:38886`).hostname)).toBe(true);
  });

  it.each(RESOLVER_LOOPBACK)("treats resolver address %s as this machine", (address) => {
    expect(isLoopbackHost(address)).toBe(true);
  });

  it.each(NOT_LOOPBACK)("treats %s as another machine", (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });

  it("reads BB Connect share ports, with trailing dots", () => {
    expect(connectSharePort("owner--38886.getbb.app")).toBe("38886");
    expect(connectSharePort("owner--38886.getbb.app.")).toBe("38886");
    expect(connectSharePort("Owner--5173.GETBB.APP")).toBe("5173");
    expect(connectSharePort("owner--70000.getbb.app")).toBeNull();
    expect(connectSharePort("owner--38886.getbb.app.example.test")).toBeNull();
  });

  it("tells IP literals from names", () => {
    for (const literal of ["127.0.0.1", "[::1]", "::1", "[64:ff9b:1::7f00:1]", "fe80::1%eth0"]) expect(isIpLiteral(literal), literal).toBe(true);
    for (const name of ["localhost", "example.test", "localhost6"]) expect(isIpLiteral(name), name).toBe(false);
  });

  it.each(NAT64_LOOPBACK_BY_PREFIX)("treats NAT64 %s loopback %s as this machine", (_prefix, address) => {
    expect(isLoopbackHost(address)).toBe(true);
    expect(isLoopbackHost(new URL(`http://[${address}]:38886`).hostname)).toBe(true);
  });

  it.each(NAT64_PUBLIC_BY_PREFIX)("fails closed on NAT64 %s %s unless it is the well-known /96", (_prefix, address, local) => {
    expect(isLoopbackHost(address)).toBe(local);
  });

  it("treats one host on http and https as one server", () => {
    const bb = new URL("https://bb.example.test");
    expect(sameServer(new URL("http://bb.example.test/"), bb)).toBe(true);
    expect(sameServer(new URL("http://BB.example.test.:443/"), bb)).toBe(true);
    expect(sameServer(new URL("https://bb.example.test:443/"), bb)).toBe(true);
    expect(sameServer(new URL("http://bb.example.test:8080/"), bb)).toBe(false);
    expect(sameServer(new URL("https://other.example.test/"), bb)).toBe(false);
    expect(sameServer(new URL("http://bb.example.test:4000/"), new URL("https://bb.example.test:4000"))).toBe(true);
  });

  it("collects BB's local ports from loopback and Connect URLs only", () => {
    expect(localPort(new URL("http://127.0.0.1:38886"))).toBe("38886");
    expect(localPort(new URL("https://owner--5173.getbb.app"))).toBe("5173");
    expect(localPort(new URL("https://bb.example.test"))).toBeNull();
    expect([...bbLocalPorts(["http://127.0.0.1:38886", "http://localhost:4000", "https://owner--5173.getbb.app", "https://bb.example.test"])])
      .toEqual(["38886", "4000", "5173"]);
  });
});
