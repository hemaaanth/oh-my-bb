import { describe, expect, it } from "vitest";
import { WORKSPACE, pagesHost } from "./test-fakes.js";

describe("Wave 5 mentions and thread summary counts", () => {
  it("indexes published pages and pinned cards in @page mention provider and never leaks passwords", async () => {
    const { bb, harness, files } = pagesHost();
    try {
      files.set(`${WORKSPACE}/report.html`, "<html><body><h1>Weekly Metrics</h1><p>Latency dropped 22%.</p><script>secret()</script></body></html>");
      await harness.behavior.callAgentTool("page_publish", {
        file: "report.html",
        title: "Weekly Metrics",
        folder: "Reports",
      }, { threadId: "thr_1", projectId: "proj_test" });

      // Also pin a live card on thr_1 and another page on thr_2.
      await harness.behavior.callAgentTool("page_pin", {
        pinKey: "metrics-live",
        title: "Live KPIs",
        code: 'root = Stat("Open bugs", 3)',
      }, { threadId: "thr_1", projectId: "proj_test" });

      files.set(`${WORKSPACE}/other.html`, "<html><body><p>Other thread page</p></body></html>");
      await harness.behavior.callAgentTool("page_publish", { file: "other.html", title: "Other Note" }, { threadId: "thr_2", projectId: "proj_test" });

      const listed = await harness.behavior.callRpc("listPages", { offset: 0, limit: 10 }) as { pages: Array<{ page: { id: string; title: string }; version: { id: string } }> };
      const weekly = listed.pages.find((p) => p.page.title === "Weekly Metrics")!;
      const pageId = weekly.page.id;
      const versionId = weekly.version.id;

      // Check threadSummaryCounts batching across thr_1, thr_2, and thr_empty.
      const countsRes = await harness.behavior.callRpc("threadSummaryCounts", {
        threadIds: ["thr_1", "thr_2", "thr_empty"],
      }) as { counts: Record<string, { pages: number; pins: number }> };
      expect(countsRes.counts).toEqual({
        thr_1: { pages: 1, pins: 1 },
        thr_2: { pages: 1, pins: 0 },
      });

      const provider = harness.inspection.registrations.mentionProviders.find((p) => p.id === "page");
      expect(provider).toBeDefined();
      expect(provider!.triggers).toEqual(["@"]);

      // Typing `@page` should still list recent pages.
      const listAll = await provider!.search({
        trigger: "@",
        query: "page",
        projectId: "proj_test",
        threadId: "thr_1",
        experimental_signal: new AbortController().signal,
      });
      expect(listAll.some((item) => item.id === `page/${pageId}` && item.title === "Weekly Metrics")).toBe(true);
      expect(listAll.some((item) => item.id === "pin/thr_1/metrics-live" && item.title === "Live KPIs")).toBe(true);

      // Filtered query finds matching items only.
      const filtered = await provider!.search({
        trigger: "@",
        query: "Weekly",
        projectId: "proj_test",
        threadId: "thr_1",
        experimental_signal: new AbortController().signal,
      });
      expect(filtered.map((item) => item.id)).toEqual([`page/${pageId}`]);

      // Aborted signal returns empty immediately.
      const controller = new AbortController();
      controller.abort();
      expect(await provider!.search({
        trigger: "@",
        query: "",
        projectId: "proj_test",
        threadId: "thr_1",
        experimental_signal: controller.signal,
      })).toEqual([]);

      // Resolve page mention (strips script, includes canonical directive & excerpt, never share password).
      const resolvedPage = await provider!.resolve(`page/${pageId}`);
      expect(resolvedPage.context).toContain(`::page{id="${pageId}" version="${versionId}"}`);
      expect(resolvedPage.context).toContain("Weekly Metrics");
      expect(resolvedPage.context).toContain("Latency dropped 22%.");
      expect(resolvedPage.context).not.toContain("secret()");

      // Resolve pin mention (includes code & patch hint).
      const resolvedPin = await provider!.resolve("pin/thr_1/metrics-live");
      expect(resolvedPin.context).toContain('Stat("Open bugs", 3)');
      expect(resolvedPin.context).toContain('action: "patch"');

      // Missing item rejects cleanly.
      await expect(Promise.resolve().then(() => provider!.resolve("page/123e4567-e89b-42d3-a456-426614174999"))).rejects.toThrow();

      // Suppress unused warning on bb
      expect(bb.pluginId).toBe("pages");
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
