import { describe, expect, it } from "vitest";
// @ts-expect-error Browser extension source is intentionally plain JavaScript.
import { pageOperation } from "../browser-extension/page-operations.js";

describe("viewer mouse input", () => {
  const move = { type: "pointer", current: "a", document: "doc", x: 9, y: 10, event: "move", buttons: 0 };
  const run = (actions: unknown[], sent: unknown[]) => Promise.all(actions.map(action => pageOperation(async (method: string, params: unknown) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { loaderId: "doc" } } };
    if (method === "Input.dispatchMouseEvent") sent.push(params);
    return {};
  }, ["viewer", JSON.stringify(action)])));
  it("sends hover without pressing, every sample of a drag, and the actual button and modifiers", async () => {
    const sent: unknown[] = [];
    for (const action of [move, { ...move, event: "down", button: "middle", buttons: 4, modifiers: 9, clickCount: 2 },
      { ...move, buttons: 4, trail: [{ x: 3, y: 4 }, { x: 5, y: 6 }] }, { ...move, event: "up", button: "middle", clickCount: 2 },
      { ...move, event: "down", button: "right", buttons: 2 }]) await run([action], sent);
    expect(sent).toMatchObject([
      { type: "mouseMoved", x: 9, button: "none", buttons: 0 },
      { type: "mousePressed", button: "middle", buttons: 4, modifiers: 9, clickCount: 2 },
      ...[3, 5, 9].map(x => ({ type: "mouseMoved", x, button: "middle", buttons: 4 })),
      { type: "mouseReleased", button: "middle", buttons: 0, clickCount: 2 },
      { type: "mousePressed", button: "right", buttons: 2 }
    ]);
  });
  it("rejects invalid samples and stale documents before any mouse input", async () => {
    const sent: unknown[] = [];
    for (const change of [{ button: "invalid" }, { buttons: -1 }, { modifiers: 16 }, { clickCount: 9 }, { document: "old" },
      { trail: Array(65).fill({ x: 1, y: 1 }) }, { trail: [{ x: 1, y: 1 }, { x: 2, y: -1 }] }, { event: "down", trail: [{ x: 1, y: 1 }] }])
      await expect(run([{ ...move, ...change }], sent)).rejects.toThrow();
    expect(sent).toEqual([]);
  });
});

describe("high-density screenshots", () => {
  it.each([false, true])("keeps background viewer tabs drawing without activation and stops on failure (%s)", async fail => {
    const calls: string[] = [];
    const frame = pageOperation(async (method: string) => {
      calls.push(method);
      if (method === "Page.getFrameTree") return { frameTree: { frame: { loaderId: "doc" } } };
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 1440, clientHeight: 900 } };
      if (method === "Page.captureScreenshot" && fail) throw Error("page closed");
      return { data: "jpeg" };
    }, ["viewer", '{"type":"frame"}']);
    if (fail) await expect(frame).rejects.toThrow("page closed");
    else expect(await frame).toMatchObject({ data: "jpeg", document: "doc", pointerButtons: true });
    expect(calls).toEqual(["Page.getFrameTree", "Page.getLayoutMetrics", "Page.startScreencast",
      "Page.captureScreenshot", "Page.stopScreencast", ...fail ? [] : ["Page.getFrameTree"]]);
  });

  it("uses CDP clip scale without resizing the page", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    await pageOperation(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 1440, clientHeight: 900 } };
      if (method === "Page.captureScreenshot") return { data: "png" };
      return {};
    }, ["screenshot", "--scale", "3"], { owned: false });

    expect(calls).toContainEqual({
      method: "Page.captureScreenshot",
      params: { format: "png", captureBeyondViewport: false, clip: { x: 0, y: 0, width: 1440, height: 900, scale: 3 } },
    });
  });

  it("rejects unbounded full-page scale captures", async () => {
    await expect(pageOperation(async () => ({}), ["screenshot", "--full", "--scale", "2"], { owned: false }))
      .rejects.toThrow("cannot be combined");
  });
});
