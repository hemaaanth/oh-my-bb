import { describe, expect, it } from "vitest";
import { connectSharePort, isIpLiteral, isLoopbackHost, normalizedOrigin, normalizeHostname } from "./host-names";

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
  "[2001:db8::1]", "[::ffff:c0a8:114]", "[64:ff9b::c0a8:114]", "[64:ff9b:1::c0a8:114]", "[100::1]", "2001:db8::1",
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
});
