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
const { assertResolvesAwayFromBb, GUEST_PASS_ISSUE_MAX_WAIT_MS, GUEST_PASS_TTL_MS } = await import("./lib/guest-pass");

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
  return harness.behavior.callRpc("issueGuestPass", { threadId: "thread-dns", previewOrigin, deadline: Date.now() + 30_000 }, sessionShare);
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

describe("guest pass deadline", () => {
  async function pinpointHost() {
    const { bb, harness } = createFakePluginHost({
      pluginId: "pinpoint", appUrl: "https://bb.example.test", settings: { autoDispatch: false, relayMode: "thread" },
      sdk: { threads: { get: async () => ({ projectId: "project-test", environmentId: null }), send: async () => ({}) } },
    });
    await plugin(bb);
    disposals.push(() => harness.lifecycle.dispose());
    return (method: string, input: unknown) => harness.behavior.callRpc(method, input, sessionShare);
  }
  // Holds the next DNS lookup until `release` runs.
  function holdLookup() {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
    lookup.mockImplementationOnce(async (hostname: string) => {
      markStarted();
      await gate;
      return (answers.get(hostname) as string[]).map((address) => ({ address, family: 4 }));
    });
    return { started, release };
  }

  it("refuses a request after its deadline or with a deadline too far ahead, and caps the expiry", async () => {
    const call = await pinpointHost();
    const origin = "http://dev.example.test:5173";
    await expect(call("issueGuestPass", { threadId: "thread-deadline", previewOrigin: origin }), "no deadline").rejects.toThrow();
    await expect(call("issueGuestPass", { threadId: "thread-deadline", previewOrigin: origin, deadline: Date.now() - 1 }))
      .rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("after its deadline") });
    await expect(call("issueGuestPass", { threadId: "thread-deadline", previewOrigin: origin, deadline: Date.now() + GUEST_PASS_ISSUE_MAX_WAIT_MS + 5_000 }))
      .rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("too far ahead") });
    const deadline = Date.now() + 30_000;
    const issued = rpcContract.issueGuestPass.output.parse(await call("issueGuestPass", { threadId: "thread-deadline", previewOrigin: origin, deadline }));
    expect(issued.expiresAt).toBeLessThanOrEqual(deadline + GUEST_PASS_TTL_MS);
  });

  it("refuses a renewal whose deadline passes while it waits for DNS", async () => {
    const call = await pinpointHost();
    const origin = "http://slow.example.test:38886";
    answers.set("slow.example.test", ["203.0.113.9"]);
    const first = rpcContract.issueGuestPass.output.parse(await call("issueGuestPass", { threadId: "thread-deadline", previewOrigin: origin, deadline: Date.now() + 30_000 }));
    const { started, release } = holdLookup();
    const renewal = call("issueGuestPass", { threadId: "thread-deadline", previewOrigin: origin, reviewRef: first.reviewRef, deadline: Date.now() + 100 });
    await started;
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await expect(renewal).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("after its deadline") });
  });

  it("refuses a renewal that was in flight when the review was revoked", async () => {
    const call = await pinpointHost();
    const origin = "http://slow.example.test:38886";
    answers.set("slow.example.test", ["203.0.113.9"]);
    const first = rpcContract.issueGuestPass.output.parse(await call("issueGuestPass", { threadId: "thread-deadline", previewOrigin: origin, deadline: Date.now() + 30_000 }));
    const { started, release } = holdLookup();
    // Session Share stops the share while this renewal waits for DNS.
    const renewal = call("issueGuestPass", { threadId: "thread-deadline", previewOrigin: origin, reviewRef: first.reviewRef, deadline: Date.now() + 30_000 });
    await started;
    await call("revokeGuestPass", { reviewRef: first.reviewRef });
    release();
    await expect(renewal).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("revoked") });
  });

  it("keeps a revoke that lands before the first issue, so that issue is refused", async () => {
    const call = await pinpointHost();
    const reviewRef = `review_${"ab".repeat(32)}`;
    await call("revokeGuestPass", { reviewRef });
    await expect(call("issueGuestPass", { threadId: "thread-deadline", previewOrigin: "http://dev.example.test:5173", reviewRef, deadline: Date.now() + 30_000 }))
      .rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("revoked") });
  });
});
