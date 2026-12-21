import { createFakePluginHost, makeThreadResponse, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { registerBrowserHandoff } from "../src/browser-handoff.js";

const dispose: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const fn of dispose.splice(0)) await fn(); });
function setup(kind: "page" | "workspace" | "desktop" = "page", sandbox = false) {
  const thread = makeThreadResponse({ id: "thr_browser", environmentId: "env_browser" }), threadId = thread.id;
  const host = makeHostResponse({ id: "host_browser", name: "My desktop", machineProviderId: sandbox ? "sandbox-daytona" : null, status: "connected", lifecycle: { phase: "active", suspendedAt: null, message: null, pendingLog: "", teardown: null } });
  let failure = "", running = false;
  const actions: string[] = [];
  const fake = createFakePluginHost({
    pluginId: "browser", loopbackBaseUrl: "http://127.0.0.1:38886", experimental_hostEntry: true, sdk: {
      threads: { get: async () => thread }, environments: { get: async () => ({ hostId: host.id }) }, hosts: { get: async () => host },
    }, experimental_callHostRpc: async ({ method, input }) => {
      expect((input as { threadId: string; }).threadId).toBe(threadId);
      if (method === "browserViewTarget" && failure === "Old host") throw Error(failure);
      if (method === "browserViewTarget") return kind === "desktop" ? { kind, target: { display: ":200", authority: "/private", owner: { pid: 42, start: "1" }, displayOwner: { pid: 43, start: "2" } } } : { kind: "page" };
      const { action } = input as { action: string; };
      expect(running).toBe(false);
      actions.push(action);
      return { ok: !failure, error: failure, ...(action === "pause" ? { placement: kind === "workspace" ? "desktop" : "private", workspace: "8" } : {}) };
    }
  });
  const { harness } = fake;
  const services = {
    hold: vi.fn(), release: vi.fn(),
    openDesktop: vi.fn(async () => { if (failure === "Disabled") return null; running = true; return { url: "https://viewer.example/#grant", expires: Date.now() + 60_000 }; }),
    closeDesktop: vi.fn(async () => { running = false; }),
  };
  dispose.push(() => harness.lifecycle.dispose());
  registerBrowserHandoff(fake.bb, services, async () => JSON.stringify({ state: "disconnected" }));
  const start = () => harness.behavior.callAgentTool("browser_handoff", { reason: "login", instructions: "Sign in to ZipHQ at https://vendor.zip.com. Check your account." }, { threadId });
  const live = () => harness.behavior.callAgentTool("browser_live", { action: "open" }, { threadId });
  const rpc = (method: string, input: object = {}) => harness.behavior.callRpc(method, { threadId, ...input });
  const view = async () => await rpc("getBrowserView") as { kind: string; generation: string; };
  async function request() {
    const result = start();
    await vi.waitFor(() => expect(harness.pendingInteractions).toHaveLength(1));
    const item = harness.pendingInteractions[0]!;
    return { item, result, generation: (await view()).generation, answer: (value: unknown) => harness.behavior.submitInteraction(item.id, value as never) };
  }
  return { thread, host, harness, services, actions, live, start, view, rpc, request, fail: (message: string) => failure = message };
}
it("keeps the action in BB, holds the session while idle and resumes after the answer", async () => {
  const { request, harness, thread, actions, services, view } = setup();
  const { item, result, answer, generation } = await request();
  expect(item).toMatchObject({ threadId: thread.id, rendererId: "browser-handoff", title: "Sign in to ZipHQ", payload: { generation, reason: "login" } });
  expect(item.payload).not.toHaveProperty("viewerUrl");
  await harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Waiting" });
  expect(actions).toEqual(["pause"]); expect(services.release).not.toHaveBeenCalled();
  answer({ done: true }); expect(await result).toContain("fresh bb-browser snapshot");
  expect(actions).toEqual(["pause", "resume"]); expect(await view()).toEqual({ kind: "closed" });
  expect(services.release).toHaveBeenCalledOnce();
});
it.each([{ done: false }, { reply: " " }, { reply: "x".repeat(4001) }])("discards owned windows on cancellation or invalid answer %#", async value => {
  const { request, actions } = setup();
  const { answer, result } = await request(); answer(value); expect(await result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("cancelled") }] });
  expect(actions).toEqual(["pause", "discard"]);
});
it("preserves the browser when Reply gives new directions", async () => {
  const { request, actions } = setup(), { answer, result } = await request();
  answer({ reply: "Try the other account" }); expect(await result).toContain("not confirmed complete");
  expect(actions).toEqual(["pause", "resume"]);
});
it("keeps the workspace page accessible without streaming the desktop and cleans up a failed pause", async () => {
  const { request, actions, start, fail, rpc, services } = setup("workspace");
  const { answer, result, item, generation } = await request();
  expect(item.payload).toMatchObject({ workspace: "8 on My desktop" });
  expect(await rpc("connectBrowserView", { generation, connection: crypto.randomUUID(), control: true })).toMatchObject({ kind: "page" });
  expect(services.openDesktop).not.toHaveBeenCalled();
  answer({ done: true }); await result;
  fail("No running browser");
  await expect(start()).rejects.toThrow("No running browser");
  expect(actions).toEqual(["pause", "resume", "pause", "discard"]);
});
it("shows the page panel on a shared private profile without a desktop grant", async () => {
  const { request, rpc, services, start, actions } = setup(), { result, answer, generation, item } = await request();
  expect(item.payload).not.toHaveProperty("viewerNotice");
  await expect(start()).rejects.toThrow("already has");
  const connection = crypto.randomUUID();
  const grant = await rpc("connectBrowserView", { generation, connection, control: true });
  expect(grant).toMatchObject({ kind: "page", control: true, token: expect.any(String) });
  expect(services.openDesktop).not.toHaveBeenCalled();
  await expect(rpc("connectBrowserView", { generation: crypto.randomUUID(), connection, control: true })).rejects.toThrow("expired");
  await rpc("returnBrowserControl", { generation, connection });
  expect(actions).toEqual(["pause"]); answer({ done: true }); await result;
  expect(actions).toEqual(["pause", "resume"]);
});
it("never pauses or posts an unreachable request on a host without a viewer", async () => {
  const { start, harness, fail, actions, services } = setup();
  fail("Old host");
  await expect(start()).rejects.toThrow("Old host");
  expect(harness.pendingInteractions).toHaveLength(0); expect(actions).toEqual([]);
  expect(services.hold).toHaveBeenCalledOnce(); expect(services.release).toHaveBeenCalledOnce();
});
it("keeps a working page grant when the Sandboxes integration is disabled", async () => {
  const { request, rpc, fail, services } = setup("desktop");
  const { result, answer, generation } = await request();
  fail("Disabled");
  const input = { generation, connection: crypto.randomUUID(), control: true };
  expect(await rpc("connectBrowserView", input)).toMatchObject({ kind: "page", control: true });
  expect(services.openDesktop).toHaveBeenCalledOnce();
  fail(""); answer({ done: true }); await result;
});
it.each(["http://127.0.0.1:38886", "https://owner.getbb.app", "http://127.0.0.1:40000", undefined])("asks for a local stream only on this BB loopback origin (%s)", async origin => {
  const { rpc, live, services, view } = setup("desktop");
  await live();
  await rpc("connectBrowserView", { generation: (await view()).generation, connection: crypto.randomUUID(), control: false, origin });
  expect(services.openDesktop).toHaveBeenCalledWith("thr_browser", expect.anything(), true, origin === "http://127.0.0.1:38886");
});
it("ignores delayed close and disconnect from watch after handoff", async () => {
  const { rpc, live, request, services, view } = setup("desktop", true);
  await live(); const watch = { generation: (await view()).generation, connection: crypto.randomUUID() };
  expect(await rpc("connectBrowserView", { ...watch, control: false })).toMatchObject({ kind: "desktop", control: false });
  const { generation, answer, result } = await request(), lease = { generation, connection: crypto.randomUUID() };
  const grant = await rpc("connectBrowserView", { ...lease, control: true }) as { expires: number; };
  expect(grant.expires - Date.now()).toBeLessThanOrEqual(60000);
  const count = services.closeDesktop.mock.calls.length;
  await rpc("closeBrowserView", { generation: watch.generation });
  await rpc("closeBrowserView"); await rpc("disconnectBrowserView", watch);
  expect(services.closeDesktop).toHaveBeenCalledTimes(count);
  expect(await rpc("connectBrowserView", { generation, connection: crypto.randomUUID(), control: false })).toEqual({ kind: "elsewhere" });
  expect(await view()).toMatchObject({ kind: "handoff" });
  answer({ done: true }); await result; expect(await view()).toMatchObject({ kind: "watch" });
});
it("manual takeover drains automation. Only the current owner can hand back", async () => {
  const { live, rpc, actions, view } = setup();
  await live(); const { generation } = await view();
  const a = { generation, connection: crypto.randomUUID() }, b = { generation, connection: crypto.randomUUID() };
  await rpc("connectBrowserView", { ...a, control: true });
  await rpc("connectBrowserView", { ...b, control: true });
  await expect(rpc("returnBrowserControl", a)).rejects.toThrow("no longer");
  expect(actions).toEqual(["pause"]);
  await rpc("returnBrowserControl", b);
  expect(actions).toEqual(["pause", "resume"]); expect((await view()).generation).not.toBe(generation);
});
it("stays on the working page after a blocked desktop, including across handback", async () => {
  const { request, rpc, actions, services, live, view } = setup("desktop");
  await live();
  const { generation, answer, result } = await request(), previous = crypto.randomUUID();
  await rpc("connectBrowserView", { generation, control: true, connection: previous });
  const next = await rpc("connectBrowserView", { generation, connection: crypto.randomUUID(), control: true, previous, pageOnly: true });
  expect(next).toMatchObject({ kind: "page" }); expect(actions).toEqual(["pause"]);
  expect(services.openDesktop).toHaveBeenCalledOnce(); answer({ done: true }); await result;
  const watch = await view();
  expect(await rpc("connectBrowserView", { generation: watch.generation, connection: crypto.randomUUID(), control: false })).toMatchObject({ kind: "page" });
  expect(services.openDesktop).toHaveBeenCalledOnce();
  await rpc("closeBrowserView", { generation: watch.generation });
  await live();
  expect(await rpc("connectBrowserView", { generation: (await view()).generation, connection: crypto.randomUUID(), control: false })).toMatchObject({ kind: "desktop" });
});
it.each([false, true])("bounds the pause without confusing it with viewer expiry (sandbox %s)", async sandbox => {
  vi.useFakeTimers(); const { request, harness, actions } = setup("page", sandbox), { result, item } = await request();
  expect(item.timeoutMs).toBe((sandbox ? 1 : 24) * 3600000);
  await vi.advanceTimersByTimeAsync(16 * 60_000); expect(harness.pendingInteractions).toHaveLength(1);
  await vi.advanceTimersByTimeAsync((sandbox ? 1 : 24) * 3600000);
  expect(await result).toContain("expired"); expect(actions).toEqual(["pause", "discard"]);
});
it("closes an expired watch without waking a disconnected host", async () => {
  vi.useFakeTimers(); const { live, actions, host, view } = setup(); await live();
  await vi.advanceTimersByTimeAsync(16 * 60_000); expect(actions).toEqual(["close"]);
  expect((await view()).kind).toBe("closed"); await live(); host.status = "disconnected";
  await vi.advanceTimersByTimeAsync(16 * 60_000); expect(actions).toEqual(["close"]);
});
it("handles missing environments without touching the host", async () => {
  const { thread, live, start, actions } = setup(); thread.environmentId = null;
  expect(await live()).toContain("no workspace"); expect(await start()).toMatchObject({ isError: true }); expect(actions).toEqual([]);
});
