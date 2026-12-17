// Charts: pure-React MIT SVG chart rendering with live BB theme tokens and hover tooltips.
// The other chart components (Gauge, Sparkline, CalendarHeatmap, Treemap, Waterfall) draw through charts-specialized.tsx.
import { defineComponent } from "@openuidev/react-lang";
import { z } from "zod";
import type { JsonObject } from "../../../render/json.js";
import { childProps, type Group } from "../kit.js";
import { boxSummary, EDGES_ERROR, histogram, leftOutNote, readSample } from "./distribution.js";
import { SourceLine } from "../SourceLine.js";
import { bindSourceId, useComponentProvenance } from "../provenance.js";
import { ChartLegend, legendItemsFor, SvgChart } from "../charts-svg.js";
import { useChartClass } from "../charts-theme.js";

const Series = defineComponent({
  name: "Series",
  props: z.object({ name: z.string(), values: z.array(z.union([z.number(), z.string(), z.null()])), tone: z.enum(["neutral", "info", "success", "warning", "danger"]).optional() }),
  description: "One named series of a Chart. Ordinal charts take one value per label; histogram and box take raw observations and leave out non-numeric values. null leaves a gap. Optional tone: neutral, info, success, warning, danger.",
  component: () => null,
});

/** Round a maximum up to 1, 2, 2.5, or 5 times a power of ten, so the grid lines land on round numbers. */
export function niceMax(max: number): number {
  if (!(max > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  return ([1, 2, 2.5, 5, 10].find((step) => step * power >= max) ?? 10) * power;
}

/** Pie slices in data order. Only positive values count. Past `max` slices the largest `max - 1` stay and the rest fold into "Other". */
export function pieSlices(labels: readonly string[], values: readonly (number | null)[], max = 8): { label: string; value: number }[] {
  const slices = values.flatMap((value, source) => typeof value === "number" && Number.isFinite(value) && value > 0 ? [{ label: labels[source] || `Item ${source + 1}`, value, source }] : []);
  if (slices.length <= max) return slices.map(({ label, value }) => ({ label, value }));
  const kept = new Set([...slices].sort((a, b) => b.value - a.value || a.source - b.source).slice(0, max - 1));
  const other = slices.reduce((sum, slice) => kept.has(slice) ? sum : sum + slice.value, 0);
  return [...slices.filter((slice) => kept.has(slice)).map(({ label, value }) => ({ label, value })), { label: "Other", value: other }];
}

/** A number, or a string that is exactly one (" 2.5 "); else null. Scatter reads its labels as x with this. */
export function numericValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const number = Number(value.trim());
  return Number.isFinite(number) ? number : null;
}

const kinds = { bar: "Bar", line: "Line", area: "Area", stackedBar: "Stacked bar", horizontalBar: "Horizontal bar", pie: "Pie", donut: "Donut", radar: "Radar", radial: "Radial", scatter: "Scatter", funnel: "Funnel", histogram: "Histogram", box: "Box plot", heatmap: "Heatmap" } as const;
type ChartType = keyof typeof kinds;
type SeriesData = { name: string; values: (number | null)[]; tone?: "neutral" | "info" | "success" | "warning" | "danger" };
const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const single = (type: ChartType) => type === "pie" || type === "donut" || type === "radial" || type === "funnel";

const seriesStyle = (series: SeriesData): JsonObject => series.tone ? { className: `bb-tone-${series.tone}`, colorIndex: 0 } : {};

/** The drawn height in px: round charts are square-ish, horizontal bars grow with their labels. */
export function chartHeight(type: ChartType, labels: number): number {
  if (type === "horizontalBar") return Math.max(160, labels * 32 + 72);
  return type === "pie" || type === "donut" || type === "radial" || type === "radar" ? 260 : 240;
}

/** Pure chart descriptor built from Chart props (used by tests and inspection). */
export function chartOptions(type: ChartType, labels: string[], series: SeriesData[], xLabel?: string, yLabel?: string): JsonObject {
  const first = series[0]?.values ?? [];
  const base: JsonObject = {
    chart: { height: chartHeight(type, labels.length) },
    accessibility: { enabled: false },
    legend: { enabled: single(type) ? type === "pie" || type === "donut" : series.length > 1 },
  };
  if (type === "histogram") {
    const bins = histogram(labels, series.map((s) => readSample(s.name, s.values).values));
    if (!bins) throw new Error(EDGES_ERROR);
    const ranges = bins.edges.slice(0, -1).map((edge, i) => `${edge}–${bins.edges[i + 1]}`);
    return { ...base, xAxis: { categories: ranges, title: { text: xLabel } }, yAxis: { min: 0, allowDecimals: false, title: { text: yLabel ?? "Count" } },
      plotOptions: { column: { pointPadding: 0, groupPadding: 0.05 } },
      series: series.map((s, i) => ({ type: "column", name: s.name, data: bins.counts[i], ...seriesStyle(s) })) };
  }
  if (type === "box") {
    const boxes = series.map((s) => boxSummary(readSample(s.name, s.values).values));
    return { ...base, chart: { ...(base.chart as JsonObject), inverted: true, height: Math.max(180, series.length * 64 + 80) },
      xAxis: { categories: series.map((s, i) => `${s.name} (n=${boxes[i]?.n ?? 0})`) }, yAxis: { title: { text: yLabel ?? xLabel } },
      series: [{ type: "boxplot", name: "Quartiles", data: boxes.map((b, i) => b ? { x: i, low: b.low, q1: b.q1, median: b.median, q3: b.q3, high: b.high, ...seriesStyle(series[i]!) } : null) },
        { type: "scatter", name: "Outliers", data: boxes.flatMap((b, i) => b?.outliers.map((value) => [i, value]) ?? []) }] };
  }
  if (type === "heatmap") {
    const values = series.flatMap((s) => s.values.filter(isNum));
    const min = Math.min(...values), max = Math.max(...values);
    return { ...base, legend: { enabled: false }, xAxis: { categories: labels, title: { text: xLabel } }, yAxis: { categories: series.map((s) => s.name), reversed: true, title: { text: yLabel ?? null } },
      series: [{ type: "heatmap", name: "Value", data: series.flatMap((s, y) => s.values.flatMap((value, x) => isNum(value) ? [{ x, y, value, className: `bb-heat-${max === min ? 4 : 1 + Math.min(3, Math.floor(4 * (value - min) / (max - min)))}` }] : [])), dataLabels: { enabled: true } }] };
  }
  if (type === "pie" || type === "donut") {
    return { ...base, plotOptions: { pie: { showInLegend: true, dataLabels: { enabled: false }, innerSize: type === "donut" ? "60%" : 0 } },
      series: [{ type: "pie", name: series[0]?.name, data: pieSlices(labels, first).map((slice) => ({ name: slice.label, y: slice.value })) }] };
  }
  if (type === "funnel") {
    return { ...base, plotOptions: { funnel: { width: "55%", neckWidth: "25%", center: ["35%", "50%"], dataLabels: { enabled: true, format: "{point.name}: {point.y}" } } },
      series: [{ type: "funnel", name: series[0]?.name, data: labels.flatMap((label, i) => isNum(first[i]) ? [[label || `Stage ${i + 1}`, first[i]]] : []) }] };
  }
  if (type === "radial") {
    const max = niceMax(Math.max(0, ...first.filter(isNum)));
    return { ...base, chart: { ...(base.chart as JsonObject), polar: true, inverted: true }, pane: { size: "90%", innerSize: "20%", endAngle: 360 },
      xAxis: { categories: labels, tickmarkPlacement: "on", lineWidth: 0, labels: { align: "right", useHTML: false, allowOverlap: true, step: 1, y: 3 } },
      yAxis: { min: 0, max, lineWidth: 0, gridLineWidth: 0, labels: { enabled: false } },
      plotOptions: { column: { colorByPoint: true, pointPadding: 0, groupPadding: 0.08, borderRadius: 0 } },
      series: [{ type: "column", name: series[0]?.name, data: first.map((value) => isNum(value) ? Math.max(0, value) : null) }] };
  }
  if (type === "radar") {
    return { ...base, chart: { ...(base.chart as JsonObject), polar: true, className: "hc-radar" }, pane: { size: "80%" },
      xAxis: { categories: labels, tickmarkPlacement: "on", lineWidth: 0 },
      yAxis: { min: 0, gridLineInterpolation: "polygon", lineWidth: 0, title: { text: undefined } },
      series: series.map((s) => ({ type: "area", name: s.name, data: s.values, pointPlacement: "on", ...seriesStyle(s) })) };
  }
  const axes = { xAxis: { title: { text: xLabel } }, yAxis: { title: { text: yLabel ?? null } } };
  if (type === "scatter") {
    const xs = labels.map(numericValue);
    return { ...base, xAxis: { ...axes.xAxis, type: "linear" }, yAxis: axes.yAxis,
      series: series.map((s) => ({ type: "scatter", name: s.name, data: xs.flatMap((x, i) => x !== null && isNum(s.values[i]) ? [[x, s.values[i]]] : []), ...seriesStyle(s) })) };
  }
  const seriesType = type === "horizontalBar" ? "bar" : type === "line" || type === "area" ? type : "column";
  return { ...base, xAxis: { ...axes.xAxis, categories: labels }, yAxis: { ...axes.yAxis, min: series.some((s) => s.values.some((value) => value !== null && value < 0)) ? undefined : 0 },
    plotOptions: type === "stackedBar" ? { series: { stacking: "normal" } } : {},
    series: series.map((s) => ({ type: seriesType, name: s.name, data: s.values, ...seriesStyle(s) })) };
}

const Chart = defineComponent({
  name: "Chart",
  props: z.object({
    type: z.enum(["bar", "line", "area", "stackedBar", "horizontalBar", "pie", "donut", "radar", "radial", "scatter", "funnel", "histogram", "box", "heatmap"]),
    labels: z.array(z.union([z.string(), z.number()])),
    series: z.array(Series.ref),
    title: z.string().optional(),
    xLabel: z.string().optional(),
    yLabel: z.string().optional(),
    source: z.string().optional(),
  }),
  description: 'A chart of Series. Ordinal types use one value per label. Histogram and box use raw observations: histogram labels are increasing numeric bin edges, or [] for shared automatic bins; box draws quartiles, 1.5 IQR whiskers and outliers. Heatmap uses labels as columns and Series as rows. scatter reads numeric labels as x values. source identifies where the numbers came from. xLabel and yLabel name the axes.',
  component: ({ props, bindSource }) => {
    const provenance = useComponentProvenance(bindSourceId(bindSource));
    const raw = props.series.map((node) => childProps<{ name: string; values: unknown[]; tone?: SeriesData["tone"] }>(node)).filter((s): s is { name: string; values: unknown[]; tone?: SeriesData["tone"] } => typeof s?.name === "string" && Array.isArray(s.values));
    const series: SeriesData[] = raw.map((s) => ({ name: s.name, values: s.values.map((v) => isNum(v) ? v : null), tone: s.tone }));
    const labels = props.labels.map((label) => String(label ?? ""));
    const type = props.type;
    const shown = single(type) ? series.slice(0, 1) : series;
    const distribution = type === "histogram" || type === "box";
    const samples = distribution ? raw.map((s) => readSample(s.name, s.values)) : [];
    const bins = type === "histogram" ? histogram(labels, samples.map((s) => s.values)) : null;
    const note = distribution ? leftOutNote(samples.reduce((n, s) => n + s.dropped, 0), bins?.outside ?? 0) : null;
    const invalid = type === "histogram" && !bins ? EDGES_ERROR : null;
    const empty = (!distribution && labels.length === 0) || series.length === 0;
    const chartClass = useChartClass();
    if (invalid) return <p role="alert" className="m-0 text-sm text-destructive">{invalid}</p>;
    if (empty) return null;
    const summary = `${kinds[type] ?? "Bar"} chart of ${shown.map((s) => s.name).join(", ")} over ${labels.join(", ")}`;
    const height = type === "box" ? Math.max(180, shown.length * 64 + 80) : chartHeight(type, labels.length);
    const legend = legendItemsFor(type, labels, shown);
    return <figure {...bindSource?.()} className={`${chartClass} m-0 flex min-w-0 flex-col gap-1.5`}>
      {props.title ? <div className="font-medium text-foreground">{props.title}</div> : null}
      <div {...bindSource?.("series")} role="img" aria-label={props.title ? `${props.title}: ${summary}` : summary} className="relative min-w-0" style={{ height }}>
        <SvgChart type={type} labels={labels} series={shown} height={height} xLabel={props.xLabel} yLabel={props.yLabel} bins={bins} />
      </div>
      <ChartLegend items={legend} />
      {note ? <p className="m-0 text-xs text-muted-foreground">{note}</p> : null}
      <SourceLine props={props} provenance={provenance} />
    </figure>;
  },
});

export const group: Group = {
  id: "charts",
  name: "Charts",
  entries: [
    { component: Chart, summary: "bar, line, area, pie, radar, scatter, funnel, and more", examples: [
      { name: "Bar", code: `root = Chart("bar", ["Mon", "Tue", "Wed"], [Series("Signups", [4, 9, 6]), Series("Churn", [1, 2, 1])])` },
      { name: "Line", code: `root = Chart("line", ["Jan", "Feb", "Mar", "Apr"], [Series("Revenue", [12, 18, 15, 24])])` },
      { name: "Area with axis titles", code: `root = Chart("area", ["W1", "W2", "W3", "W4", "W5"], [Series("Active users", [120, 180, 160, 240, 310]), Series("New", [40, 60, null, 80, 95])], "Weekly users", "Week", "Users")` },
      { name: "Stacked bar", code: `root = Chart("stackedBar", ["Q1", "Q2", "Q3", "Q4"], [Series("Web", [30, 42, 51, 60]), Series("iOS", [12, 18, 22, 30]), Series("Android", [8, 11, 15, 21])], "Revenue by platform")` },
      { name: "Horizontal bar", code: `root = Chart("horizontalBar", ["Search", "Referral", "Social", "Email"], [Series("Visits", [4200, 1800, 950, 600])], "Traffic sources")` },
      { name: "Pie", code: `root = Chart("pie", ["Chrome", "Safari", "Firefox", "Edge"], [Series("Share", [64, 19, 4, 5])], "Browsers")` },
      { name: "Donut", code: `root = Chart("donut", ["Passed", "Failed", "Skipped"], [Series("Tests", [412, 6, 18])], "Test run")` },
      { name: "Radar", code: `root = Chart("radar", ["Speed", "Cost", "Quality", "Support", "Docs"], [Series("Us", [8, 6, 9, 7, 5]), Series("Rival", [6, 8, 6, 5, 7])])` },
      { name: "Radial", code: `root = Chart("radial", ["Move", "Exercise", "Stand"], [Series("Goal %", [82, 60, 95])])` },
      { name: "Scatter", code: `root = Chart("scatter", [1, 2, 3, 5, 8, 13], [Series("Build time", [12, 15, 14, 22, 30, 41]), Series("Test time", [5, 6, null, 9, 14, 18])], "Time by package count", "Packages", "Seconds")` },
      { name: "Funnel", code: `root = Chart("funnel", ["Visited", "Signed up", "Activated", "Paid"], [Series("Users", [5000, 1200, 640, 180])], "Signup funnel")` },
      { name: "Histogram", code: `root = Chart("histogram", [], [Series("Before", [11, 12, 12, 15, 16, 20, 31]), Series("After", [8, 9, 10, 11, 11, 13])], "Request latency", "Milliseconds", "Requests", "Illustrative")` },
      { name: "Box plot", code: `root = Chart("box", [], [Series("Before", [11, 12, 13, 14, 15, 16, 45]), Series("After", [7, 8, 9, 10, 11, 12])], "Latency distribution", "Milliseconds")` },
      { name: "Heatmap", code: `root = Chart("heatmap", ["Mon", "Tue", "Wed"], [Series("API", [8, 2, 5]), Series("Worker", [1, 9, 4])], "Failures by day")` },
    ] },
    { component: Series, summary: "one series of a Chart", part: true, examples: [] },
  ],
};
