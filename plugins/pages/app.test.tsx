// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { experimental_makeActionContext } from "@get-bb/plugin-sdk/testing";
import { parseDirective } from "./app/directives.js";
import { replyKey } from "./app/reply.js";

// The real Share popover belongs to T4. This stand-in exposes the props the card passes.
vi.mock("./app/share/SharePopover.js", () => ({
  ShareButton: ({ pageId, onNeedsPage, compact }: { pageId: string | null; onNeedsPage?: () => Promise<string>; compact?: boolean }) =>
    <button type="button" data-page-id={pageId ?? ""} onClick={() => void onNeedsPage?.()}>{compact ? "share-icon" : "Share"}</button>,
  SharePopover: () => null,
  registerShareSlots: () => undefined,
}));

// Node's experimental global localStorage shadows jsdom's and is unusable without a file.
const stored: Record<string, string> = {};
Object.defineProperty(window, "localStorage", { configurable: true, value: {
  getItem: (key: string) => stored[key] ?? null,
  setItem: (key: string, value: string) => { stored[key] = value; },
  clear: () => { for (const key of Object.keys(stored)) delete stored[key]; },
} });

const app = await loadPluginApp(() => import("./app.js"));
// These import the SDK app runtime, which loadPluginApp installs.
const { REALTIME_CHANNEL, resetPagesCache } = await import("./app/data.js");
const { directiveComponent } = await import("./app/PageCard.js");
const { readFrameMessage } = await import("./app/bridge.js");
const pageId = "123e4567-e89b-42d3-a456-426614174000";
const v1 = "123e4567-e89b-42d3-a456-426614174001";
const v2 = "123e4567-e89b-42d3-a456-426614174002";
const message = { id: "m1", threadId: "thread-a", turnId: "t1", projectId: "project-1" };
const summaries = [{ id: v1, n: 1, label: "draft", createdAt: "2026-09-20T00:00:00.000Z" }, { id: v2, n: 2, label: null, createdAt: "2026-09-24T00:00:00.000Z" }];
function detail(versionId = v2, overrides: Record<string, unknown> = {}) {
  const summary = summaries.find(({ id }) => id === versionId)!;
  return {
    page: { id: pageId, title: "Landing intent", kind: "file", projectId: "project-1", sourceKey: null, producer: null, producerKey: null, currentVersionId: v2, createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-24T00:00:00.000Z" },
    version: { ...summary, pageId, sourcePath: null, sha256: "x", threadId: "thread-a", provenance: null, document: null, hasCharts: false },
    versions: summaries,
    share: null,
    previewUrl: `/api/v1/plugins/pages/http/v?id=${versionId}`,
    ...overrides,
  };
}
const getPage = ({ versionId }: { versionId?: string }) => detail(versionId ?? v2);
const pageSlot = app.messageDirectives.find(({ id }) => id === "page")!;
const panel = app.tabs.find(
  (tab): tab is Extract<typeof tab, { context: { kind: "thread" }; availability: "action" }> =>
    tab.id === "page" && tab.context.kind === "thread" && tab.availability === "action",
)!;

afterEach(() => { cleanup(); window.localStorage.clear(); resetPagesCache(); vi.unstubAllGlobals(); });

describe("directive parsing", () => {
  it("reads each alias into one card reference", () => {
    expect(parseDirective("page", { id: pageId, version: v1, height: "600" })).toEqual({ ok: true, ref: { kind: "page", pageId, versionId: v1, height: 600, display: "card" } });
    expect(parseDirective("artifact", { id: pageId, revision: v1 })).toEqual({ ok: true, ref: { kind: "page", pageId, versionId: v1, height: 240, display: "card" } });
    expect(parseDirective("inline-vis", { file: "reports/a.html", source: "thread-storage" })).toEqual({ ok: true, ref: { kind: "file", file: "reports/a.html", source: "thread-storage", height: 240, display: "card" } });
    expect(parseDirective("inline-vis", { file: "a.md" })).toMatchObject({ ok: true, ref: { source: "workspace" } });
  });

  it("reads display on every alias and defaults to card", () => {
    expect(parseDirective("page", { id: pageId, display: "inline" })).toMatchObject({ ok: true, ref: { display: "inline" } });
    expect(parseDirective("artifact", { id: pageId, display: "inline" })).toMatchObject({ ok: true, ref: { display: "inline" } });
    expect(parseDirective("inline-vis", { file: "a.html", display: "inline" })).toMatchObject({ ok: true, ref: { display: "inline" } });
    expect(parseDirective("page", { id: pageId, display: "card" })).toMatchObject({ ok: true, ref: { display: "card" } });
    expect(parseDirective("page", { id: pageId, display: "" })).toMatchObject({ ok: true, ref: { display: "card" } });
    for (const display of ["Inline", "full", "inline-block"]) expect(parseDirective("page", { id: pageId, display })).toEqual({ ok: false, message: "display must be card or inline." });
  });

  it("rejects bad ids, heights, paths, and sources", () => {
    expect(parseDirective("page", { id: "not-a-uuid", version: v1 }).ok).toBe(false);
    expect(parseDirective("page", { id: pageId, version: "v1" }).ok).toBe(false);
    expect(parseDirective("artifact", { id: pageId, revision: "123" }).ok).toBe(false);
    for (const height of ["119", "1201", "2.5", "-200", "tall"]) expect(parseDirective("page", { id: pageId, height }).ok).toBe(false);
    expect(parseDirective("page", { id: pageId, height: "120" }).ok).toBe(true);
    expect(parseDirective("page", { id: pageId, height: "1200" }).ok).toBe(true);
    for (const file of ["/etc/passwd", "../secret.html", "a/../../b.html", "a\\..\\b.html", "~/x.html", "C:/x.html", ""]) expect(parseDirective("inline-vis", { file }).ok).toBe(false);
    expect(parseDirective("inline-vis", { file: "a.html", source: "host" }).ok).toBe(false);
  });

});

describe("inline card", () => {
  it("shows the pinned version, how many exist, and the preview in the app theme", async () => {
    const slot = renderSlot(pageSlot, { attributes: { id: pageId, version: v1, height: "300" }, message, source: "::page{}", openWorkspaceFile: null }, { rpc: { getPage } as never, codeTheme: { mode: "dark" } });
    const frame = await slot.findByTitle("Preview: Landing intent");
    expect(slot.getByText("v1 of 2")).toBeTruthy();
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("src")).toBe(`/api/v1/plugins/pages/http/v?id=${v1}&theme=dark&frame=card`);
    expect((frame.parentElement as HTMLElement).style.height).toBe("300px");
    expect(slot.inspection.rpcCalls[0]).toMatchObject({ method: "getPage", input: { pageId, versionId: v1 } });
    fireEvent.click(slot.getByRole("button", { name: "Open Landing intent in panel" }));
    expect(slot.inspection.experimental_panelCalls.at(-1)).toMatchObject({ method: "openTab", options: { tab: { id: "page", context: { kind: "thread" }, availability: "action" }, title: "Landing intent", params: { pageId, versionId: v1 } } });
    slot.lifecycle.unmount();
  });

  it("remembers the collapsed state", async () => {
    const slot = renderSlot(pageSlot, { attributes: { id: pageId, version: v2 }, message, source: "::page{}", openWorkspaceFile: null }, { rpc: { getPage } as never });
    await slot.findByText("v2");
    fireEvent.click(slot.getByRole("button", { name: "Collapse Landing intent" }));
    expect(slot.queryByTitle("Preview: Landing intent")).toBeNull();
    expect(window.localStorage.getItem("bb.pages.collapsed")).toBe("true");
    slot.lifecycle.unmount();
  });

  it("shows loading, missing, and error as one quiet line", async () => {
    // tsconfig targets ES2022, so Promise.withResolvers is not typed here.
    let resolve: (value: null) => void = () => undefined;
    const promise = new Promise<null>((done) => { resolve = done; });
    const pending = renderSlot(pageSlot, { attributes: { id: pageId, version: v1 }, message, source: "::page{a}", openWorkspaceFile: null }, { rpc: { getPage: () => promise } as never });
    expect(pending.getByRole("status").textContent).toContain("Loading page");
    await act(async () => resolve(null));
    await pending.findByText("This page version no longer exists.");
    pending.lifecycle.unmount();

    const failed = renderSlot(pageSlot, { attributes: { id: pageId }, message, source: "::page{b}", openWorkspaceFile: null }, { rpc: { getPage: () => { throw new Error("database locked"); } } as never });
    const alert = await failed.findByRole("alert");
    expect(alert.textContent).toContain("database locked");
    expect(alert.textContent).toContain("::page{b}");
    failed.lifecycle.unmount();

    const invalid = renderSlot(pageSlot, { attributes: { id: pageId, height: "5000" }, message, source: "::page{c}", openWorkspaceFile: null }, { rpc: {} as never });
    expect(invalid.getByRole("alert").textContent).toContain("::page{c}");
    expect(invalid.inspection.rpcCalls).toHaveLength(0);
    invalid.lifecycle.unmount();
  });

  it("refreshes only when its own page changes", async () => {
    const calls = vi.fn(getPage);
    const slot = renderSlot(pageSlot, { attributes: { id: pageId, version: v2 }, message, source: "::page{}", openWorkspaceFile: null }, { rpc: { getPage: calls } as never });
    await slot.findByText("v2");
    await slot.behavior.emitRealtime(REALTIME_CHANNEL, { pageId: "123e4567-e89b-42d3-a456-426614174999" });
    expect(calls).toHaveBeenCalledTimes(1);
    await slot.behavior.emitRealtime(REALTIME_CHANNEL, { pageId, versionId: v2 });
    await waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
    slot.lifecycle.unmount();
  });

  it("renders the ::artifact alias as the same card", async () => {
    const slot = renderSlot({ component: directiveComponent("artifact") }, { attributes: { id: pageId, revision: v2 }, message, source: "::artifact{}", openWorkspaceFile: null }, { rpc: { getPage } as never });
    await slot.findByTitle("Preview: Landing intent");
    expect(slot.inspection.rpcCalls[0]).toMatchObject({ method: "getPage", input: { pageId, versionId: v2 } });
    slot.lifecycle.unmount();
  });

  it("previews a live ::inline-vis file and snapshots it when Share needs a page", async () => {
    const liveUrl = "/api/v1/plugins/pages/http/file?threadId=thread-a&source=thread-storage&file=t3%2Fdemo.md";
    const publishFile = vi.fn(() => ({ ...detail(v1), directive: "", created: true }));
    const slot = renderSlot({ component: directiveComponent("inline-vis") }, { attributes: { file: "t3/demo.md", source: "thread-storage" }, message, source: "::inline-vis{}", openWorkspaceFile: null }, {
      rpc: { resolveFile: () => ({ sourceKey: "storage:thread-a:t3/demo.md", previewUrl: liveUrl, page: null }), publishFile } as never,
      codeTheme: { mode: "light" },
    });
    const frame = await slot.findByTitle("Preview: t3/demo.md");
    expect(frame.getAttribute("src")).toBe(`${liveUrl}&theme=light&frame=card`);
    expect(slot.inspection.rpcCalls[0]).toMatchObject({ method: "resolveFile", input: { threadId: "thread-a", file: "t3/demo.md", source: "thread-storage" } });
    fireEvent.click(slot.getByRole("button", { name: "share-icon" }));
    await waitFor(() => expect(publishFile).toHaveBeenCalledWith({ threadId: "thread-a", file: "t3/demo.md", source: "thread-storage" }));
    await slot.findByText("v1");
    expect(slot.getByRole("button", { name: "share-icon" }).getAttribute("data-page-id")).toBe(pageId);
    slot.lifecycle.unmount();
  });
});

