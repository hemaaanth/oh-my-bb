// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
const app = await loadPluginApp(() => import("../app"));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const threadId = "thr_browser", generation = crypto.randomUUID();
const frame = {
  current: "a", document: "first", data: "dGVzdA==", width: 1440, height: 900, pointerButtons: true,
  tabs: ["Goldtalk", "Maestro", "PostHog", "Sign in · Executor"].map((title, i) => ({ title, id: "abcd"[i], url: "https://example.org" }))
};
function panel({ mode = "handoff", desktop = false, visible = true, match = true, stream = false } = {}) {
  const connect = vi.fn(async ({ control, pageOnly }: { control: boolean; pageOnly?: boolean; }) => {
    const common = { control, expires: Date.now() + 60000 };
    return desktop && !pageOnly ? { ...common, kind: "desktop", url: "https://stream.example/#grant" } : { ...common, kind: "page", token: control ? "manual" : "watch", ...stream ? { stream } : {} };
  });
  const disconnect = vi.fn(async () => null), release = vi.fn(async () => null);
  const item = { id: "match", threadId, status: "pending", origin: { kind: "plugin", pluginId: "browser", rendererId: "browser-handoff" }, payload: { kind: "plugin", data: { generation } } };
  const list = vi.fn(async () => [{ ...item, id: "old", payload: { kind: "plugin", data: { generation: "old" } } }, { ...item, id: "another", threadId: "thr_other" }, ...match ? [item] : []]);
  const respond = vi.fn(async () => item);
  const fetchPage = vi.fn(async (_url: string, _request: RequestInit) => Response.json(frame));
  vi.stubGlobal("fetch", fetchPage);
  const slot = renderSlot(app.tabs.find(t => t.id === "live-browser")! as never, { threadId, params: null } as never, {
    context: { threadId }, tabVisible: visible, pluginId: "browser",
    rpc: { getBrowserView: async () => ({ kind: mode, generation, instructions: "Choose a workspace." }), connectBrowserView: connect, disconnectBrowserView: disconnect, returnBrowserControl: release } as never,
    sdk: { threads: { interactions: { list, respond } } } as never,
  });
  return { slot, connect, disconnect, release, list, respond, fetchPage };
}
it("reveals only a fresh request for this thread. Transcript cards only open the same tab on click", async () => {
  const openTab = vi.fn(() => true), opts = { context: { threadId }, experimental_panel: { openTab } };
  const row = app.threadHeaderRows.find(slot => slot.id === "browser-reveal")!;
  expect(row).toBeDefined();
  const props = { threadId, projectId: "proj_fixture", environment: null };
  const pane = renderSlot(row, props, opts);
  const other = renderSlot(row, { ...props, threadId: "thr_other" }, opts);
  await other.emitRealtime("browser-reveal", { threadId, issuedAt: Date.now() });
  await other.emitRealtime("browser-reveal", { threadId: "thr_other", issuedAt: Date.now() });
  await pane.emitRealtime("browser-reveal", { threadId: "thr_other", issuedAt: Date.now() });
  await pane.emitRealtime("browser-reveal", { threadId, issuedAt: Date.now() - 20000 });
  const card = renderSlot(app.messageDirectives[0]!, { message: { threadId }, attributes: { url: "https://old", threadId: "thr_other" } } as never, opts);
  expect(openTab).not.toHaveBeenCalled(); expect(card.container.querySelector("iframe")).toBeNull();
  await pane.emitRealtime("browser-reveal", { threadId, issuedAt: Date.now() });
  fireEvent.click(await card.findByText("Open browser")); expect(openTab).toHaveBeenCalledTimes(2);
  expect(openTab.mock.calls[0]).toEqual(openTab.mock.calls[1]);
});
function handoffCard(id = generation, owner = threadId) {
  return renderSlot(app.pendingInteractions[0]!, {
    interaction: { threadId: owner, title: "Sign in", payload: { generation: id, instructions: "Sign in. Choose a workspace." } },
    submit: vi.fn(), cancel: vi.fn(),
  } as never, { context: { threadId: owner }, experimental_panel: { openTab: () => true } });
}
it.each([true, false])("opens a handoff already in control, including a panel that was watching (new panel %s)", async fresh => {
  const card = handoffCard(), open = await card.findByText("Open browser");
  if (fresh) fireEvent.click(open);
  const { slot, connect } = panel();
  if (!fresh) { await slot.findByText("Take control"); fireEvent.click(open); }
  const button = await slot.findByText("Hand back control");
  expect(connect).toHaveBeenCalledTimes(fresh ? 1 : 2);
  expect(connect).toHaveBeenLastCalledWith(expect.objectContaining({ control: true, threadId, generation }));
  expect(slot.getByLabelText("Browser keyboard")).toBeTruthy();
  expect(slot.container.querySelector("header")).toBeNull();
  expect(button.closest("footer")).toBeTruthy();
  expect(slot.container.textContent).not.toContain("Choose a workspace.");
  expect(card.container.textContent).toContain("Choose a workspace.");
  fireEvent.click(open);
  expect(connect).toHaveBeenCalledTimes(fresh ? 1 : 2);
  slot.unmount();
  const reopened = panel();
  await reopened.slot.findByText("Take control");
  expect(reopened.connect).toHaveBeenCalledWith(expect.objectContaining({ control: false }));
});
it("never transfers a card click to a different thread or a newer handoff", async () => {
  const { slot, connect } = panel();
  await slot.findByText("Take control");
  for (const [id, owner] of [[crypto.randomUUID(), threadId], [generation, "thr_other"]] as const) {
    const card = handoffCard(id, owner);
    fireEvent.click(await card.findByText("Open browser"));
    card.unmount();
  }
  expect(connect).toHaveBeenCalledOnce();
  expect(slot.queryByLabelText("Browser keyboard")).toBeNull();
});
it("shows only the supplied tabs, blocks watch input and binds tab input to the current page", async () => {
  const { slot, fetchPage } = panel({ mode: "watch" });
  const tabs = await slot.findByRole("combobox", { name: "Browser tabs" });
  expect(slot.getByText("example.org")).toBeTruthy();
  expect(slot.getAllByRole("option").map(t => t.textContent)).toEqual(frame.tabs.map(t => t.title));
  expect(tabs).toHaveProperty("disabled", true); expect(slot.queryByLabelText("Browser keyboard")).toBeNull();
  expect(fetchPage.mock.calls[0]![0]).toBe("/api/v1/plugins/browser/http/viewer-control");
  fireEvent.click(slot.getByText("Take control")); await slot.findByLabelText("Browser keyboard");
  fireEvent.change(slot.getByLabelText("Browser tabs"), { target: { value: "d" } });
  await waitFor(() => expect(fetchPage.mock.calls.some(([, r]) => r.body === JSON.stringify({ type: "tab", current: "a", target: "d" }))).toBe(true));
  expect(slot.container.querySelector("iframe,a,form")).toBeNull();
});
it("takes control, keeps one viewer in fullscreen, then hands back only the matching interaction", async () => {
  const { slot, respond, release, connect, disconnect } = panel();
  await slot.findByAltText("Browser page"); fireEvent.click(slot.getByText("Take control"));
  const button = await slot.findByText("Hand back control"), img = await slot.findByAltText("Browser page");
  const fullscreen = vi.fn(async () => { }); Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { value: fullscreen, configurable: true });
  try {
    fireEvent.click(slot.getByLabelText("Fullscreen"));
    expect((fullscreen.mock.instances[0] as unknown as HTMLElement).contains(button)).toBe(true); expect(slot.getByAltText("Browser page")).toBe(img);
    expect(connect).toHaveBeenCalledTimes(2);
    fireEvent.click(button); await waitFor(() => expect(respond).toHaveBeenCalledOnce());
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(respond.mock.invocationCallOrder[0]!);
    expect(respond).toHaveBeenCalledWith({ threadId, interactionId: "match", value: { done: true } });
    slot.unmount(); expect(disconnect).toHaveBeenCalled();
  } finally { Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen"); }
});
it("ignores stale requests instead of answering a new handoff", async () => {
  const { slot, release, respond } = panel({ match: false }); fireEvent.click(await slot.findByText("Take control"));
  fireEvent.click(await slot.findByText("Hand back control")); await slot.findByText("Retry");
  expect(release).not.toHaveBeenCalled(); expect(respond).not.toHaveBeenCalled();
});
it("a manual pause releases without answering another request", async () => {
  const { slot, list, release } = panel({ mode: "watch" }); fireEvent.click(await slot.findByText("Take control"));
  fireEvent.click(await slot.findByText("Hand back control")); await waitFor(() => expect(release).toHaveBeenCalled());
  expect(list).not.toHaveBeenCalled();
});
it("drains the last keystrokes before handback and submits only once", async () => {
  const { slot, release, respond, fetchPage } = panel();
  fireEvent.click(await slot.findByText("Take control"));
  const keyboard = await slot.findByLabelText("Browser keyboard");
  const request = Promise.withResolvers<Response>();
  fetchPage.mockImplementation(async (_url, init) => JSON.parse(String(init.body)).type === "text" ? request.promise : Response.json(frame));
  fireEvent.input(keyboard, { target: { value: "final text" } });
  const handBack = slot.getByText("Hand back control");
  fireEvent.click(handBack); fireEvent.click(handBack);
  expect(release).not.toHaveBeenCalled();
  await act(async () => request.resolve(Response.json({ ok: true })));
  await waitFor(() => expect(respond).toHaveBeenCalledOnce());
  expect(release).toHaveBeenCalledOnce();
});
it("stops on a failed input and never replays the text after Retry", async () => {
  const { slot, fetchPage, respond } = panel();
  fireEvent.click(await slot.findByText("Take control"));
  const keyboard = await slot.findByLabelText("Browser keyboard");
  const insert = vi.fn();
  fetchPage.mockImplementation(async (_url, init) => {
    if (JSON.parse(String(init.body)).type !== "text") return Response.json(frame);
    insert(); return new Response("", { status: 403 });
  });
  fireEvent.input(keyboard, { target: { value: "private" } });
  expect((await slot.findByRole("alert")).textContent).toContain("Input stopped");
  expect(slot.container.querySelector("textarea,img,form")).toBeNull();
  fireEvent.click(slot.getByText("Retry")); await slot.findByLabelText("Browser keyboard");
  expect(insert).toHaveBeenCalledOnce(); expect(respond).not.toHaveBeenCalled();
});
it("offers Retry instead of showing a blank or undecodable frame", async () => {
  Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: async () => { throw Error("bad image"); } });
  try {
    const { slot } = panel();
    expect((await slot.findByRole("alert")).textContent).toContain("Can’t reach");
    expect(slot.container.querySelector("textarea,img,form")).toBeNull();
    expect(slot.queryByText("Take control")).toBeNull();
    Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
    fireEvent.click(slot.getByText("Retry")); await slot.findByText("Take control");
  } finally { Reflect.deleteProperty(HTMLImageElement.prototype, "decode"); }
});
it("keeps hover and button state, batches moves in order and drains the release before handback", async () => {
  const { slot, fetchPage, release } = panel();
  const mouse = (type: string, x: number, buttons: number, button = 2) => {
    const event = new MouseEvent("pointer" + type, { bubbles: true, clientX: x, clientY: 60, buttons, button, shiftKey: true });
    fireEvent(slot.getByAltText("Browser page"), Object.assign(event, { isPrimary: true, pointerType: "mouse", pointerId: 1 }));
  };
  const inputs = () => fetchPage.mock.calls.map(([, init]) => JSON.parse(String(init.body))).filter(a => a.type !== "frame");
  await slot.findByAltText("Browser page");
  mouse("move", 80, 0); mouse("down", 80, 2);
  expect(inputs()).toEqual([]);
  fireEvent.click(await slot.findByText("Take control"));
  const done = await slot.findByText("Hand back control"), img = slot.getByAltText("Browser page");
  vi.spyOn(img, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 10, 360, 225));
  const waiting = Promise.withResolvers<Response>();
  fetchPage.mockImplementationOnce(() => waiting.promise);
  mouse("move", 90, 0, -1); mouse("down", 90, 2);
  for (let i = 1; i <= 40; i++) mouse("move", 90 + i, 2, -1);
  mouse("up", 130, 0);
  expect(fireEvent.contextMenu(img)).toBe(false);
  fireEvent.click(done);
  expect(release).not.toHaveBeenCalled();
  await act(async () => waiting.resolve(Response.json({ ok: true })));
  await waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect(inputs()).toMatchObject([
    { event: "move", x: 360, y: 200, buttons: 0, modifiers: 8 },
    { event: "down", x: 360, button: "right", buttons: 2, clickCount: 1 },
    { event: "move", x: 520, buttons: 2, trail: Array.from({ length: 39 }, (_, i) => ({ x: (91 + i) * 4, y: 200 })) },
    { event: "up", x: 520, button: "right", buttons: 0, clickCount: 1 }
  ]);
});
it("never turns hover or right click into a left drag on an older sandbox or relay", async () => {
  const { slot, fetchPage } = panel();
  fetchPage.mockImplementation(async () => Response.json({ ...frame, pointerButtons: undefined }));
  fireEvent.click(await slot.findByText("Take control"));
  await slot.findByText("Hand back control");
  const img = slot.getByAltText("Browser page");
  vi.spyOn(img, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 10, 360, 225));
  const mouse = (type: string, button: number, buttons: number) => {
    const event = new MouseEvent("pointer" + type, { bubbles: true, button, buttons, clientX: 90, clientY: 60 });
    fireEvent(img, Object.assign(event, { isPrimary: true, pointerType: "mouse", pointerId: 1 }));
  };
  mouse("move", -1, 0); mouse("down", 2, 2); mouse("move", -1, 2); mouse("up", 2, 0);
  mouse("down", 0, 1); mouse("up", 0, 0);
  const commands = () => fetchPage.mock.calls.map(([, init]) => JSON.parse(String(init.body))).filter(a => a.type !== "frame");
  await waitFor(() => expect(commands()).toEqual(["down", "up"].map(event => ({ event, type: "pointer", current: "a", document: "first", x: 360, y: 200 }))));
});
it("drops a hover over an old document and requests a fresh frame without replaying input", async () => {
  const { slot, fetchPage } = panel();
  fireEvent.click(await slot.findByText("Take control"));
  await slot.findByText("Hand back control");
  const img = slot.getByAltText("Browser page");
  vi.spyOn(img, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 10, 360, 225));
  fetchPage.mockImplementation(async (_url, init) => JSON.parse(String(init.body)).type === "frame"
    ? Response.json({ ...frame, document: "new" }) : new Response("", { status: 503 }));
  const event = new MouseEvent("pointermove", { bubbles: true, buttons: 0, clientX: 40, clientY: 40 });
  fireEvent(img, Object.assign(event, { isPrimary: true, pointerType: "mouse", pointerId: 1 }));
  await waitFor(() => expect(slot.getByAltText("Browser page")).not.toBe(img));
  expect(fetchPage.mock.calls.filter(([, init]) => JSON.parse(String(init.body)).type !== "frame")).toHaveLength(1);
  expect(slot.queryByRole("alert")).toBeNull();
});
it("dispatches a tap as one command and turns a swipe into a scaled scroll without tapping", async () => {
  const { slot, fetchPage } = panel(); fireEvent.click(await slot.findByText("Take control"));
  await slot.findByText("Hand back control");
  const img = slot.getByAltText("Browser page");
  vi.spyOn(img, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 10, 360, 225));
  const touch = (type: string, y: number) => {
    const event = new MouseEvent("pointer" + type, { bubbles: true, clientX: 90, clientY: y, buttons: 1 });
    fireEvent(img, Object.assign(event, { isPrimary: true, pointerType: "touch", pointerId: 1 }));
  };
  touch("down", 60); touch("up", 60);
  touch("down", 130); touch("move", 110); touch("up", 110);
  touch("down", 100); touch("cancel", 100);
  const input = () => fetchPage.mock.calls.map(([, init]) => JSON.parse(String(init.body))).filter(a => a.type !== "frame");
  await waitFor(() => expect(input()).toEqual([
    { type: "pointer", event: "tap", current: "a", document: "first", x: 360, y: 200 },
    { type: "scroll", current: "a", document: "first", x: 360, y: 400, deltaY: 80 }
  ]));
});
it("does not open a viewer in a background panel", async () => {
  const { connect, slot } = panel({ visible: false }); await act(async () => slot.emitRealtime("browser-view:" + threadId, null));
  expect(connect).not.toHaveBeenCalled(); expect(slot.container.querySelector("img,iframe")).toBeNull();
});
it("only reveals an embedded desktop after a frame from that window and origin", async () => {
  const { slot } = panel({ desktop: true }); const iframe = await slot.findByTitle("Browser session") as HTMLIFrameElement;
  const signal = (origin: string, source: Window | null) => act(() => { window.dispatchEvent(new MessageEvent("message", { origin, source, data: { protocol: "bb-desktop-v1", state: "frame" } })); });
  signal("https://elsewhere.example", iframe.contentWindow); signal("https://stream.example", window);
  expect(slot.queryByText("Take control")).toBeNull();
  expect(iframe.style.opacity).toBe("0"); signal("https://stream.example", iframe.contentWindow);
  expect(iframe.style.opacity).toBe("1"); expect(iframe.src).toContain("parentOrigin=");
  expect(slot.getByText("Take control")).toBeTruthy();
});
it("recovers from a stalled Connect embed in the same panel without a new tab", async () => {
  const timer = vi.spyOn(window, "setTimeout"), { slot, connect } = panel({ desktop: true });
  await slot.findByTitle("Browser session");
  const start = timer.mock.calls.find(([, ms]) => ms === 8000)![0] as () => void;
  await act(async () => start());
  await slot.findByAltText("Browser page"); expect(connect).toHaveBeenCalledTimes(2);
  expect(slot.container.querySelector("iframe,a")).toBeNull();
});
it("keeps keyboard focus when a click lands on the page image", async () => {
  const { slot } = panel({ mode: "watch" });
  await slot.findByAltText("Browser page");
  expect(fireEvent.mouseDown(slot.getByAltText("Browser page"))).toBe(true);
  fireEvent.click(await slot.findByText("Take control")); await slot.findByLabelText("Browser keyboard");
  expect(fireEvent.mouseDown(slot.getByAltText("Browser page"))).toBe(false);
});
class FakeSocket {
  static OPEN = 1; static all: FakeSocket[] = [];
  readyState = 0; sent: Array<Record<string, unknown>> = [];
  onopen?: () => void; onmessage?: (event: { data: string }) => void; onclose?: () => void; onerror?: () => void;
  constructor(public url: URL) { FakeSocket.all.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  async push(message: object) { await act(async () => { await this.onmessage?.({ data: JSON.stringify(message) }); }); }
}
class FakeResize { constructor(private callback: () => void) { } observe() { this.callback(); } disconnect() { } }
const streamGlobals = () => { FakeSocket.all = []; vi.stubGlobal("WebSocket", FakeSocket); vi.stubGlobal("ResizeObserver", FakeResize); };
// jsdom has no DragEvent, so set the drop position on the event itself.
function dropOn(target: HTMLElement, dataTransfer: object, clientX: number, clientY: number) {
  const event = createEvent.drop(target, { dataTransfer });
  Object.assign(event, { clientX, clientY });
  fireEvent(target, event);
}
const live = (socket: FakeSocket) => socket.push({ type: "meta", tabs: frame.tabs, current: "a" })
  .then(() => socket.push({ type: "frame", data: "c3RyZWFt", document: "first", current: "a", width: 1440, height: 900 }));
// Watch first, then take control. Each grant opens its own socket.
async function control(slot: ReturnType<typeof panel>["slot"], start = live) {
  await waitFor(() => expect(FakeSocket.all).toHaveLength(1));
  act(() => FakeSocket.all[0]!.open()); await live(FakeSocket.all[0]!);
  fireEvent.click(await slot.findByText("Take control"));
  await waitFor(() => expect(FakeSocket.all).toHaveLength(2));
  const socket = FakeSocket.all[1]!;
  act(() => socket.open()); await start(socket);
  return socket;
}
it("streams frames over one socket, sends keys and drops files as chunks", async () => {
  streamGlobals();
  const { slot, fetchPage } = panel({ stream: true });
  const socket = await control(slot);
  expect(FakeSocket.all[0]!.sent[0]).toEqual({ type: "hello", token: "watch" });
  expect(socket.url.pathname).toBe("/api/v1/plugins/browser/http/viewer-stream");
  expect(socket.sent[0]).toEqual({ type: "hello", token: "manual" });
  expect(socket.sent[1]).toMatchObject({ type: "resize" });
  expect(socket.url.href).not.toContain("manual");
  const img = await slot.findByAltText("Browser page");
  expect(img.getAttribute("src")).toContain("c3RyZWFt");
  expect(socket.sent).toContainEqual({ type: "ack" });
  expect(fetchPage.mock.calls.some(([url]) => url === "/api/v1/plugins/browser/http/viewer-control")).toBe(false);
  fireEvent.keyDown(await slot.findByLabelText("Browser keyboard"), { key: "Enter" });
  await waitFor(() => expect(socket.sent).toContainEqual(expect.objectContaining({ type: "input", action: expect.objectContaining({ type: "key", key: "Enter", current: "a", document: "first" }) })));
  vi.spyOn(img, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 720, bottom: 450, width: 720, height: 450, x: 0, y: 0, toJSON() { } });
  const file = new File(["hello drop"], "note.txt");
  const dataTransfer = { types: ["Files"], files: [file], items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: false }) }], dropEffect: "" };
  dropOn(img.parentElement!, dataTransfer, 360, 225);
  const reply = async (type: string) => {
    await waitFor(() => expect(socket.sent.some(m => m.type === type)).toBe(true));
    await socket.push({ type: "result", seq: socket.sent.find(m => m.type === type)!.seq, ok: true });
  };
  await reply("drop-start");
  expect(socket.sent.find(m => m.type === "drop-start")).toMatchObject({ x: 720, y: 450, current: "a", document: "first", files: [{ name: "note.txt", size: 10 }] });
  await reply("drop-chunk");
  expect(socket.sent.find(m => m.type === "drop-chunk")).toMatchObject({ file: 0, data: btoa("hello drop") });
  await reply("drop-end");
  expect(socket.sent.some(m => m.type === "drop-cancel")).toBe(false);
});
it("keeps one stream move in flight, merges the rest and never holds a click behind them", async () => {
  streamGlobals();
  const { slot } = panel({ stream: true });
  const socket = await control(slot);
  const img = await slot.findByAltText("Browser page");
  vi.spyOn(img, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 10, 360, 225));
  const mouse = (type: string, x: number, buttons: number, button = -1) => {
    const event = new MouseEvent("pointer" + type, { bubbles: true, clientX: x, clientY: 60, buttons, button });
    fireEvent(img, Object.assign(event, { isPrimary: true, pointerType: "mouse", pointerId: 1 }));
  };
  const inputs = () => socket.sent.filter(m => m.type === "input");
  const answer = async () => { for (const m of inputs()) await socket.push({ type: "result", seq: m.seq, ok: true }); };
  // A 120 Hz screen fires many hovers while the page takes one.
  for (let x = 10; x <= 50; x++) mouse("move", x, 0);
  expect(inputs()).toHaveLength(1);
  mouse("down", 50, 1, 0);
  expect(inputs().map(m => m.action)).toMatchObject([
    { event: "move", x: 40, buttons: 0 }, { event: "move", x: 200, buttons: 0 }, { event: "down", x: 200 },
  ]);
  expect(inputs()[1]!.action).not.toHaveProperty("trail");
  await answer();
  // A drag keeps every point it skipped in the trail.
  for (let x = 51; x <= 60; x++) mouse("move", x, 1);
  expect(inputs()).toHaveLength(4);
  await socket.push({ type: "result", seq: inputs()[3]!.seq, ok: true });
  mouse("up", 60, 0, 0);
  expect(inputs().slice(3).map(m => m.action)).toMatchObject([
    { event: "move", x: 204, buttons: 1 },
    { event: "move", x: 240, buttons: 1, trail: Array.from({ length: 8 }, (_, i) => ({ x: (52 + i) * 4, y: 200 })) },
    { event: "up", x: 240 },
  ]);
  await answer();
});
it("refuses a dropped folder and falls back to polling when the stream never starts", async () => {
  streamGlobals();
  const { slot } = panel({ stream: true });
  const socket = await control(slot);
  const img = await slot.findByAltText("Browser page");
  vi.spyOn(img, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 720, bottom: 450, width: 720, height: 450, x: 0, y: 0, toJSON() { } });
  const folder = { types: ["Files"], files: [new File([], "photos")], items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: true }) }] };
  dropOn(img.parentElement!, folder, 10, 10);
  await slot.findByText("Drop files, not folders.");
  expect(socket.sent.some(m => m.type === "drop-start")).toBe(false);
  cleanup(); FakeSocket.all = [];
  const next = panel({ stream: true });
  await control(next.slot, socket => socket.push({ type: "closed", reason: "Live stream unavailable" }));
  await next.slot.findByAltText("Browser page");
  await waitFor(() => expect(next.fetchPage.mock.calls.some(([url]) => url === "/api/v1/plugins/browser/http/viewer-control")).toBe(true));
});
