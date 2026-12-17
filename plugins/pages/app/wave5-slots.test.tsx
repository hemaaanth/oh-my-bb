// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { experimental_makeActionContext } from "@get-bb/plugin-sdk/testing";

vi.mock("./share/SharePopover.js", () => ({
  ShareButton: () => null,
  SharePopover: () => null,
  registerShareSlots: () => undefined,
}));

const stored: Record<string, string> = {};
Object.defineProperty(window, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => stored[key] ?? null,
    setItem: (key: string, value: string) => { stored[key] = value; },
    clear: () => { for (const key of Object.keys(stored)) delete stored[key]; },
  },
});

const app = await loadPluginApp(() => import("../app.js"));
const { resetPagesCache } = await import("./data.js");

const pageId = "123e4567-e89b-42d3-a456-426614174000";
const v1 = "123e4567-e89b-42d3-a456-426614174001";
const message = { id: "m1", threadId: "thread-a", turnId: "t1", projectId: "project-1" };
const Original = () => <pre>original code block</pre>;

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  resetPagesCache();
  vi.unstubAllGlobals();
});

describe("Wave 5 app slots and SpecFence BB-native actions", () => {
  it("handles @CopyText, @OpenPage, @OpenThread, and @PinCard inside SpecFence", async () => {
    const fence = app.codeFenceRenderers.find(({ id }) => id === "pages-spec")!;
    const pinCard = vi.fn(async ({ threadId, pinKey, title, code, language }) => ({
      threadId,
      pinKey,
      title,
      code,
      language: language ?? "openui-lang",
      pinnedBy: "user" as const,
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
    }));

    const code = [
      'root = Stack([',
      '  Heading("Action Center"),',
      '  Row([',
      '    Button("Copy", @CopyText("copied-secret-free")),',
      `    Button("UUIDPage", @OpenPage("${pageId}", "${v1}")),`,
      '    Button("SlugPage", @OpenPage("folder-view")),',
      '    Button("Thread", @OpenThread("thr_target", true)),',
      '    Button("Pin", @PinCard("Pinned From Card"))',
      '  ])',
      '])',
    ].join("\n");

    const slot = renderSlot(
      fence,
      { code, language: "openui-lang", status: "closed", index: 0, message, Original },
      {
        rpc: {
          getSpecState: async () => null,
          saveSpecState: async () => ({ ok: true, updatedAt: "2026-12-16T00:00:00.000Z" }),
          listPins: async () => ({ pins: [] }),
          pinCard,
        } as never,
      },
    );

    fireEvent.click(await slot.findByRole("button", { name: "Copy" }));
    await waitFor(() => expect(slot.inspection.experimental_clipboardWrites).toContainEqual({ text: "copied-secret-free" }));

    fireEvent.click(slot.getByRole("button", { name: "UUIDPage" }));
    expect(slot.inspection.experimental_panelCalls.at(-1)).toMatchObject({
      method: "openTab",
      options: {
        tab: { id: "page" },
        params: { pageId, versionId: v1 },
      },
    });

    fireEvent.click(slot.getByRole("button", { name: "SlugPage" }));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
      method: "toPluginPanel",
      path: "pages",
      options: { subPath: "folder-view" },
    });

    fireEvent.click(slot.getByRole("button", { name: "Thread" }));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toThread",
      threadId: "thr_target",
      options: { split: true },
    });

    fireEvent.click(slot.getByRole("button", { name: "Pin" }));
    await waitFor(() => expect(pinCard).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "thread-a",
      pinKey: "m1#openui-lang#0",
      title: "Pinned From Card",
    })));
    slot.lifecycle.unmount();
  });

  it("renders HomepageSection for recent pages and hides cleanly when empty", async () => {
    const section = app.homepageSections.find(({ id }) => id === "recent-pages")!;
    expect(section).toBeDefined();

    const populated = renderSlot(
      section,
      { projectId: "project-1" },
      {
        rpc: {
          listPages: async () => ({
            pages: [{
              page: {
                id: pageId, title: "Launch Summary", kind: "file", projectId: "project-1", folderPath: "Reports",
                sourceKey: null, producer: null, producerKey: null, currentVersionId: v1,
                createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z",
              },
              version: { id: v1, n: 3, label: null, createdAt: "2026-12-16T00:00:00.000Z" },
              share: { access: "password", status: "ready", url: "https://example.here.now/" },
              previewUrl: "/api/v1/plugins/pages/http/v?id=" + v1,
            }],
            nextOffset: null,
          }),
        } as never,
      },
    );

    const row = await populated.findByText("Launch Summary");
    expect(populated.getByText("v3")).toBeTruthy();
    fireEvent.click(row.closest("button")!);
    expect(populated.inspection.navigateCalls.at(-1)).toEqual({
      method: "toPluginPanel",
      path: "pages",
      options: { subPath: pageId },
    });

    fireEvent.click(populated.getByRole("button", { name: /Open library/u }));
    expect(populated.inspection.navigateCalls.at(-1)).toEqual({
      method: "toPluginPanel",
      path: "pages",
    });
    populated.lifecycle.unmount();

    const empty = renderSlot(
      section,
      { projectId: "project-1" },
      { rpc: { listPages: async () => ({ pages: [], nextOffset: null }) } as never },
    );
    await waitFor(() => expect(empty.container.innerHTML).toBe(""));
    empty.lifecycle.unmount();
  });

  it("renders OpenUiFileOpener live preview, toggles Source, and handles read errors", async () => {
    const opener = app.fileOpeners.find(({ id }) => id === "openui-preview")!;
    expect(opener).toBeDefined();
    expect(opener.extensions).toContain("openui");

    const preview = renderSlot(
      opener,
      {
        path: "dashboards/health.openui",
        source: { kind: "workspace", threadId: "thread-a", environmentId: "env-1", projectId: "project-1" },
        Original,
      },
      {
        rpc: {
          specTool: async () => ({ ok: true, data: 'root = Stat("Uptime", @Percent(999, 1000))' }),
        } as never,
      },
    );

    expect(await preview.findByText("99.9%")).toBeTruthy();
    fireEvent.click(preview.getByRole("tab", { name: "Source" }));
    expect(await preview.findByText("original code block")).toBeTruthy();
    preview.lifecycle.unmount();

    const failing = renderSlot(
      opener,
      {
        path: "dashboards/missing.openui",
        source: { kind: "workspace", threadId: "thread-a", environmentId: "env-1", projectId: "project-1" },
        Original,
      },
      {
        rpc: {
          specTool: async () => ({ ok: false, message: "No file at dashboards/missing.openui." }),
        } as never,
      },
    );
    expect(await failing.findByText("No file at dashboards/missing.openui.")).toBeTruthy();
    fireEvent.click(failing.getByRole("button", { name: "View source" }));
    expect(await failing.findByText("original code block")).toBeTruthy();
    failing.lifecycle.unmount();
  });

  it("batches threadSummaryCounts in ThreadBadges and skips empty threads", async () => {
    const meta = app.threadRowMetadata.find(({ id }) => id === "pages-counts")!;
    expect(meta).toBeDefined();

    const threadSummaryCounts = vi.fn(async () => ({
      counts: {
        thr_a: { pages: 1, pins: 0 },
        thr_b: { pages: 2, pins: 1 },
        thr_d: { pages: 10, pins: 2 },
      },
    }));

    const threads = [
      { id: "thr_a" } as never,
      { id: "thr_b" } as never,
      { id: "thr_c" } as never,
      { id: "thr_d" } as never,
    ];

    const slot = renderSlot(
      {
        component: () => {
          const data = meta.useData!({ threads });
          return (
            <div>
              {threads.map((t: { id: string }) => (
                <div key={t.id} data-thread={t.id}>
                  <meta.component thread={t as never} data={data} />
                </div>
              ))}
            </div>
          );
        },
      },
      {},
      { rpc: { threadSummaryCounts } as never },
    );

    const badgeA = await slot.findByLabelText("Pages: 1 page");
    expect(badgeA.textContent).toBe("1");
    expect(badgeA.textContent).not.toContain("page");

    const badgeB = slot.getByLabelText("Pages: 2 pages · 1 pin");
    expect(badgeB.textContent).toBe("3");

    const badgeD = slot.getByLabelText("Pages: 10 pages · 2 pins");
    expect(badgeD.textContent).toBe("9+");

    expect(slot.container.querySelector('[data-thread="thr_c"]')?.textContent).toBe("");
    expect(threadSummaryCounts).toHaveBeenCalledTimes(1);
    expect(threadSummaryCounts).toHaveBeenCalledWith({ threadIds: ["thr_a", "thr_b", "thr_c", "thr_d"] });
    slot.lifecycle.unmount();
  });

  it("registers all 3 commandPaletteAction entries with availability checks", async () => {
    const openLib = app.commands.find(({ id }) => id === "pages-open-library")!;
    const openPanel = app.commands.find(({ id }) => id === "pages-open-panel")!;
    const askDash = app.commands.find(({ id }) => id === "pages-new-dashboard")!;
    expect(openLib).toBeDefined();
    expect(openPanel).toBeDefined();
    expect(askDash).toBeDefined();

    const send = vi.fn().mockResolvedValue({});
    const navigate = { toPluginPanel: vi.fn(), toThread: vi.fn(), toProject: vi.fn() };
    const panel = { openTab: vi.fn() };
    const ctx = experimental_makeActionContext({ sdk: { threads: { send } } as never });
    const base = { ...ctx, navigate: navigate as never, panel: panel as never };

    expect(openPanel.isAvailable!({ ...base, threadId: null, projectId: null })).toBe(false);
    expect(openPanel.isAvailable!({ ...base, threadId: "thr_1", projectId: "p1" })).toBe(true);
    expect(askDash.isAvailable!({ ...base, threadId: null, projectId: null })).toBe(false);
    expect(askDash.isAvailable!({ ...base, threadId: "thr_1", projectId: "p1" })).toBe(true);

    await openLib.run({ ...base, threadId: null, projectId: null });
    expect(navigate.toPluginPanel).toHaveBeenCalledWith("pages");

    await openPanel.run({ ...base, threadId: "thr_1", projectId: "p1" });
    expect(panel.openTab).toHaveBeenCalledWith({
      tab: { id: "page", context: { kind: "thread" }, availability: "action" },
      title: "Pages",
    });

    await askDash.run({ ...base, threadId: "thr_1", projectId: "p1" });
    expect(send).toHaveBeenCalledWith({
      threadId: "thr_1",
      mode: "queue-if-active",
      input: [{ type: "text", text: expect.stringContaining("openui-lang"), mentions: [] }],
    });
  });
});