describe("borderless inline page", () => {
  const post = (frame: HTMLIFrameElement, data: unknown, source: Window | null = frame.contentWindow) =>
    act(() => { window.dispatchEvent(new MessageEvent("message", { data, source })); });
  const render = (attributes: Record<string, string>, options: { openUrl?: (url: string) => boolean } = {}) =>
    renderSlot(pageSlot, { attributes: { id: pageId, version: v2, display: "inline", ...attributes }, message, source: "::page{}", openWorkspaceFile: null }, { rpc: { getPage } as never, codeTheme: { mode: "dark" }, ...options });

  it("shows the page itself: no header, no overlay, and the app's colour scheme", async () => {
    const slot = render({ height: "300" });
    const frame = await slot.findByTitle("Page: Landing intent") as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toBe(`/api/v1/plugins/pages/http/v?id=${v2}&theme=dark&frame=inline`);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(frame.getAttribute("scrolling")).toBe("no");
    expect(frame.style.colorScheme).toBe("dark");
    expect(slot.queryByText("v2")).toBeNull();
    expect(slot.queryByRole("button", { name: "Collapse Landing intent" })).toBeNull();
    expect(slot.queryByTitle("Preview: Landing intent")).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Open Landing intent in panel" }));
    expect(slot.inspection.experimental_panelCalls.at(-1)).toMatchObject({ method: "openTab", options: { tab: { id: "page", context: { kind: "thread" }, availability: "action" }, title: "Landing intent", params: { pageId } } });
    slot.lifecycle.unmount();
  });

  it("sends a submitted form to the directive's thread and answers the frame", async () => {
    const submitForm = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, reason: "rate-limited", message: "Too many forms sent to this thread." });
    const sentForm = { formKey: "plan", action: null, answers: [{ name: "go", label: "Go", value: true }], sentAt: "2026-10-14T09:30:00.000Z" };
    const sentForms = vi.fn().mockResolvedValueOnce({ forms: [] }).mockResolvedValue({ forms: [sentForm] });
    const slot = renderSlot(pageSlot, { attributes: { id: pageId, version: v2, display: "inline" }, message, source: "::page{}", openWorkspaceFile: null }, { rpc: { getPage, submitForm, sentForms } as never });
    const frame = await slot.findByTitle("Page: Landing intent") as HTMLIFrameElement;
    const replies = vi.spyOn(frame.contentWindow!, "postMessage");
    await waitFor(() => expect(sentForms).toHaveBeenCalledWith({ pageId, versionId: v2, threadId: "thread-a" }));
    const form = { submissionId: "f0000001", formKey: "plan", formTitle: "Plan", action: null, answers: [{ name: "go", label: "Go", value: true }] };
    await post(frame, { type: "bb-pages:submit", ...form });
    await waitFor(() => expect(replies).toHaveBeenCalledWith({ type: "bb-pages:submitted", submissionId: "f0000001", ok: true, message: "" }, "*"));
    expect(submitForm).toHaveBeenCalledWith({ pageId, versionId: v2, threadId: "thread-a", ...form });
    // After a send the host reloads the sent forms and posts them, and again on each load of the frame.
    await waitFor(() => expect(replies).toHaveBeenCalledWith({ type: "bb-pages:restore", forms: [sentForm] }, "*"));
    replies.mockClear();
    fireEvent.load(frame);
    expect(replies).toHaveBeenCalledWith({ type: "bb-pages:restore", forms: [sentForm] }, "*");
    await post(frame, { type: "bb-pages:submit", ...form, submissionId: "f0000002" });
    await waitFor(() => expect(replies).toHaveBeenCalledWith({ type: "bb-pages:submitted", submissionId: "f0000002", ok: false, message: "Too many forms sent to this thread." }, "*"));
    // A form too large never reaches the server, but its status line still gets an answer.
    await post(frame, { type: "bb-pages:submit", ...form, submissionId: "f0000003", answers: Array.from({ length: 6 }, (_, n) => ({ name: `n${n}`, label: "", value: "x".repeat(10_000) })) });
    expect(replies).toHaveBeenLastCalledWith({ type: "bb-pages:submitted", submissionId: "f0000003", ok: false, message: "A form can send at most 50000 characters." }, "*");
    expect(submitForm).toHaveBeenCalledTimes(2);
    slot.lifecycle.unmount();
  });

  it("sends a live file's form to the thread, named by the file", async () => {
    const liveUrl = "/api/v1/plugins/pages/http/file?threadId=thread-a&source=workspace&file=poll.html";
    const submitForm = vi.fn().mockResolvedValue({ ok: true });
    const sentForms = vi.fn().mockResolvedValue({ forms: [] });
    const slot = renderSlot({ component: directiveComponent("inline-vis") }, { attributes: { file: "poll.html", display: "inline" }, message, source: "::inline-vis{}", openWorkspaceFile: null }, {
      rpc: { resolveFile: () => ({ sourceKey: "workspace:poll.html", previewUrl: liveUrl, page: null }), submitForm, sentForms } as never,
    });
    const frame = await slot.findByTitle("Page: poll.html") as HTMLIFrameElement;
    const replies = vi.spyOn(frame.contentWindow!, "postMessage");
    const form = { submissionId: "f0000004", formKey: "form-0", formTitle: null, action: null, answers: [] };
    await post(frame, { type: "bb-pages:submit", ...form });
    await waitFor(() => expect(replies).toHaveBeenCalledWith({ type: "bb-pages:submitted", submissionId: "f0000004", ok: true, message: "" }, "*"));
    expect(submitForm).toHaveBeenCalledWith({ threadId: "thread-a", source: "workspace", file: "poll.html", ...form });
    expect(sentForms).toHaveBeenCalledWith({ threadId: "thread-a", source: "workspace", file: "poll.html" });
    slot.lifecycle.unmount();
  });

  it("holds the directive height, then fits the full reported height", async () => {
    const slot = render({ height: "300" });
    const frame = await slot.findByTitle("Page: Landing intent") as HTMLIFrameElement;
    const box = frame.parentElement as HTMLElement;
    expect(box.style.height).toBe("300px");
    await post(frame, { type: "bb-pages:height", height: 412.4 });
    expect(box.style.height).toBe("413px");
    expect(slot.queryByRole("button", { name: "Open full page" })).toBeNull();
    // Another window's report, and nonsense, change nothing.
    await post(frame, { type: "bb-pages:height", height: 200 }, window);
    await post(frame, { type: "bb-pages:height", height: -1 });
    expect(box.style.height).toBe("413px");
    // A tall page is never clipped: the reply grows with it.
    await post(frame, { type: "bb-pages:height", height: 4_000 });
    expect(box.style.height).toBe("4000px");
    expect(slot.queryByRole("button", { name: "Open full page" })).toBeNull();
    slot.lifecycle.unmount();
  });

  it("opens the page's http(s) links through the host, and nothing else", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    const slot = render({}, { openUrl: (url) => url.startsWith("https://") });
    const frame = await slot.findByTitle("Page: Landing intent") as HTMLIFrameElement;
    await post(frame, { type: "bb-pages:open", url: "https://example.com/a?b=1" });
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({ method: "openUrl", url: "https://example.com/a?b=1" });
    expect(opened).not.toHaveBeenCalled();
    // The host declines plain http, so the browser opens it.
    await post(frame, { type: "bb-pages:open", url: "http://example.com/" });
    expect(opened).toHaveBeenCalledWith("http://example.com/", "_blank", "noopener,noreferrer");
    const before = slot.inspection.navigateCalls.length;
    await post(frame, { type: "bb-pages:open", url: "javascript:alert(1)" });
    await post(frame, { type: "bb-pages:open", url: "https://example.com/" }, window);
    expect(slot.inspection.navigateCalls).toHaveLength(before);
    expect(opened).toHaveBeenCalledTimes(1);
    opened.mockRestore();
    slot.lifecycle.unmount();
  });

  it("works for live ::inline-vis files", async () => {
    const liveUrl = "/api/v1/plugins/pages/http/file?threadId=thread-a&source=workspace&file=chart.html";
    const slot = renderSlot({ component: directiveComponent("inline-vis") }, { attributes: { file: "chart.html", display: "inline" }, message, source: "::inline-vis{}", openWorkspaceFile: null }, {
      rpc: { resolveFile: () => ({ sourceKey: "workspace:chart.html", previewUrl: liveUrl, page: null }) } as never,
      codeTheme: { mode: "light" },
    });
    expect((await slot.findByTitle("Page: chart.html")).getAttribute("src")).toBe(`${liveUrl}&theme=light&frame=inline`);
    slot.lifecycle.unmount();
  });
});

