// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";

const app = await loadPluginApp(() => import("./app"));

describe("Pinpoint app registration", () => {
  it("registers Pinpoint as a thread action tab", () => {
    const browserTab = app.tabs.find((tab) => tab.id === "browser");
    expect(browserTab).toBeDefined();
    expect(browserTab?.context).toEqual({ kind: "thread" });
    expect(browserTab?.availability).toBe("action");
  });
});
