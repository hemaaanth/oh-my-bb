// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, it, vi } from "vitest";
import plugin, { rpcContract } from "./server";
import { disposeAll } from "./lib/session-registry";

afterEach(() => { cleanup(); disposeAll(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("sends guest feedback straight to the agent, with no guest tab and no approval step", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 390, 844));
  const send = vi.fn(async (_input: unknown) => ({}));
  const { bb, harness } = createFakePluginHost({
    pluginId: "pinpoint", settings: { autoDispatch: true, relayMode: "thread" },
    sdk: { threads: { get: async () => ({ projectId: "project-test", environmentId: null }), send } },
  });
  await plugin(bb);
  const threadId = "thread-test", url = "https://preview.example.test/";
  const sessionShare = { experimental_caller: { kind: "plugin", pluginId: "session-share" } } as const;
  const { reviewRef, pass } = rpcContract.issueGuestPass.output.parse(await harness.behavior.callRpc("issueGuestPass", {
    threadId, previewOrigin: new URL(url).origin, deadline: Date.now() + 30_000,
  }, sessionShare));
  const guest = rpcContract.captureGuest.output.parse(await harness.behavior.callRpc("captureGuest", {
    isolationVersion: 1, threadId, url, reviewRef, pass, participantRef: "synthetic-participant", comment: "Visitor suggestion",
  }, sessionShare));
  const rows = async () => rpcContract.list.output.parse(await harness.behavior.callRpc("list", { threadId })).rows;
  await waitFor(async () => expect((await rows()).find((row) => row.annotation.id === guest.captureId)?.workflowState).toBe("dispatched"));
  expect(JSON.stringify(send.mock.calls)).toContain("Visitor suggestion");
  const app = await loadPluginApp(() => import("./app"));
  const panel = app.tabs.find((tab) => tab.id === "browser")!;
  const rpc = Object.fromEntries(["config", "list", "setLiveTarget", "clearLiveTarget", "update", "remove"].map((method) => [method, (input: unknown) => harness.behavior.callRpc(method, input)]));
  const slot = renderSlot(panel, { threadId, environment: null, params: { url } }, { rpc });
  try {
    fireEvent.keyDown(await screen.findByRole("button", { name: "Pinpoint feedback" }), { key: "Enter" });
    expect(screen.queryByRole("button", { name: "Guest feedback" })).toBeNull();
    expect(screen.getByRole("button", { name: "User feedback" }).textContent).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "User feedback" }));
    await screen.findByText("Visitor suggestion");
    expect(screen.queryByRole("button", { name: "Approve guest feedback" })).toBeNull();
  } finally {
    await act(async () => slot.unmount());
    await harness.lifecycle.dispose();
  }
});
