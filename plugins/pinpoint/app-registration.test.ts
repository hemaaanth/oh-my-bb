// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";

const app = await loadPluginApp(() => import("./app"));

describe("Pinpoint app registration", () => {
  it("registers Pinpoint as a thread action tab, browser toolbar picker, and context metadata", () => {
    const browserTab = app.tabs.find((tab) => tab.id === "browser");
    expect(browserTab).toBeDefined();
    expect(browserTab?.context).toEqual({ kind: "thread" });
    expect(browserTab?.availability).toBe("action");

    expect(app.browserToolbarActions.map((action) => action.id)).toEqual(["picker"]);
    expect(app.threadContextCardRows.map((row) => row.id)).toEqual(["feedback"]);
    expect(app.threadRowMetadata.map((item) => item.id)).toEqual(["feedback"]);
  });
});
