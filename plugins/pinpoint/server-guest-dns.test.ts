import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

// Stub DNS for the whole file, so no test here makes a real lookup.
const answers = new Map<string, string[] | Error>();
const lookup = vi.fn(async (hostname: string) => {
  const answer = answers.get(hostname);
  if (!answer) throw Object.assign(new Error(`synthetic ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
  if (answer instanceof Error) throw answer;
  return answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
});
vi.mock("node:dns/promises", () => ({ lookup, default: { lookup } }));

const { default: plugin, rpcContract } = await import("./server");
const { assertResolvesAwayFromBb } = await import("./lib/guest-pass");

const sessionShare = { experimental_caller: { kind: "plugin", pluginId: "session-share" } } as const;
const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  answers.clear();
  lookup.mockClear();
  for (const dispose of disposals.splice(0)) await dispose();
});

async function issue(previewOrigin: string) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "pinpoint", appUrl: "https://bb.example.test", settings: { autoDispatch: false, relayMode: "thread" },
    sdk: { threads: { get: async () => ({ projectId: "project-test", environmentId: null }), send: async () => ({}) } },
  });
  await plugin(bb);
  disposals.push(() => harness.lifecycle.dispose());
  return harness.behavior.callRpc("issueGuestPass", { threadId: "thread-dns", previewOrigin }, sessionShare);
}

describe("guest pass DNS boundary", () => {
  it("refuses a DNS name that resolves to loopback or unspecified on BB's port", async () => {
    const cases: Array<[string, string[]]> = [
      ["rebind-v4.example.test", ["127.0.0.1"]],
      ["rebind-v6.example.test", ["::1"]],
      ["rebind-any.example.test", ["0.0.0.0"]],
      ["rebind-any6.example.test", ["::"]],
      ["rebind-mapped.example.test", ["::ffff:127.0.0.1"]],
      ["rebind-nat64.example.test", ["64:ff9b:1::7f00:1"]],
      // RFC 6052 /56 layout: 127.0.0.1 sits in other bits. Local-use NAT64 fails closed.
      ["rebind-nat64-56.example.test", ["64:ff9b:1:7f:0:1::"]],
      ["rebind-nat64-local.example.test", ["64:ff9b:1::808:808"]],
      // One loopback answer among public ones is enough: the client may pick it.
      ["rebind-mixed.example.test", ["203.0.113.7", "127.0.0.1"]],
      ["rebind-empty.example.test", []],
    ];
    for (const [hostname, addresses] of cases) {
      answers.set(hostname, addresses);
      await expect(issue(`http://${hostname}:38886`), hostname).rejects.toMatchObject({ code: "forbidden" });
    }
    // Lookup failure on BB's port fails closed.
    await expect(issue("http://unresolvable.example.test:38886")).rejects.toMatchObject({ code: "forbidden" });
    expect(lookup).toHaveBeenCalledWith("rebind-v4.example.test", expect.objectContaining({ all: true }));
  });

  it("resolves the normalized name, so a trailing dot cannot dodge the lookup", async () => {
    answers.set("rebind.example.test", ["127.0.0.1"]);
    await expect(issue("http://rebind.example.test.:38886")).rejects.toMatchObject({ code: "forbidden" });
    expect(lookup).toHaveBeenCalledWith("rebind.example.test", expect.anything());
  });

  it("allows a name that resolves away from this machine, and skips DNS on other ports", async () => {
    answers.set("lan-preview.example.test", ["192.168.1.20", "2001:db8::20"]);
    await expect(issue("http://lan-preview.example.test:38886")).resolves.toMatchObject({ reviewRef: expect.any(String) });
    // A loopback answer on a port that is not BB's cannot reach BB.
    answers.set("dev.example.test", ["127.0.0.1"]);
    await expect(issue("http://dev.example.test:5173")).resolves.toMatchObject({ reviewRef: expect.any(String) });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(rpcContract.issueGuestPass).toBeTruthy();
  });

  it("checks a loopback app URL port with an injected resolver", async () => {
    const bb = ["http://127.0.0.1:38886", "http://localhost:4000"];
    const resolver = vi.fn(async (hostname: string) => (hostname === "alias.example.test" ? ["::1"] : ["198.51.100.4"]));
    await expect(assertResolvesAwayFromBb("http://alias.example.test:4000", bb, resolver)).rejects.toMatchObject({ code: "forbidden" });
    await expect(assertResolvesAwayFromBb("http://public.example.test:4000", bb, resolver)).resolves.toBeUndefined();
    await expect(assertResolvesAwayFromBb("http://alias.example.test:4001", bb, resolver)).resolves.toBeUndefined();
    expect(resolver).toHaveBeenCalledTimes(2);
  });

  it("refuses BB's own host on the other scheme", async () => {
    // BB is https://bb.example.test. The same host over http is still BB.
    for (const origin of ["http://bb.example.test", "http://bb.example.test.", "http://bb.example.test:443"]) {
      await expect(issue(origin), origin).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("BB origin") });
    }
    await expect(issue("http://bb.example.test:8080")).resolves.toMatchObject({ reviewRef: expect.any(String) });
    expect(lookup).not.toHaveBeenCalled();
  });
});
