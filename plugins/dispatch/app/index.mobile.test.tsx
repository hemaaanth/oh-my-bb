// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it, vi } from "vitest";

const profile = vi.hoisted(() => ({ mobile: true, platform: "iOS", runtime: "safari", standalone: true }));
vi.mock("@/voice/device-profile.js", async (original) => ({
  ...(await original<typeof import("@/voice/device-profile.js")>()),
  deviceProfile: () => profile,
}));

const stored: Record<string, string> = {};
Object.defineProperty(window, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => stored[key] ?? null,
    setItem: (key: string, value: string) => void (stored[key] = value),
    removeItem: (key: string) => void delete stored[key],
    clear: () => undefined,
  },
});

const app = await loadPluginApp(() => import("./index.js"));
afterEach(cleanup);

describe("app registration on a phone", () => {
  it("registers the Views fixed console tab and thread action tab via experimental_tab", () => {
    expect(app.navPanels.map((panel) => [panel.id, panel.title])).toEqual([["console", "Dispatch"]]);
    expect(
      app.tabs.map((tab) => [tab.context, tab.availability, tab.id, tab.title, tab.layout]),
    ).toEqual([
      [{ kind: "nav-panel", panelId: "console" }, "fixed", "views", "Views", "flush"],
      [{ kind: "thread" }, "action", "views", "Views", "flush"],
    ]);
    expect(app.tabs[0]!.component).toBe(app.tabs[1]!.component);
    const view = renderSlot({ component: app.tabs[0]!.component } as never, {} as never);
    expect(view.container.querySelector("[data-dispatch-drawer]")).not.toBeNull();
  });
});
