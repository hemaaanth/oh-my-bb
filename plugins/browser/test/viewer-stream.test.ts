import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { registerViewer } from "../src/viewer.js";

const dispose: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of dispose.splice(0)) await fn(); });
const origin = "https://app.example";
type Call = { method: string; input: unknown; hostId: string; signal?: AbortSignal };

function setup(inputGate?: () => Promise<void>) {
  const inputs: string[][] = [];
  const fake = createFakePluginHost({
    pluginId: "browser", appUrl: origin, experimental_hostEntry: true,
    experimental_callHostRpc: async (call: Call) => {
      if (call.method === "browserViewerStream") return new Promise((_, reject) =>
        call.signal?.addEventListener("abort", () => reject(Error("aborted"))));
      if (call.method === "browserViewerStreamInput") {
        inputs.push((call.input as { lines: string[] }).lines);
        await inputGate?.();
        return { ok: true };
      }
      throw Error("unexpected " + call.method);
    },
  });
  dispose.push(() => fake.harness.lifecycle.dispose());
  const viewer = registerViewer(fake.bb, async () => JSON.stringify({ state: "disconnected", url: null }));
  const open = async (token: string, from = origin) => {
    const session = await fake.harness.behavior.experimental_openWebSocket("/viewer-stream", { headers: { origin: from } });
    await session.receive(JSON.stringify({ type: "hello", token }));
    return session;
  };
  const streamCall = () => fake.harness.experimental_hostRpcCalls.find(call => call.method === "browserViewerStream") as Call | undefined;
  const emit = (hostId: string, line: string) =>
    fake.harness.behavior.experimental_emitHostSignal(hostId, "viewerStream", { streamId: (streamCall()!.input as { streamId: string }).streamId, line });
  const messages = (session: { sent: ReadonlyArray<string | Uint8Array> }) => session.sent.map(item => JSON.parse(String(item)));
  return { fake, viewer, open, streamCall, emit, messages, inputs };
}
const frame = (n: number) => JSON.stringify({ type: "frame", n });

it("refuses a viewer socket without a valid grant, origin or local stream", async () => {
  const { viewer, open, streamCall, messages } = setup();
  const grant = await viewer.issue("thr_a", "host_a", false);
  for (const session of [await open("bad-token"), await open(grant.token, "https://evil.example")]) {
    expect(messages(session)).toEqual([{ type: "closed", reason: "Viewer expired" }]);
    expect(session.closeCalls).toHaveLength(1);
  }
  const relay = await viewer.issue("thr_r", "host_a", false, async () => null);
  expect(relay.stream).toBe(false);
  expect(messages(await open(relay.token))).toEqual([{ type: "closed", reason: "Live stream unavailable" }]);
  expect(streamCall()).toBeUndefined();
});

it("streams only the newest frame while the panel draws older ones", async () => {
  const { viewer, open, streamCall, emit, messages } = setup();
  const grant = await viewer.issue("thr_a", "host_a", false);
  expect(grant.stream).toBe(true);
  const session = await open(grant.token);
  expect(streamCall()).toMatchObject({ hostId: "host_a", input: { threadId: "thr_a" } });
  await emit("host_other", frame(0));
  for (const n of [1, 2, 3, 4]) await emit("host_a", frame(n));
  await emit("host_a", JSON.stringify({ type: "meta", url: "https://x.example" }));
  expect(messages(session).map(m => m.n ?? m.type)).toEqual([1, 2, "meta"]);
  await session.receive(JSON.stringify({ type: "ack" }));
  expect(messages(session).map(m => m.n ?? m.type)).toEqual([1, 2, "meta", 4]);
  await session.receive(JSON.stringify({ type: "ack" }));
  expect(session.sent).toHaveLength(4);
  await viewer.revoke("thr_a");
  expect(messages(session).at(-1)).toEqual({ type: "closed", reason: "Viewer expired" });
  expect(streamCall()!.signal!.aborted).toBe(true);
});

it("sends input to the host in order, in batches, one call at a time", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { viewer, open, inputs, messages } = setup(() => inputs.length === 1 ? gate : Promise.resolve());
  const session = await open((await viewer.issue("thr_a", "host_a", false)).token);
  const key = (key: string, seq: number) => JSON.stringify({ type: "input", seq, action: { type: "key", key, document: "doc", current: "cur" } });
  await session.receive(key("a", 1));
  await vi.waitFor(() => expect(inputs).toHaveLength(1));
  await session.receive(key("b", 2));
  await session.receive(JSON.stringify({ type: "resize", width: 800, height: 600 }));
  expect(inputs).toHaveLength(1);
  release();
  await vi.waitFor(() => expect(inputs).toHaveLength(2));
  expect(inputs.flat().map(line => JSON.parse(line).seq ?? JSON.parse(line).type)).toEqual([1, 2, "resize"]);
  await session.receive(JSON.stringify({ type: "input", seq: 3, action: { type: "frame" } }));
  expect(messages(session).at(-1)).toEqual({ type: "closed", reason: "Invalid input" });
});

it("lets a read-only viewer resize but not control the page", async () => {
  const { viewer, open, streamCall, messages, inputs } = setup();
  const session = await open((await viewer.issue("thr_a", "host_a", true)).token);
  await session.receive(JSON.stringify({ type: "resize", width: 640, height: 480 }));
  await vi.waitFor(() => expect(inputs).toHaveLength(1));
  await session.receive(JSON.stringify({ type: "input", seq: 1, action: { type: "key", key: "a", document: "doc", current: "cur" } }));
  expect(messages(session).at(-1)).toEqual({ type: "closed", reason: "No control of this page" });
  expect(inputs).toHaveLength(1);
  expect(streamCall()!.signal!.aborted).toBe(true);
});

it("stops the host stream when the panel closes", async () => {
  const { viewer, open, streamCall } = setup();
  const session = await open((await viewer.issue("thr_a", "host_a", false)).token);
  await session.close();
  expect(streamCall()!.signal!.aborted).toBe(true);
});
