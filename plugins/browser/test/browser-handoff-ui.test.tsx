// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
const app = await loadPluginApp(() => import("../app"));
afterEach(cleanup);
function card(payload: object = {}, accept = true) {
  const submit = vi.fn(async (_value: unknown) => { }), openTab = vi.fn(() => accept), threadId = "thr_browser";
  const slot = renderSlot(app.pendingInteractions.find(e => e.id === "browser-handoff")!, {
    interaction: { threadId, title: "Sign in to ZipHQ", payload: { instructions: "Sign in to ZipHQ", ...payload } }, submit, cancel: async () => { },
  } as never, { context: { threadId }, experimental_panel: { openTab } });
  return { slot, submit, openTab };
}
it.each([{}, { viewerNotice: "Remote browser streaming requires Sandboxes integration", instructions: "Connect the four tabs." },
{ viewerUrl: "https://old.example/#old", inlineViewer: true, viewerExpiresAt: 1 }])("always gives a visible panel action and never renders the legacy viewer %#", async payload => {
  const { slot, openTab, submit } = card(payload);
  fireEvent.click(slot.getByRole("button", { name: "Open browser" }));
  expect(openTab).toHaveBeenCalledWith({ tab: { id: "live-browser", context: { kind: "thread" }, availability: "action" } });
  expect(submit).not.toHaveBeenCalled();
  expect(slot.container.querySelector("a,iframe,details,form,input,textarea")).toBeNull();
  expect(slot.container.textContent).not.toMatch(/Sign in|Sandboxes|Refresh/);
});
it("keeps recovery and reply available if the host declines the panel", () => {
  const { slot } = card({}, false); fireEvent.click(slot.getByText("Open browser"));
  expect(slot.getByRole("alert").textContent).toContain("panel menu");
  expect(slot.getByRole("button", { name: "Reply" })).toBeTruthy();
});
it("preserves a failed reply draft and never confirms the action", async () => {
  const { slot, submit } = card(); submit.mockRejectedValueOnce(Error("private failure"));
  fireEvent.click(slot.getByText("Reply"));
  const draft = slot.getByLabelText("Reply to agent");
  fireEvent.change(draft, { target: { value: "Use the second account" } });
  fireEvent.click(slot.getByText("Send"));
  expect((await slot.findByRole("alert")).textContent).not.toContain("private failure");
  expect(draft).toHaveProperty("value", "Use the second account");
  fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit).toHaveBeenLastCalledWith({ reply: "Use the second account" });
});
it("names local workspaces and distinguishes handback from cancellation", async () => {
  const local = card({ workspace: "8 on My desktop" }); expect(local.slot.getByText(/workspace 8/)).toBeTruthy();
  fireEvent.click(local.slot.getByText("Open browser")); expect(local.openTab).toHaveBeenCalledOnce(); expect(local.submit).not.toHaveBeenCalled();
  fireEvent.click(local.slot.getByText("Hand back control")); await waitFor(() => expect(local.submit).toHaveBeenCalledWith({ done: true }));
  local.slot.unmount();
  const remote = card(); fireEvent.click(remote.slot.getByText("Cancel")); await waitFor(() => expect(remote.submit).toHaveBeenCalledWith({ done: false }));
});