describe("frame messages", () => {
  it("accepts only bounded heights and absolute http(s) links", () => {
    expect(readFrameMessage({ type: "bb-pages:height", height: 10.1 })).toEqual({ type: "height", height: 11 });
    for (const height of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 100_001, "300"]) expect(readFrameMessage({ type: "bb-pages:height", height })).toBeNull();
    expect(readFrameMessage({ type: "bb-pages:open", url: "https://example.com/x y" })).toEqual({ type: "open", url: "https://example.com/x%20y" });
    expect(readFrameMessage({ type: "bb-pages:open", url: "HTTP://Example.com" })).toEqual({ type: "open", url: "http://example.com/" });
    for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "/relative", "", `https://example.com/${"a".repeat(9_000)}`, 42]) {
      expect(readFrameMessage({ type: "bb-pages:open", url })).toBeNull();
    }
    expect(readFrameMessage({ type: "bb-pages:page", url: "/api/v1/plugins/pages/http/a?id=x" })).toEqual({ type: "page", url: "/api/v1/plugins/pages/http/a?id=x" });
    expect(readFrameMessage({ type: "bb-pages:ready" })).toEqual({ type: "ready" });
    for (const url of [42, `/${"a".repeat(9_000)}`]) expect(readFrameMessage({ type: "bb-pages:page", url })).toBeNull();
    for (const data of [null, "bb-pages:open", { type: "bb-pages:theme", theme: "dark" }, { type: "other", url: "https://example.com" }]) expect(readFrameMessage(data)).toBeNull();
  });

  it("reads a submitted form, and answers a bad one only when it can name it", () => {
    const form = { submissionId: "f0000001", formKey: "plan", formTitle: " Plan ", action: null, answers: [{ name: "areas", label: "Areas", value: ["api"] }] };
    expect(readFrameMessage({ type: "bb-pages:submit", ...form })).toEqual({ type: "submit", submission: { ...form, formTitle: "Plan" } });
    expect(readFrameMessage({ type: "bb-pages:submit", ...form, answers: [{ name: "x", label: "x", value: 3 }] })).toEqual({ type: "submit-invalid", submissionId: "f0000001", message: "The form could not be read." });
    expect(readFrameMessage({ type: "bb-pages:submit", ...form, extra: 1 })).toMatchObject({ type: "submit-invalid" });
    for (const submissionId of [undefined, "short", "has space!", 7]) expect(readFrameMessage({ type: "bb-pages:submit", ...form, submissionId, answers: "x" })).toBeNull();
  });
});

describe("window cache", () => {
  const Page = directiveComponent("page");
  const cardProps = { attributes: { id: pageId, version: v2 }, message, source: "::page{}", openWorkspaceFile: null };
  const Cards = ({ count }: { count: number }) => <>{Array.from({ length: count }, (_, index) => <Page key={index} {...cardProps} />)}</>;
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });

  it("fetches a page once for all its cards, not again on remount, and once per change", async () => {
    const calls = vi.fn(getPage);
    const slot = renderSlot({ component: Cards }, { count: 3 } as never, { rpc: { getPage: calls } as never });
    await waitFor(() => expect(slot.getAllByTitle("Preview: Landing intent")).toHaveLength(3));
    expect(calls).toHaveBeenCalledTimes(1);
    // A card scrolled out and back in while another stays mounted reads the cache.
    slot.rerender(<Cards count={1} />);
    slot.rerender(<Cards count={3} />);
    expect(slot.getAllByTitle("Preview: Landing intent")).toHaveLength(3);
    await settle();
    expect(calls).toHaveBeenCalledTimes(1);
    await slot.behavior.emitRealtime(REALTIME_CHANNEL, { pageId, versionId: v2 });
    await waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
    await settle();
    expect(calls).toHaveBeenCalledTimes(2);
    slot.lifecycle.unmount();
  });

  it("refetches after a realtime reconnect, when signals may have been missed", async () => {
    const calls = vi.fn(getPage);
    const slot = renderSlot(pageSlot, cardProps, { rpc: { getPage: calls } as never });
    await slot.findByText("v2");
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    await waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
    slot.lifecycle.unmount();
  });

  it("refreshes a live file card only for its own file or page", async () => {
    const resolveFile = vi.fn(() => ({ sourceKey: "storage:thread-a:t3/demo.md", previewUrl: "/api/v1/plugins/pages/http/file?x", page: null }));
    const slot = renderSlot({ component: directiveComponent("inline-vis") }, { attributes: { file: "t3/demo.md", source: "thread-storage" }, message, source: "::inline-vis{}", openWorkspaceFile: null }, { rpc: { resolveFile } as never });
    await slot.findByTitle("Preview: t3/demo.md");
    await slot.behavior.emitRealtime(REALTIME_CHANNEL, { pageId: "123e4567-e89b-42d3-a456-426614174999", sourceKey: "storage:thread-a:other.md" });
    await settle();
    expect(resolveFile).toHaveBeenCalledTimes(1);
    await slot.behavior.emitRealtime(REALTIME_CHANNEL, { pageId: "123e4567-e89b-42d3-a456-426614174999", sourceKey: "storage:thread-a:t3/demo.md" });
    await waitFor(() => expect(resolveFile).toHaveBeenCalledTimes(2));
    slot.lifecycle.unmount();
  });
});

