// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, it, vi } from "vitest";
import plugin, { rpcContract } from "./server";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("deletes feedback from its card at once, with no confirm dialog", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(max-width: 767px)", media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 390, 844));
  const { bb, harness } = createFakePluginHost({
    pluginId: "pinpoint", settings: { autoDispatch: false },
    sdk: { threads: { get: async () => ({ projectId: "project-test", environmentId: null }) } },
  });
  await plugin(bb);
  const captured = rpcContract.capture.output.parse(await harness.behavior.callRpc("capture", {
    threadId: "thread-test", url: "https://preview.example.test/", comment: "Align the account buttons",
  }));
  await harness.behavior.callAgentTool("pinpoint_resolve", { id: captured.row.annotation.id, outcome: "ready", summary: "Aligned" });
  const app = await loadPluginApp(() => import("./app"));
  const panel = app.tabs.find((tab) => tab.id === "browser")!;
  const rpc = Object.fromEntries(["config", "list", "setLiveTarget", "clearLiveTarget", "update", "remove"].map((method) => [method, (input: unknown) => harness.behavior.callRpc(method, input)]));
  const slot = renderSlot(panel, { threadId: "thread-test", environment: null, params: { url: "https://preview.example.test/" } }, { rpc });
  const stored = async () => rpcContract.list.output.parse(await harness.behavior.callRpc("list", { threadId: "thread-test" })).rows;
  try {
    const launcher = await screen.findByRole("button", { name: "Pinpoint feedback" });
    fireEvent.keyDown(launcher, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Agent feedback" }));
    expect(await stored()).toHaveLength(1);
    fireEvent.click(await screen.findByRole("button", { name: "Delete", exact: true }));
    // Delete acts at once. There is no confirm dialog.
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(async () => expect(await stored()).toHaveLength(0));
  } finally {
    await act(async () => { slot.unmount(); });
    await harness.lifecycle.dispose();
  }
});
