// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Renderer } from "@openuidev/react-lang";
import { specLibrary } from "./catalog.js";
import { fallbackHost, HostContext } from "./host.js";
import { formatTick, niceAxisTicks, squarify } from "./charts-theme.js";

const chat = { ...fallbackHost, kind: "chat" as const, replies: true };

afterEach(cleanup);

function renderSpec(code: string) {
  return render(
    <HostContext.Provider value={chat}>
      <Renderer response={code} library={specLibrary} isStreaming={false} />
    </HostContext.Provider>,
  );
}

describe("MIT SVG chart utilities", () => {
  it("computes round axis ticks across negative, flat, and large spans", () => {
    expect(niceAxisTicks(0, 0).ticks).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(niceAxisTicks(-12, 34, 5).ticks[0]).toBeLessThanOrEqual(-12);
    expect(niceAxisTicks(-12, 34, 5).max).toBeGreaterThanOrEqual(34);
    expect([formatTick(0), formatTick(12_400), formatTick(2_500_000)]).toEqual(["0", "12.4k", "2.5M"]);
  });

  it("lays out squarified treemap rects preserving exact total area", () => {
    const rects = squarify([{ name: "a", value: 60 }, { name: "b", value: 30 }, { name: "c", value: 10 }], 0, 0, 400, 200);
    expect(rects).toHaveLength(3);
    const totalArea = rects.reduce((sum, r) => sum + r.w * r.h, 0);
    expect(totalArea).toBeCloseTo(400 * 200, 1);
    for (const r of rects) {
      expect(r.w).toBeGreaterThan(0);
      expect(r.h).toBeGreaterThan(0);
    }
  });
});

describe("MIT SVG Chart component (all 14 types) + tooltips", () => {
  const cases: [string, string][] = [
    ["bar", `root = Chart("bar", ["Mon", "Tue"], [Series("A", [4, 9]), Series("B", [1, 2])], "Bars")`],
    ["stackedBar", `root = Chart("stackedBar", ["Q1", "Q2"], [Series("Web", [10, 20]), Series("iOS", [5, 8])])`],
    ["horizontalBar", `root = Chart("horizontalBar", ["Search", "Mail"], [Series("Visits", [100, 40])])`],
    ["line", `root = Chart("line", ["W1", "W2", "W3"], [Series("Rev", [10, null, 25])])`],
    ["area", `root = Chart("area", ["W1", "W2", "W3"], [Series("Users", [10, 18, 22])])`],
    ["pie", `root = Chart("pie", ["Chrome", "Safari"], [Series("Share", [70, 30])])`],
    ["donut", `root = Chart("donut", ["Pass", "Fail"], [Series("Tests", [48, 2])])`],
    ["radar", `root = Chart("radar", ["Speed", "Cost", "Docs"], [Series("Us", [8, 6, 9])])`],
    ["radial", `root = Chart("radial", ["Move", "Stand"], [Series("Goal", [80, 95])])`],
    ["scatter", `root = Chart("scatter", [1, 2, 4], [Series("Latency", [10, 18, 30])])`],
    ["funnel", `root = Chart("funnel", ["Visit", "Signup", "Paid"], [Series("Users", [1000, 300, 90])])`],
    ["histogram", `root = Chart("histogram", [], [Series("Latency", [10, 12, 12, 15, 22])])`],
    ["box", `root = Chart("box", [], [Series("Before", [10, 12, 14, 16, 40]), Series("After", [6, 7, 8, 9, 10])])`],
    ["heatmap", `root = Chart("heatmap", ["Mon", "Tue"], [Series("API", [4, 8]), Series("Worker", [1, 6])])`],
  ];

  it.each(cases)("renders %s chart as inline SVG without Highcharts", async (_type, code) => {
    const { container } = renderSpec(code);
    const fig = await screen.findByRole("img");
    expect(fig.querySelector("svg")).toBeTruthy();
    expect(fig.querySelectorAll("[data-chart-series]").length).toBeGreaterThanOrEqual(1);
    expect(container.querySelector(".highcharts-container")).toBeNull();

    const trigger = fig.querySelector("circle") ?? fig.querySelector("[data-chart-series] rect, [data-chart-series] path, [data-chart-series] polygon");
    expect(trigger).toBeTruthy();
    fireEvent.mouseEnter(trigger!);
    expect(fig.querySelector('[role="status"]')).toBeTruthy();
  });
});

describe("MIT SVG specialized charts", () => {
  it("renders Sparkline, Gauge, CalendarHeatmap, Treemap, and Waterfall cleanly", async () => {
    renderSpec('root = Sparkline([10, 14, 12, 19], "success")');
    const spark = await screen.findByRole("img", { name: /Trend from 10 to 19/ });
    expect(spark.querySelector("svg path")).toBeTruthy();
    cleanup();

    renderSpec('root = Gauge("CPU", 78, 100, "warning")');
    const meter = await screen.findByRole("meter", { name: "CPU" });
    expect(meter.querySelector("svg path")).toBeTruthy();
    expect(screen.getByText("78")).toBeTruthy();
    cleanup();

    renderSpec('root = CalendarHeatmap([{date: "2026-09-01", value: 4}, {date: "2026-09-02", value: 7}], "Commits")');
    const cal = await screen.findByRole("img", { name: /Commits:/ });
    const dayCell = cal.querySelector("svg rect");
    expect(dayCell).toBeTruthy();
    fireEvent.mouseEnter(dayCell!);
    expect(cal.querySelector('[role="status"]')).toBeTruthy();
    cleanup();

    renderSpec('root = Treemap([{name: "react", value: 120000, group: "vendor"}, {name: "app", value: 60000, group: "src"}], "Bundle", "B")');
    const tree = await screen.findByRole("img", { name: /Bundle:/ });
    const tile = tree.querySelector("svg g");
    expect(tile).toBeTruthy();
    fireEvent.mouseEnter(tile!);
    expect(tree.querySelector('[role="status"]')).toBeTruthy();
    cleanup();

    renderSpec('root = Waterfall([{name: "POST /pay", start: 0, duration: 220}, {name: "stripe", start: 30, duration: 180, depth: 1, failed: true, detail: "timeout"}], "Trace")');
    const wf = await screen.findByRole("img", { name: /POST \/pay/ });
    const span = wf.querySelector("svg g rect")?.parentElement;
    expect(span).toBeTruthy();
    fireEvent.mouseEnter(span!);
    expect(wf.querySelector('[role="status"]')).toBeTruthy();
  });
});