describe("side panel", () => {
  it("registers the Pages thread action tab via experimental_tab", () => {
    expect(panel).toMatchObject({ id: "page", title: "Pages", layout: "flush", context: { kind: "thread" }, availability: "action" });
  });

  async function openMenu(slot: RenderedSlot) {
    const trigger = await slot.findByRole("button", { name: "Version 2. Page menu" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    return slot.findByRole("menu");
  }

  it("previews an older version from the version menu and returns to latest", async () => {
    const slot = renderSlot(panel, { threadId: "thread-a", environment: null, params: { pageId } }, { rpc: { getPage } as never, codeTheme: { mode: "dark" } });
    expect((await slot.findByTitle("Landing intent, version 2")).getAttribute("src")).toContain(`id=${v2}&theme=dark`);
    await openMenu(slot);
    fireEvent.click(slot.getByRole("menuitemradio", { name: /v1.*draft/u }));
    const older = await slot.findByTitle("Landing intent, version 1");
    expect(older.getAttribute("src")).toContain(`id=${v1}`);
    expect(slot.getByText("Viewing v1")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Back to latest" }));
    await slot.findByTitle("Landing intent, version 2");
    slot.lifecycle.unmount();
  });

  it("loads folder page links into its own frame, keeping the theme, and ignores other routes", async () => {
    const slot = renderSlot(panel, { threadId: "thread-a", environment: null, params: { pageId } }, { rpc: { getPage } as never, codeTheme: { mode: "dark" } });
    const frame = await slot.findByTitle("Landing intent, version 2") as HTMLIFrameElement;
    const post = (url: string) => act(() => { window.dispatchEvent(new MessageEvent("message", { data: { type: "bb-pages:page", url }, source: frame.contentWindow })); });
    const base = `${window.location.origin}/api/v1/plugins/pages/http`;
    post(`${base}/file?threadId=x`);
    post(`https://evil.example/api/v1/plugins/pages/http/a?id=${v2}`);
    post(`${base}/v?id=${v1}`);
    expect(frame.getAttribute("src")).toBe(`/api/v1/plugins/pages/http/v?id=${v2}&theme=dark`);
    post(`${base}/a?id=${v2}&path=about.html&frame=card#team`);
    expect(frame.getAttribute("src")).toBe(`/api/v1/plugins/pages/http/a?id=${v2}&path=about.html&theme=dark#team`);
    expect(slot.inspection.navigateCalls).toEqual([]);
    slot.lifecycle.unmount();
  });

  it("renames the page inline", async () => {
    const renamePage = vi.fn(({ title }: { title: string }) => detail(v2, { page: { ...detail().page, title } }));
    const slot = renderSlot(panel, { threadId: "thread-a", environment: null, params: { pageId } }, { rpc: { getPage, renamePage } as never });
    await openMenu(slot);
    fireEvent.click(slot.getByRole("menuitem", { name: "Rename" }));
    const input = await slot.findByRole("textbox", { name: "Page title" });
    fireEvent.change(input, { target: { value: "  Visitor intent  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(renamePage).toHaveBeenCalledTimes(1));
    expect(renamePage).toHaveBeenCalledWith({ pageId, title: "Visitor intent" });
    slot.lifecycle.unmount();
  });

  it("keeps focus in Rename and returns it to the page menu on Escape without saving", async () => {
    const renamePage = vi.fn();
    const slot = renderSlot(panel, { threadId: "thread-a", environment: null, params: { pageId } }, { rpc: { getPage, renamePage } as never });
    await openMenu(slot);
    fireEvent.click(slot.getByRole("menuitem", { name: "Rename" }));
    const input = await slot.findByRole("textbox", { name: "Page title" });
    await waitFor(() => expect(slot.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "Unsaved title" } });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(slot.queryByRole("textbox", { name: "Page title" })).toBeNull());
    expect(document.activeElement).toBe(slot.getByRole("button", { name: "Version 2. Page menu" }));
    expect(renamePage).not.toHaveBeenCalled();
    slot.lifecycle.unmount();
  });

  it("sends feedback on the shown version to the panel's thread, and shows an archived thread's message", async () => {
    const sendFeedback = vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: "thread-archived", message: "That thread is archived." })
      .mockResolvedValueOnce({ ok: true });
    const slot = renderSlot(panel, { threadId: "thread-b", environment: null, params: { pageId } }, { rpc: { getPage, sendFeedback } as never });
    fireEvent.click(await slot.findByRole("button", { name: "Send feedback" }));
    const box = await slot.findByRole("textbox", { name: "Feedback" });
    expect((slot.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, { target: { value: "Bigger chart" } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    expect((await slot.findByRole("alert")).textContent).toBe("That thread is archived.");
    fireEvent.click(slot.getByRole("button", { name: "Send" }));
    await slot.findByText("Feedback sent to the thread.");
    expect(sendFeedback.mock.calls).toEqual([[{ pageId, versionId: v2, threadId: "thread-b", text: "Bigger chart" }], [{ pageId, versionId: v2, threadId: "thread-b", text: "Bigger chart" }]]);
    expect(slot.queryByRole("textbox", { name: "Feedback" })).toBeNull();
    slot.lifecycle.unmount();
  });

  it("offers no feedback box on producer pages", async () => {
    const producerPage = () => detail(v2, { page: { ...detail().page, producer: "pr-review", producerKey: "k" } });
    const slot = renderSlot(panel, { threadId: "thread-a", environment: null, params: { pageId } }, { rpc: { getPage: producerPage } as never });
    await slot.findByRole("button", { name: "Review actions" });
    expect(slot.queryByRole("button", { name: "Send feedback" })).toBeNull();
    slot.lifecycle.unmount();
  });

  it("deletes only after confirmation", async () => {
    const deletePage = vi.fn(() => ({ ok: true }));
    const slot = renderSlot(panel, { threadId: "thread-a", environment: null, params: { pageId } }, { rpc: { getPage, deletePage } as never });
    await openMenu(slot);
    fireEvent.click(slot.getByRole("menuitem", { name: "Delete…" }));
    const dialog = await slot.findByRole("alertdialog");
    expect(dialog.textContent).toContain("2 versions");
    expect(deletePage).not.toHaveBeenCalled();
    fireEvent.click(slot.getByRole("button", { name: "Delete" }));
    await slot.findByText("Page deleted.");
    expect(deletePage).toHaveBeenCalledWith({ pageId });
    slot.lifecycle.unmount();
  });
});

describe("library", () => {
  /** Opens a filter menu and picks one of its options. The menu renders in a portal, outside the slot. */
  const pick = async (slot: RenderedSlot, trigger: string, option: string) => {
    fireEvent.keyDown(await slot.findByRole("button", { name: trigger }), { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitemradio", { name: option }));
  };
  const library = app.navPanels.find(({ id }) => id === "pages")!;
  const item = { page: detail().page, version: summaries[1], share: null, previewUrl: `/api/v1/plugins/pages/http/v?id=${v2}` };

  it("filters by project and pages through results", async () => {
    const listPages = vi.fn(({ offset }: { offset: number }) => ({ pages: [{ ...item, page: { ...item.page, id: offset ? v1 : pageId, title: offset ? "Second" : "First" } }], nextOffset: offset ? null : 1 }));
    const slot = renderSlot(library, { subPath: "" }, { rpc: { listPages } as never, sidebarThreads: { projects: [{ id: "project-1", name: "Growth", isPersonal: false, href: "", settingsHref: "" }] } });
    await slot.findByText("First");
    expect(slot.getByText("Growth", { selector: "h2" })).toBeTruthy();
    const preview = await slot.findByTitle("Preview of First");
    expect(preview.getAttribute("src")).toContain("frame=card");
    expect(preview.getAttribute("scrolling")).toBe("no");
    fireEvent.click(slot.getByRole("button", { name: "Load more" }));
    await slot.findByText("Second");
    await pick(slot, "Project: All projects", "Growth");
    await waitFor(() => expect(listPages).toHaveBeenLastCalledWith({ offset: 0, projectId: "project-1" }));
    fireEvent.click(await slot.findByRole("button", { name: "Open First" }));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", path: "pages", options: { subPath: pageId } });
    slot.lifecycle.unmount();
  });

  it("shows logical folders and filters within a project", async () => {
    const listPages = vi.fn(() => ({ pages: [{ ...item, page: { ...item.page, folderPath: "Reports/Weekly" } }], nextOffset: null }));
    const listFolders = vi.fn(() => ({ folders: [{ projectId: "project-1", path: "Reports/Weekly", count: 1 }] }));
    const slot = renderSlot(library, { subPath: "" }, { rpc: { listPages, listFolders } as never, sidebarThreads: { projects: [{ id: "project-1", name: "Growth", isPersonal: false, href: "", settingsHref: "" }] } });
    await slot.findByText("Growth / Reports/Weekly");
    await pick(slot, "Project: All projects", "Growth");
    await pick(slot, "Folder: All folders", "Reports/Weekly (1)");
    await waitFor(() => expect(listPages).toHaveBeenLastCalledWith({ offset: 0, projectId: "project-1", folder: "Reports/Weekly" }));
    slot.lifecycle.unmount();
  });

  it("opens the ?page= deep link in the panel view and shows an empty state", async () => {
    window.history.replaceState({}, "", `/plugins/pages/pages?page=${pageId}`);
    try {
      const linked = renderSlot(library, { subPath: "" }, { rpc: { getPage, listPages: () => ({ pages: [], nextOffset: null }) } as never });
      await linked.findByTitle("Landing intent, version 2");
      linked.lifecycle.unmount();
    } finally {
      window.history.replaceState({}, "", "/");
    }
    const empty = renderSlot(library, { subPath: "" }, { rpc: { listPages: () => ({ pages: [], nextOffset: null }) } as never });
    await empty.findByText(/No pages yet/u);
    empty.lifecycle.unmount();
  });
});

describe("openui-lang fences", () => {
  const fence = app.codeFenceRenderers.find(({ id }) => id === "pages-spec")!;
  const Original = () => <pre>original code block</pre>;
  const program = `root = Stack([title, note, stats, table, progress, form])
title = Heading("Launch check")
note = Callout("warning", "Two blockers", "Fix them before Friday.")
stats = Stats([Stat("Signups", 1240, "+12%", "up"), Stat("Churn", "2.1%")])
table = Table(["Task", "Days"], [["Copy", 2], ["QA", null]])
progress = Progress("Done", 3, 5)
form = Form("launch", [Text("Pick a plan.", "muted"), Choice("channel", ["Email", "Ads"], "Channel"), Slider("budget", 0, 100, 5, "Budget"), Toggle("notify", "Notify me"), Input("note", "Note")], [Button("Approve")])`;
  const props = (code: string, status: "closed" | "streaming" = "closed") => ({ code, language: "openui-lang", status, index: 0, message, Original });
  const views = `root = Stack([tabs])
tabs = Tabs([Tab("Trend", [chart]), Tab("Code", [Code("const a = 1", "ts"), Diff("@@ -1 +1 @@\\n-a\\n+b", "src/a.ts")])])
chart = Chart("bar", ["Mon", "Tue"], [Series("Signups", [4, 9]), Series("Churn", [1, 2])])`;
  // Fence state lives in localStorage under the message id, so each test starts clean.
  beforeEach(() => {
    localStorage.clear();
    // jsdom has no layout observer; native viewer layout is checked in the browser smoke.
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
  });

  it("claims openui-lang and openui, not GenUI's ui", () => {
    expect(fence.languages).toEqual(["openui-lang", "openui"]);
  });

  it("renders every component of a finished fence", async () => {
    const slot = renderSlot(fence, props(program));
    expect(await slot.findByText("Launch check")).toBeTruthy();
    for (const text of ["Two blockers", "1240", "+12%", "QA", "3 / 5", "Pick a plan.", "Email", "Notify me", "Approve"]) expect(slot.getByText(text)).toBeTruthy();
    expect(slot.getByRole("progressbar", { name: "Done" })).toBeTruthy();
    expect(slot.queryByText("original code block")).toBeNull();
    slot.lifecycle.unmount();
  });

  it("renders each streaming prefix without falling back", () => {
    for (const source of [program, views]) {
      for (let end = 1; end <= source.length; end += 7) {
        const slot = renderSlot(fence, props(source.slice(0, end), "streaming"));
        expect(slot.queryByText("original code block")).toBeNull();
        slot.lifecycle.unmount();
      }
    }
  });

  it("switches tabs and renders charts, code, and diffs with BB's viewers", async () => {
    const slot = renderSlot(fence, props(views));
    const chart = await slot.findByRole("img", { name: "Bar chart of Signups, Churn over Mon, Tue" });
    // Built-in SVG renderer draws each series synchronously with BB theme tokens.
    expect(chart.querySelectorAll("[data-chart-series]")).toHaveLength(2);
    expect(slot.getByText("Churn")).toBeTruthy();
    const codeTab = slot.getByRole("tab", { name: "Code" });
    fireEvent.keyDown(slot.getByRole("tab", { name: "Trend" }), { key: "ArrowRight" });
    expect(codeTab.getAttribute("aria-selected")).toBe("true");
    expect(slot.queryByRole("img")).toBeNull();
    slot.lifecycle.unmount();
  });

  it("rounds the chart scale up to 1, 2, 2.5, or 5 times a power of ten", async () => {
    const { niceMax } = await import("./app/spec/groups/charts.js");
    expect([0, 0.3, 7, 9, 11, 240, 5000].map(niceMax)).toEqual([1, 0.5, 10, 10, 20, 250, 5000]);
  });

  it("writes object answers as JSON in the sent message", async () => {
    const { messageFor } = await import("./app/spec/answers.js");
    const event = { humanFriendlyMessage: "Save", formName: "f", formState: { f: { rows: { value: [{ item: "Tea", qty: 2 }] }, tags: { value: ["a", "b"] } } } };
    expect(messageFor(event as never)).toBe(`Save\n- Rows: {"item":"Tea","qty":2}\n- Tags: a, b`);
  });

  it("sends the clicked button and the form's answers to the thread", async () => {
    const send = vi.fn().mockResolvedValue({});
    const updatePluginMetadata = vi.fn().mockResolvedValue({});
    const slot = renderSlot(fence, props(program), { sdk: { threads: { send, updatePluginMetadata } } as never });
    fireEvent.click(await slot.findByText("Ads"));
    fireEvent.change(slot.getByRole("slider"), { target: { value: "35" } });
    fireEvent.click(slot.getByRole("switch", { name: "Notify me" }));
    fireEvent.click(slot.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const [{ threadId, mode, input }] = send.mock.calls[0];
    expect({ threadId, mode }).toEqual({ threadId: "thread-a", mode: "queue-if-active" });
    // The bubble shows the answers; the agent also gets the full reply in a part only it sees.
    // Approve is the form's only button, so its label chose nothing and is left out.
    expect(input[0]).toEqual({ type: "text", text: "Channel: Ads · Budget: 35 · Notify me: Yes", mentions: [] });
    expect(input[1].visibility).toBe("agent-only");
    expect(input[1].text.split("\n")).toEqual(["Reply to a card:", "- Channel: Ads", "- Budget: 35", "- Notify me: Yes"]);
    // The reply is recorded first, keyed by its text and time, so the header over the sent message can find its card.
    const [{ set }] = updatePluginMetadata.mock.calls[0];
    const [record] = Object.values(set as Record<string, { at: number }>);
    expect(Object.keys(set)).toEqual([replyKey(input[0].text, record.at)]);
    expect(slot.container.querySelector(`[data-pages-fence="${Object.values(set as Record<string, { source: string }>)[0].source}"]`)).toBeTruthy();
    // Sent: the form locks, so a second click sends nothing, and it stays locked after a reload.
    const approve = slot.getByRole("button", { name: "Approve" });
    expect(approve.hasAttribute("disabled")).toBe(true);
    expect(approve.getAttribute("aria-pressed")).toBe("true");
    expect(slot.getByRole("slider").hasAttribute("disabled")).toBe(true);
    fireEvent.click(approve);
    expect(send).toHaveBeenCalledTimes(1);
    slot.lifecycle.unmount();
    const reloaded = renderSlot(fence, props(program), { sdk: { threads: { send } } as never });
    expect((await reloaded.findByRole("button", { name: "Approve" })).hasAttribute("disabled")).toBe(true);
    fireEvent.click(reloaded.getByRole("button", { name: "Edit answers" }));
    expect(reloaded.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);
    reloaded.lifecycle.unmount();
  });

  it("unlocks the form when the send fails", async () => {
    const send = vi.fn().mockRejectedValue(new Error("offline"));
    const slot = renderSlot(fence, props(program), { sdk: { threads: { send } } as never });
    fireEvent.click(await slot.findByRole("button", { name: "Approve" }));
    expect(await slot.findByText("offline")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);
    slot.lifecycle.unmount();
  });


  it("keeps gallery replies local and searches across categories", async () => {
    const gallery = app.navPanels.find(({ id }) => id === "pages")!;
    const send = vi.fn();
    const slot = renderSlot(gallery, { subPath: "components" }, { sdk: { threads: { send } } as never });
    fireEvent.keyDown(await slot.findByRole("button", { name: "Component category: Layout" }), { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitemradio", { name: "Inputs" }));
    const approve = slot.getAllByRole("button", { name: "Approve" })[0] as HTMLButtonElement;
    fireEvent.click(approve);
    await waitFor(() => expect(approve.disabled).toBe(true));
    expect(send).not.toHaveBeenCalled();
    fireEvent.change(slot.getByRole("searchbox", { name: "Search components" }), { target: { value: "diff" } });
    expect(slot.getByRole("region", { name: "Diff" })).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("shows the gallery in the shared-site look, where replies are read-only", async () => {
    const gallery = app.navPanels.find(({ id }) => id === "pages")!;
    const slot = renderSlot(gallery, { subPath: "components" });
    fireEvent.keyDown(await slot.findByRole("button", { name: "Component category: Layout" }), { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitemradio", { name: "Inputs" }));
    expect((slot.getAllByRole("button", { name: "Approve" })[0] as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(slot.getByRole("radio", { name: "Site" }));
    expect(slot.getByRole("radio", { name: "Site" }).getAttribute("aria-checked")).toBe("true");
    expect((slot.getAllByRole("button", { name: "Approve" })[0] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(slot.getByRole("radio", { name: "BB" }));
    expect((slot.getAllByRole("button", { name: "Approve" })[0] as HTMLButtonElement).disabled).toBe(false);
    slot.lifecycle.unmount();
  });

  it("shows BB's code block for a finished fence that does not parse", async () => {
    const slot = renderSlot(fence, props("this is not openui"));
    expect(await slot.findByText("original code block")).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("offers quiet card actions for side panel, reset, copy, and source toggle without PNG export", async () => {
    const send = vi.fn().mockResolvedValue({});
    const slot = renderSlot(fence, props(program), { sdk: { threads: { send, updatePluginMetadata: vi.fn().mockResolvedValue({}) } } as never });
    fireEvent.click(await slot.findByText("Ads"));
    fireEvent.click(slot.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(slot.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(true));

    const openCardMenu = async () => {
      fireEvent.keyDown(slot.getByRole("button", { name: "Card actions" }), { key: "Enter" });
      await slot.findByRole("menu");
    };

    await openCardMenu();
    expect(slot.queryByRole("menuitem", { name: /png|image/i })).toBeNull();

    fireEvent.click(slot.getByRole("menuitem", { name: "Open in side panel" }));
    expect(slot.inspection.experimental_panelCalls.at(-1)).toMatchObject({
      method: "openTab",
      options: {
        tab: { id: "page", context: { kind: "thread" }, availability: "action" },
        title: "Launch check",
        params: { specCode: program, specLanguage: "openui-lang", threadId: "thread-a", fenceKey: "m1#openui-lang#0", specTitle: "Launch check" },
      },
    });

    await openCardMenu();
    fireEvent.click(slot.getByRole("menuitem", { name: "Copy source" }));
    await waitFor(() => expect(slot.inspection.experimental_clipboardWrites).toEqual([{ text: program }]));

    await openCardMenu();
    fireEvent.click(slot.getByRole("menuitem", { name: "Show source" }));
    expect(slot.getByText("original code block")).toBeTruthy();

    await openCardMenu();
    fireEvent.click(slot.getByRole("menuitem", { name: "Hide source" }));
    expect(slot.queryByText("original code block")).toBeNull();

    await openCardMenu();
    fireEvent.click(slot.getByRole("menuitem", { name: "Reset inputs" }));
    await waitFor(() => expect(slot.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false));
    slot.lifecycle.unmount();
  });

  it("opens openui-lang cards inside the thread panel", async () => {
    const slot = renderSlot(panel, {
      threadId: "thread-a",
      environment: null,
      params: { specCode: program, specLanguage: "openui-lang", threadId: "thread-a", fenceKey: "m1#openui-lang#0", specTitle: "Launch check" },
    });
    expect(await slot.findByRole("heading", { name: "Launch check", level: 2 })).toBeTruthy();
    expect(slot.getByRole("button", { name: "Approve" })).toBeTruthy();
    fireEvent.keyDown(slot.getByRole("button", { name: "Card actions" }), { key: "Enter" });
    await slot.findByRole("menu");
    expect(slot.queryByRole("menuitem", { name: "Open in side panel" })).toBeNull();
    expect(slot.getByRole("menuitem", { name: "Reset inputs" })).toBeTruthy();
    slot.lifecycle.unmount();
  });
});

describe("Pages actions, commands, and page-ask picker", () => {
  it("registers Show as Pages UI on assistant messages and the composer command", async () => {
    const messageAction = app.messageActions.find(({ id }) => id === "pages-as-ui")!;
    const command = app.composerCommands.find(({ id }) => id === "pages-show-ui")!;
    expect(messageAction).toBeDefined();
    expect(command).toBeDefined();

    const send = vi.fn().mockResolvedValue({});
    const confirm = vi.fn();
    const ctx = experimental_makeActionContext({ sdk: { threads: { send } } as never });

    expect(messageAction.experimental_item!({
      ...ctx,
      data: undefined,
      requestEdit: null,
      message: { id: "u1", threadId: "thread-a", role: "user", text: "Hi", sourceSeqEnd: 1, experimental_messageSeq: 1, experimental_settled: true, experimental_attachments: [], experimental_imageUrls: [] } as never,
    })).toBeNull();

    const evaluated = messageAction.experimental_item!({
      ...ctx,
      data: undefined,
      requestEdit: null,
      message: { id: "a1", threadId: "thread-a", role: "assistant", text: "Here are three options...", sourceSeqEnd: 2, experimental_messageSeq: 2, experimental_settled: true, experimental_attachments: [], experimental_imageUrls: [] } as never,
    })!;
    expect(evaluated.label).toBe("Show as Pages UI");
    await evaluated.run({ invokedFrom: "button", confirm });
    expect(send).toHaveBeenCalledWith({
      threadId: "thread-a",
      mode: "queue-if-active",
      input: [{ type: "text", text: expect.stringContaining("openui-lang"), mentions: [] }],
    });
    expect(confirm).toHaveBeenCalledTimes(1);

    await command.run({
      ...ctx,
      composer: { scope: { kind: "thread", threadId: "thread-b", projectId: "project-1", environmentId: null } } as never,
    });
    expect(send).toHaveBeenCalledWith({
      threadId: "thread-b",
      mode: "queue-if-active",
      input: [{ type: "text", text: expect.stringContaining("openui-lang"), mentions: [] }],
    });
  });

  it("renders page-ask forms and submits structured values or skips", async () => {
    const askSlot = app.pendingInteractions.find(({ id }) => id === "page-ask")!;
    expect(askSlot).toBeDefined();
    const submit = vi.fn().mockResolvedValue(undefined);
    const cancel = vi.fn().mockResolvedValue(undefined);
    const formCode = 'root = Form("pick", [Choice("env", ["Staging", "Prod"], "Environment")], [Button("Continue")])';

    const slot = renderSlot(askSlot, {
      interaction: {
        id: "ask-1",
        threadId: "thread-a",
        title: "Pick environment",
        payload: { language: "openui-lang", code: formCode },
        createdAt: 1,
        expiresAt: null,
      },
      submit,
      cancel,
    });

    fireEvent.click(await slot.findByText("Prod"));
    fireEvent.click(slot.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith({
      button: "Continue",
      summary: "Prod",
      values: { env: "Prod" },
    }));

    fireEvent.click(slot.getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    slot.lifecycle.unmount();
  });

  it("uploads pasted images and dropped files in inline SpecFence Forms and sends localImage/localFile parts, and cancels locally without sending", async () => {
    const send = vi.fn().mockResolvedValue({});
    const get = vi.fn().mockResolvedValue({ projectId: "proj-1" });
    const updatePluginMetadata = vi.fn().mockResolvedValue({});
    const upload = vi.fn(async ({ filename, mimeType }: { filename: string; mimeType?: string }) => ({
      type: mimeType?.startsWith("image/") ? ("localImage" as const) : ("localFile" as const),
      path: `att/${filename}`,
      name: filename,
      mimeType,
      sizeBytes: 128,
      sourceProjectId: "proj-1",
    }));
    const fence = app.codeFenceRenderers.find(({ id }) => id === "pages-spec")!;
    const Original = () => <pre>orig</pre>;
    const formCode = 'root = Form("review", [OptionCards("status", ["Looks good", "Needs changes"], "Review", true)], [Button("Continue")])';
    const slot = renderSlot(
      fence,
      { code: formCode, language: "openui-lang", status: "closed", index: 0, message, Original },
      { sdk: { threads: { send, get, updatePluginMetadata }, projects: { attachments: { upload } } } as never },
    );

    const notes = await slot.findByLabelText("Additional comments (optional)");
    fireEvent.click(slot.getByText("Needs changes"));
    fireEvent.change(notes, { target: { value: "See screenshot of spacing bug" } });

    const shot = new File([new Uint8Array([1, 2, 3])], "spacing.png", { type: "image/png" });
    fireEvent.paste(notes, {
      clipboardData: { items: [{ kind: "file", getAsFile: () => shot }], files: [shot], getData: () => "" },
    });
    const log = new File(["trace"], "debug.txt", { type: "text/plain" });
    fireEvent.drop(slot.getByRole("form", { name: "review" }), {
      dataTransfer: { files: [log], types: ["Files"] },
    });

    expect(await slot.findByText("spacing.png")).toBeTruthy();
    expect(await slot.findByText("debug.txt")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Continue" }));

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const [{ input }] = send.mock.calls[0];
    expect(input).toEqual(expect.arrayContaining([
      { type: "text", text: expect.stringContaining("Additional comments: See screenshot of spacing bug"), mentions: [] },
      { type: "localImage", path: "att/spacing.png", sourceProjectId: "proj-1" },
      { type: "localFile", path: "att/debug.txt", name: "debug.txt", mimeType: "text/plain", sizeBytes: 128, sourceProjectId: "proj-1" },
    ]));
    slot.lifecycle.unmount();

    // Cancel dismisses the card locally without firing sdk.threads.send.
    localStorage.clear();
    send.mockClear();
    const cancelSlot = renderSlot(
      fence,
      { code: formCode, language: "openui-lang", status: "closed", index: 1, message, Original },
      { sdk: { threads: { send, get, updatePluginMetadata }, projects: { attachments: { upload } } } as never },
    );
    fireEvent.click(await cancelSlot.findByRole("button", { name: "Cancel" }));
    expect(send).not.toHaveBeenCalled();
    expect((await cancelSlot.findByRole("status")).textContent).toContain("Cancelled");
    fireEvent.click(cancelSlot.getByRole("button", { name: "Reopen" }));
    expect(cancelSlot.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false);
    cancelSlot.lifecycle.unmount();
  });

  it("forwards built-in Cancel, Additional comments, and attachments from page-ask forms", async () => {
    const askSlot = app.pendingInteractions.find(({ id }) => id === "page-ask")!;
    const submit = vi.fn().mockResolvedValue(undefined);
    const cancel = vi.fn().mockResolvedValue(undefined);
    const get = vi.fn().mockResolvedValue({ projectId: "proj-1" });
    const upload = vi.fn(async ({ filename }: { filename: string }) => ({
      type: "localImage" as const,
      path: `att/${filename}`,
      name: filename,
      mimeType: "image/png",
      sizeBytes: 64,
      sourceProjectId: "proj-1",
    }));
    const formCode = 'root = Form("pick", [Choice("env", ["Staging", "Prod"], "Environment")], [Button("Continue")])';
    const slot = renderSlot(
      askSlot,
      {
        interaction: { id: "ask-2", threadId: "thread-a", title: "Pick env", payload: { language: "openui-lang", code: formCode }, createdAt: 1, expiresAt: null },
        submit,
        cancel,
      },
      { sdk: { threads: { get }, projects: { attachments: { upload } } } as never },
    );

    const notes = await slot.findByLabelText("Additional comments (optional)");
    fireEvent.click(slot.getByText("Staging"));
    fireEvent.change(notes, { target: { value: "Verify banner first" } });
    const shot = new File([new Uint8Array([9])], "banner.png", { type: "image/png" });
    fireEvent.paste(notes, {
      clipboardData: { items: [{ kind: "file", getAsFile: () => shot }], files: [shot], getData: () => "" },
    });
    expect(await slot.findByText("banner.png")).toBeTruthy();

    fireEvent.click(slot.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      button: "Continue",
      values: { env: "Staging", additionalComments: "Verify banner first" },
      attachments: [{ type: "localImage", path: "att/banner.png", name: "banner.png", mimeType: "image/png", sizeBytes: 64, sourceProjectId: "proj-1" }],
    })));

    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    slot.lifecycle.unmount();
  });
});

describe("Wave 2 live state, polling, and pinned cards", () => {
  const Original = () => <pre>original code block</pre>;
  const fence = app.codeFenceRenderers.find(({ id }) => id === "pages-spec")!;
  const pinnedHeader = app.threadHeaderRows.find(({ id }) => id === "pages-pins")!;
  const props = (code: string, status: "closed" | "streaming" = "closed") => ({ code, language: "openui-lang", status, index: 0, message, Original });

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
  });

  it("supports live polling controls, pause/resume catch-up, cooldown, and KV realtime refresh", async () => {
    vi.useFakeTimers();
    try {
      let kvSeq = 0;
      const specTool = vi.fn(async ({ tool }: { tool: string }) => {
        kvSeq += 1;
        if (tool === "kv_get") return { ok: true, data: { key: "status-note", scope: "project", found: true, value: `KV v${kvSeq}`, updatedAt: "2026-12-16T00:00:00.000Z" } };
        return { ok: true, data: {} };
      });
      const kvCode = 'note = Query("kv_get", {key: "status-note", scope: "project"}, {found: false, value: null}, 10)\nroot = Text(note.found ? note.value : "Loading")';
      const slot = renderSlot(fence, props(kvCode), { rpc: { specTool } as never });
      const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

      await flush();
      expect(specTool).toHaveBeenCalledTimes(1);
      expect(slot.getByText("KV v1")).toBeTruthy();
      expect(slot.getByText("Live · 10s")).toBeTruthy();
      expect(slot.getByRole("button", { name: "Refresh data" }).querySelector('[data-icon="ArrowReloadHorizontal"]')).toBeTruthy();
      expect(slot.getByRole("button", { name: "Card actions" }).querySelector('[data-icon="MoreHorizontal"]')).toBeTruthy();

      // Pausing skips scheduled ticks without losing current data; resuming catches up.
      fireEvent.click(slot.getByRole("button", { name: "Pause auto-refresh" }));
      expect(slot.getByText("Paused")).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500); });
      expect(specTool).toHaveBeenCalledTimes(1);

      fireEvent.click(slot.getByRole("button", { name: "Resume auto-refresh" }));
      await flush();
      expect(specTool).toHaveBeenCalledTimes(2);
      expect(slot.getByText("KV v2")).toBeTruthy();

      // Manual refresh bypasses cooldown immediately.
      fireEvent.click(slot.getByRole("button", { name: "Refresh data" }));
      await flush();
      expect(specTool).toHaveBeenCalledTimes(3);
      expect(slot.getByText("KV v3")).toBeTruthy();

      // Realtime KV notification forces fresh reload automatically.
      await slot.behavior.emitRealtime(REALTIME_CHANNEL, { kind: "kv", scope: "project", scopeId: "project-1", key: "status-note" });
      await flush();
      expect(specTool).toHaveBeenCalledTimes(4);
      expect(slot.getByText("KV v4")).toBeTruthy();

      slot.lifecycle.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("unifies live polling and actions menu into one pill for live cards and keeps static cards hover-only", async () => {
    const specTool = vi.fn().mockResolvedValue({ ok: true, data: { found: true, value: "OK" } });

    const titledLive = renderSlot(
      fence,
      props('q = Query("kv_get", {key: "k"}, {found: false, value: null}, 15)\nroot = Card([Text(q.value ?? "")], "Live board")'),
      { rpc: { specTool } as never },
    );
    await waitFor(() => expect(titledLive.getByRole("heading", { name: "Live board" })).toBeTruthy());
    const pauseBtn = titledLive.getByRole("button", { name: "Pause auto-refresh" });
    const refreshBtn = titledLive.getByRole("button", { name: "Refresh data" });
    const liveMenuBtn = titledLive.getByRole("button", { name: "Card actions" });
    expect(liveMenuBtn.parentElement).toBe(pauseBtn.parentElement);
    expect(liveMenuBtn.parentElement).toBe(refreshBtn.parentElement);
    expect(liveMenuBtn.className).not.toContain("opacity-0");
    expect(titledLive.getByRole("heading", { name: "Live board" }).hasAttribute("data-spec-card-title")).toBe(true);
    expect(titledLive.container.querySelector("[data-pages-fence]")?.className).toContain("[&_[data-spec-card-title]]:pr-40");
    titledLive.lifecycle.unmount();

    const untitledLive = renderSlot(
      fence,
      props('q = Query("kv_get", {key: "k"}, {found: false, value: null}, 15)\nroot = Text(q.value ?? "")'),
      { rpc: { specTool } as never },
    );
    await waitFor(() => expect(untitledLive.getByRole("button", { name: "Pause auto-refresh" })).toBeTruthy());
    const unframedPill = untitledLive.getByRole("button", { name: "Card actions" }).parentElement!;
    expect(unframedPill).toBe(untitledLive.getByRole("button", { name: "Pause auto-refresh" }).parentElement);
    expect(unframedPill.parentElement?.className).toContain("justify-end");
    untitledLive.lifecycle.unmount();

    const staticCard = renderSlot(fence, props('root = Card([Text("Static body")], "Static board")'));
    await waitFor(() => expect(staticCard.getByRole("heading", { name: "Static board" })).toBeTruthy());
    expect(staticCard.getByRole("button", { name: "Card actions" }).className).toContain("opacity-0");
    staticCard.lifecycle.unmount();
  });

  it("hydrates and saves server spec state and clears it on Reset inputs", async () => {
    const formCode = 'root = Form("launch", [Choice("channel", ["Email", "Ads"], "Channel")], [Button("Approve")])';
    const getSpecState = vi.fn().mockResolvedValue({
      state: { launch: { channel: { value: "Ads", componentType: "Choice" } } },
      sent: { launch: "Approve" },
      updatedAt: "2026-12-16T00:00:00.000Z",
    });
    const saveSpecState = vi.fn().mockResolvedValue({ ok: true, updatedAt: "2026-12-16T00:00:01.000Z" });
    const clearSpecState = vi.fn().mockResolvedValue({ ok: true });

    const slot = renderSlot(fence, props(formCode), {
      rpc: { getSpecState, saveSpecState, clearSpecState } as never,
    });

    await waitFor(() => expect(slot.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(true));
    expect(slot.getByRole("button", { name: "Ads" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(slot.getByRole("button", { name: "Card actions" }), { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Reset inputs" }));
    await waitFor(() => expect(clearSpecState).toHaveBeenCalledWith({ threadId: "thread-a", fenceKey: "m1#openui-lang#0" }));
    expect(slot.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);

    fireEvent.click(slot.getByRole("button", { name: "Email" }));
    await waitFor(() => expect(saveSpecState).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "thread-a",
      fenceKey: "m1#openui-lang#0",
      state: expect.objectContaining({ launch: expect.anything() }),
    })));
    slot.lifecycle.unmount();
  });

  it("pins and unpins cards from the card menu", async () => {
    const pinCard = vi.fn(async (input) => ({ ...input, pinnedBy: "user", createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z" }));
    const unpinCard = vi.fn().mockResolvedValue({ ok: true });
    const listPins = vi.fn().mockResolvedValue({ pins: [] });
    const code = 'h = Heading("Ops status")\nroot = Stack([h, Text("OK")])';

    const slot = renderSlot(fence, props(code), { rpc: { listPins, pinCard, unpinCard } as never });
    await slot.findByText("Ops status");

    fireEvent.keyDown(slot.getByRole("button", { name: "Card actions" }), { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Pin to thread" }));
    await waitFor(() => expect(pinCard).toHaveBeenCalledWith({
      threadId: "thread-a",
      pinKey: "m1#openui-lang#0",
      title: "Ops status",
      code,
      language: "openui-lang",
    }));

    fireEvent.keyDown(slot.getByRole("button", { name: "Card actions" }), { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Unpin from thread" }));
    await waitFor(() => expect(unpinCard).toHaveBeenCalledWith({ threadId: "thread-a", pinKey: "m1#openui-lang#0" }));
    slot.lifecycle.unmount();
  });

  it("renders PinnedBar collapsed with no background fetches, expands live card, opens in panel, and unpins", async () => {
    expect(pinnedHeader).toBeDefined();

    const empty = renderSlot(pinnedHeader, { threadId: "thread-a", projectId: "project-1", environment: null }, {
      rpc: { listPins: async () => ({ pins: [] }) } as never,
    });
    await waitFor(() => expect(empty.container.firstChild).toBeNull());
    empty.lifecycle.unmount();

    const specTool = vi.fn().mockResolvedValue({ ok: true, data: { found: true, value: "Pinned live!" } });
    const unpinCard = vi.fn().mockResolvedValue({ ok: true });
    const pinCode = 'q = Query("kv_get", {key: "k"}, {found: false, value: null}, 10)\nroot = Text(q.found ? q.value : "Waiting")';
    const slot = renderSlot(pinnedHeader, { threadId: "thread-a", projectId: "project-1", environment: null }, {
      rpc: {
        listPins: async () => ({
          pins: [{
            threadId: "thread-a",
            pinKey: "board-1",
            title: "Live board",
            code: pinCode,
            language: "openui-lang",
            pinnedBy: "agent",
            createdAt: "2026-12-16T00:00:00.000Z",
            updatedAt: "2026-12-16T00:00:00.000Z",
          }],
        }),
        specTool,
        unpinCard,
      } as never,
    });

    const toggle = await slot.findByRole("button", { name: "Live board" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(specTool).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await slot.findByText("Pinned live!");
    expect(specTool).toHaveBeenCalledTimes(1);

    fireEvent.click(slot.getByRole("button", { name: "Open Live board in side panel" }));
    expect(slot.inspection.experimental_panelCalls.at(-1)).toMatchObject({
      method: "openTab",
      options: {
        tab: { id: "page", context: { kind: "thread" }, availability: "action" },
        title: "Live board",
        params: { specCode: pinCode, specLanguage: "openui-lang", threadId: "thread-a", fenceKey: "board-1", specTitle: "Live board" },
      },
    });

    fireEvent.click(slot.getByRole("button", { name: "Unpin Live board" }));
    await waitFor(() => expect(unpinCard).toHaveBeenCalledWith({ threadId: "thread-a", pinKey: "board-1" }));
    expect(slot.queryByRole("button", { name: "Live board" })).toBeNull();
    slot.lifecycle.unmount();
  });
});
