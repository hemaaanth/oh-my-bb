// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

function makeReadyThreadState(threadId: string) {
  return {
    status: "ready" as const,
    thread: {
      id: threadId,
      projectId: "proj-1",
      environmentId: null,
      providerId: "codex",
      title: "Fix UI",
      status: "idle" as const,
      parentThreadId: null,
      sourceThreadId: null,
      sectionId: null,
      visibility: "visible" as const,
      archivedAt: null,
      pinnedAt: null,
      createdAt: 1,
      updatedAt: 1,
      activity: "idle" as const,
      workEnvironmentIds: [],
      runtime: { failure: null },
    },
  };
}

describe("Pinpoint native Browser toolbar and thread context slots", () => {
  it("hides toolbar button when not a real thread, missing page bridge, or non-HTTP URL", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const toolbar = app.browserToolbarActions.find((item) => item.id === "picker")!;
    const pageListeners = new Set<(data: unknown) => void>();
    const experimental_page = {
      evaluate: vi.fn(async () => true),
      onMessage: vi.fn((fn: (data: unknown) => void) => {
        pageListeners.add(fn);
        return () => pageListeners.delete(fn);
      }),
    };

    const nonThread = renderSlot(toolbar, {
      threadId: "panel-1",
      tabId: "tab-1",
      url: "https://example.test/",
      isCompactViewport: false,
      experimental_page,
    });
    expect(nonThread.queryByRole("button")).toBeNull();

    const noPage = renderSlot(
      toolbar,
      {
        threadId: "thr-1",
        tabId: "tab-1",
        url: "https://example.test/",
        isCompactViewport: false,
        experimental_page: null,
      },
      { threads: { "thr-1": makeReadyThreadState("thr-1") } },
    );
    expect(noPage.queryByRole("button")).toBeNull();

    const aboutBlank = renderSlot(
      toolbar,
      {
        threadId: "thr-1",
        tabId: "tab-1",
        url: "about:blank",
        isCompactViewport: false,
        experimental_page,
      },
      { threads: { "thr-1": makeReadyThreadState("thr-1") } },
    );
    expect(aboutBlank.queryByRole("button")).toBeNull();
  });

  it("injects PICKER_JS on click and captures picks + viewport screenshots + intents", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const toolbar = app.browserToolbarActions.find((item) => item.id === "picker")!;
    let onPageMessage: ((data: unknown) => void) | null = null;
    let installed = false;
    const evaluate = vi.fn(async (expr: string) => {
      if (expr.includes("window.__pinpointDispatch ?")) return installed;
      if (expr === "/* picker script */") {
        installed = true;
        return null;
      }
      return null;
    });

    const captureRpc = vi.fn(async () => ({
      row: { annotation: { id: "pp_abc" } },
      dispatched: true,
      captureId: "pp_abc",
    }));
    const uploadScreenshotRpc = vi.fn(async () => ({ ok: true as const }));
    const updateRpc = vi.fn(async () => ({ row: {} }));
    const removeRpc = vi.fn(async () => ({ ok: true }));

    const slot = renderSlot(
      toolbar,
      {
        threadId: "thr-1",
        tabId: "tab-1",
        url: "https://example.test/dashboard",
        isCompactViewport: false,
        experimental_page: {
          evaluate,
          onMessage(listener) {
            onPageMessage = listener;
            return () => {
              onPageMessage = null;
            };
          },
        },
      },
      {
        threads: { "thr-1": makeReadyThreadState("thr-1") },
        rpc: {
          list: async () => ({ rows: [] }),
          pickerScript: async () => ({ script: "/* picker script */", protocol: 7 }),
          capture: captureRpc,
          uploadScreenshot: uploadScreenshotRpc,
          update: updateRpc,
          remove: removeRpc,
        } as never,
        sdk: {
          hosts: {
            list: async () => [{ id: "host-1", status: "connected" }],
          },
          experimental_desktopBrowsers: {
            listInstances: async () => ({
              instances: [{ hostId: "host-1", instanceId: "inst-1", generation: "g1", label: "Brave" }],
            }),
            listTabs: async () => ({
              tabs: [{ tabId: "tab-1", threadId: "thr-1", url: "https://example.test/dashboard", title: "Dash", presentation: "reveal", control: null }],
            }),
            captureTab: async () => ({
              mimeType: "image/jpeg",
              base64: "abc123",
              width: 800,
              height: 600,
            }),
          },
        } as never,
      },
    );

    const button = await slot.findByRole("button", { name: "Pick element with Pinpoint" });
    await act(async () => {
      fireEvent.click(button);
    });
    await waitFor(() => {
      expect(evaluate).toHaveBeenCalledWith("/* picker script */", { world: "isolated" });
    });

    await act(async () => {
      onPageMessage?.({
        source: "bb-pinpoint",
        type: "pick",
        payload: {
          url: "https://example.test/dashboard",
          comment: "Tighten card padding",
          selector: "button.cta",
          screenshotExpected: true,
        },
      });
    });

    await waitFor(() => {
      expect(captureRpc).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "thr-1",
          url: "https://example.test/dashboard",
          comment: "Tighten card padding",
          selector: "button.cta",
        }),
      );
      expect(uploadScreenshotRpc).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "thr-1",
          clientId: "pp_abc",
          kind: "viewport",
          mime: "image/jpeg",
          screenshot: "abc123",
        }),
      );
    });

    await act(async () => {
      onPageMessage?.({ source: "bb-pinpoint", type: "intent", id: "pp_abc", action: "reply", text: "Also align icon" });
      onPageMessage?.({ source: "bb-pinpoint", type: "intent", id: "pp_abc", action: "approve" });
      onPageMessage?.({ source: "bb-pinpoint", type: "intent", id: "pp_abc", action: "delete" });
    });

    await waitFor(() => {
      expect(updateRpc).toHaveBeenCalledWith({ id: "pp_abc", action: "feedback", note: "Also align icon" });
      expect(updateRpc).toHaveBeenCalledWith({ id: "pp_abc", action: "approve" });
      expect(removeRpc).toHaveBeenCalledWith({ id: "pp_abc" });
    });
  });

  it("renders sidebar row metadata badge and context card row when pins exist", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const meta = app.threadRowMetadata.find((item) => item.id === "feedback")!;
    const cardRow = app.threadContextCardRows.find((item) => item.id === "feedback")!;

    const emptyRow = renderSlot(
      { component: meta.component },
      { thread: { id: "thr-empty" } as never, data: {} },
    );
    expect(emptyRow.container.textContent).toBe("");

    const activeRow = renderSlot(
      { component: meta.component },
      {
        thread: { id: "thr-1" } as never,
        data: { "thr-1": { open: 1, ready: 2, waitingInput: 0, total: 3 } },
      },
    );
    expect(activeRow.container.textContent).toContain("3");

    const openTabs: unknown[] = [];
    const cardSlot = renderSlot(
      cardRow,
      { threadId: "thr-1", projectId: "proj-1", environment: null },
      {
        rpc: {
          threadCounts: async () => ({ "thr-1": { open: 1, ready: 2, waitingInput: 0, total: 3 } }),
        } as never,
        experimental_panel: {
          openTab: (arg: unknown) => {
            openTabs.push(arg);
            return true;
          },
        },
      },
    );
    const cardBtn = await cardSlot.findByRole("button", { name: /Pinpoint/i });
    expect(cardSlot.container.textContent).toContain("1 open · 2 review");
    fireEvent.click(cardBtn);
    expect(openTabs).toHaveLength(1);
  });
});
