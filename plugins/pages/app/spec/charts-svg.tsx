// Pure-React MIT SVG renderer supporting all 14 Chart types with hover tooltips and BB theme tokens.
import { useRef, useState } from "react";
import { boxSummary, readSample, type Histogram } from "./groups/distribution.js";
import { useAnimationsOff } from "./motion.js";
import {
  formatTick,
  niceAxisTicks,
  seriesColor,
  SvgTooltip,
  useChartStyles,
  useContainerWidth,
  type Tone,
  type TooltipInfo,
} from "./charts-theme.js";

export type SvgChartType =
  | "bar"
  | "line"
  | "area"
  | "stackedBar"
  | "horizontalBar"
  | "pie"
  | "donut"
  | "radar"
  | "radial"
  | "scatter"
  | "funnel"
  | "histogram"
  | "box"
  | "heatmap";

export type SvgSeries = { name: string; values: (number | null)[]; tone?: Tone };

export type PieSlice = { label: string; value: number };

const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const clipLabel = (label: string, max = 14) => (label.length > max ? `${label.slice(0, max - 1)}…` : label);

function parseNumber(value: string): number | null {
  if (!value.trim()) return null;
  const n = Number(value.trim());
  return Number.isFinite(n) ? n : null;
}

function pieSlicesFor(labels: readonly string[], values: readonly (number | null)[], max = 8): PieSlice[] {
  const slices = values.flatMap((value, source) =>
    isNum(value) && value > 0 ? [{ label: labels[source] || `Item ${source + 1}`, value, source }] : [],
  );
  if (slices.length <= max) return slices.map(({ label, value }) => ({ label, value }));
  const kept = new Set([...slices].sort((a, b) => b.value - a.value || a.source - b.source).slice(0, max - 1));
  const other = slices.reduce((sum, slice) => (kept.has(slice) ? sum : sum + slice.value), 0);
  return [...slices.filter((slice) => kept.has(slice)).map(({ label, value }) => ({ label, value })), { label: "Other", value: other }];
}

function describeArc(cx: number, cy: number, rOuter: number, rInner: number, startAngle: number, endAngle: number): string {
  const span = Math.min(endAngle - startAngle, Math.PI * 1.9999);
  const a0 = startAngle;
  const a1 = startAngle + span;
  const large = span > Math.PI ? 1 : 0;
  const x0o = cx + rOuter * Math.cos(a0);
  const y0o = cy + rOuter * Math.sin(a0);
  const x1o = cx + rOuter * Math.cos(a1);
  const y1o = cy + rOuter * Math.sin(a1);
  if (rInner <= 0) {
    return `M ${cx} ${cy} L ${x0o} ${y0o} A ${rOuter} ${rOuter} 0 ${large} 1 ${x1o} ${y1o} Z`;
  }
  const x1i = cx + rInner * Math.cos(a1);
  const y1i = cy + rInner * Math.sin(a1);
  const x0i = cx + rInner * Math.cos(a0);
  const y0i = cy + rInner * Math.sin(a0);
  return `M ${x0o} ${y0o} A ${rOuter} ${rOuter} 0 ${large} 1 ${x1o} ${y1o} L ${x1i} ${y1i} A ${rInner} ${rInner} 0 ${large} 0 ${x0i} ${y0i} Z`;
}

function buildSegmentedPaths(points: { x: number; y: number }[][]): string[] {
  return points.map((seg) => seg.map((pt, i) => `${i === 0 ? "M" : "L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(" "));
}

function buildAreaPaths(segments: { x: number; y: number }[][], baselineY: number): string[] {
  return segments.map((seg) => {
    if (seg.length === 0) return "";
    const top = seg.map((pt, i) => `${i === 0 ? "M" : "L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(" ");
    const last = seg[seg.length - 1]!;
    const first = seg[0]!;
    return `${top} L ${last.x.toFixed(1)} ${baselineY.toFixed(1)} L ${first.x.toFixed(1)} ${baselineY.toFixed(1)} Z`;
  });
}

export function legendItemsFor(type: SvgChartType, labels: readonly string[], series: readonly SvgSeries[]): { label: string; color: string }[] {
  if (type === "pie" || type === "donut") {
    return pieSlicesFor(labels, series[0]?.values ?? []).map((slice, i) => ({
      label: slice.label,
      color: seriesColor(i),
    }));
  }
  if (type === "radial") {
    return labels.slice(0, (series[0]?.values ?? []).length).map((label, i) => ({
      label: label || `Item ${i + 1}`,
      color: seriesColor(i),
    }));
  }
  if (type === "box" || type === "heatmap" || type === "funnel" || series.length <= 1) return [];
  return series.map((s, i) => ({ label: s.name, color: seriesColor(i, s.tone) }));
}

export function ChartLegend({ items }: { items: readonly { label: string; color: string }[] }) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {items.map((item, i) => (
        <span key={i} className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
          <span className="text-foreground">{item.label}</span>
        </span>
      ))}
    </div>
  );
}

type SvgChartProps = {
  type: SvgChartType;
  labels: readonly string[];
  series: readonly SvgSeries[];
  height: number;
  xLabel?: string;
  yLabel?: string;
  bins?: Histogram | null;
};

export function SvgChart({ type, labels, series, height, xLabel, yLabel, bins }: SvgChartProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  useChartStyles(hostRef);
  const width = useContainerWidth(hostRef, 560);
  const [tip, setTip] = useState<TooltipInfo | null>(null);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const animationsOff = useAnimationsOff();
  const trans = animationsOff ? "" : "transition-opacity duration-150";
  const fontStyle = { fontFamily: "var(--bb-font-sans, inherit)" };

  const showTip = (x: number, y: number, title: string, lines: TooltipInfo["lines"]) => {
    setTip({ x, y, containerWidth: width, title, lines });
  };
  const clearTip = () => {
    setTip(null);
    setActiveIndex(null);
  };

  let content: React.ReactNode = null;

  if (type === "pie" || type === "donut") {
    const slices = pieSlicesFor(labels, series[0]?.values ?? []);
    const total = slices.reduce((sum, s) => sum + s.value, 0);
    const cx = width / 2;
    const cy = height / 2;
    const rOuter = Math.max(40, Math.min(width, height) * 0.42);
    const rInner = type === "donut" ? rOuter * 0.6 : 0;
    let angle = -Math.PI / 2;
    const arcs = slices.map((slice, i) => {
      const span = total > 0 ? (slice.value / total) * Math.PI * 2 : 0;
      const mid = angle + span / 2;
      const d = describeArc(cx, cy, rOuter, rInner, angle, angle + span);
      angle += span;
      return { slice, i, d, mid, share: total > 0 ? (slice.value / total) * 100 : 0 };
    });
    const hovered = activeIndex !== null ? arcs[activeIndex] : null;
    content = (
      <svg viewBox={`0 0 ${width} ${height}`} className="block size-full overflow-visible" style={fontStyle}>
        <g data-chart-series={series[0]?.name ?? "Share"}>
          {arcs.map(({ slice, i, d, mid, share }) => {
            const color = seriesColor(i);
            const active = activeIndex === i;
            return (
              <path
                key={i}
                d={d}
                fill={color}
                stroke="var(--bb-bg, #ffffff)"
                strokeWidth={2}
                opacity={activeIndex === null || active ? 1 : 0.45}
                className={trans}
                onMouseEnter={() => {
                  setActiveIndex(i);
                  showTip(cx + Math.cos(mid) * (rOuter * 0.65), cy + Math.sin(mid) * (rOuter * 0.65), slice.label, [
                    { label: series[0]?.name ?? "Share", value: `${formatTick(slice.value)} (${share.toFixed(1)}%)`, color },
                  ]);
                }}
              />
            );
          })}
        </g>
        {type === "donut" ? (
          <g textAnchor="middle" className="pointer-events-none">
            <text x={cx} y={cy - 2} fontSize="16" fontWeight="600" fill="var(--bb-strong, currentColor)">
              {hovered ? `${hovered.share.toFixed(0)}%` : formatTick(total)}
            </text>
            <text x={cx} y={cy + 14} fontSize="11" fill="var(--bb-muted, currentColor)">
              {hovered ? clipLabel(hovered.slice.label, 14) : "Total"}
            </text>
          </g>
        ) : null}
      </svg>
    );
  } else if (type === "radial") {
    const first = series[0]?.values ?? [];
    const n = Math.max(1, Math.min(labels.length, first.length));
    const maxVal = Math.max(1, ...first.filter(isNum).map((v) => Math.max(0, v)));
    const tickInfo = niceAxisTicks(0, maxVal, 3);
    const scaleMax = Math.max(1, tickInfo.max);
    const cx = width / 2;
    const cy = height / 2;
    const outerR = Math.max(40, Math.min(width, height) * 0.44);
    const innerR = outerR * 0.24;
    const band = (outerR - innerR) / n;
    content = (
      <svg viewBox={`0 0 ${width} ${height}`} className="block size-full overflow-visible" style={fontStyle}>
        <g data-chart-series={series[0]?.name ?? "Radial"}>
          {Array.from({ length: n }, (_, i) => {
            const val = isNum(first[i]) ? Math.max(0, first[i]!) : 0;
            const r1 = outerR - i * band - 1;
            const r0 = Math.max(4, outerR - (i + 1) * band + 3);
            const span = Math.min(Math.PI * 1.9999, (val / scaleMax) * Math.PI * 2);
            const color = seriesColor(i);
            const active = activeIndex === i;
            return (
              <g
                key={i}
                opacity={activeIndex === null || active ? 1 : 0.45}
                className={trans}
                onMouseEnter={() => {
                  setActiveIndex(i);
                  showTip(cx, cy - r1, labels[i] || `Item ${i + 1}`, [{ label: series[0]?.name ?? "Value", value: formatTick(val), color }]);
                }}
              >
                <circle cx={cx} cy={cy} r={(r1 + r0) / 2} fill="none" stroke="var(--bb-surface, #e5e7eb)" strokeWidth={Math.max(2, r1 - r0)} />
                {val > 0 ? <path d={describeArc(cx, cy, r1, r0, -Math.PI / 2, -Math.PI / 2 + span)} fill={color} /> : null}
                <text x={cx - 6} y={cy - (r1 + r0) / 2 + 3} fontSize="10" textAnchor="end" fill="var(--bb-chart-axis, currentColor)">
                  {clipLabel(labels[i] || "", 12)}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    );
  } else if (type === "radar") {
    const n = Math.max(3, labels.length);
    const maxVal = Math.max(1, ...series.flatMap((s) => s.values.filter(isNum)));
    const tickInfo = niceAxisTicks(0, maxVal, 4);
    const scaleMax = Math.max(1, tickInfo.max);
    const cx = width / 2;
    const cy = height / 2;
    const radius = Math.max(40, Math.min(width * 0.34, height * 0.36));
    const angleFor = (idx: number) => -Math.PI / 2 + (idx * Math.PI * 2) / n;
    const pointAt = (idx: number, val: number) => {
      const a = angleFor(idx);
      const r = Math.max(0, (val / scaleMax) * radius);
      return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
    };
    content = (
      <svg viewBox={`0 0 ${width} ${height}`} className="block size-full overflow-visible" style={fontStyle}>
        {tickInfo.ticks.slice(1).map((tick, t) => {
          const pts = Array.from({ length: n }, (_, i) => pointAt(i, tick)).map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
          return <polygon key={t} points={pts} fill="none" stroke="var(--bb-chart-grid, currentColor)" strokeWidth={1} />;
        })}
        {labels.slice(0, n).map((label, i) => {
          const edge = pointAt(i, scaleMax);
          const lbl = pointAt(i, scaleMax * 1.16);
          const anchor = lbl.x < cx - 8 ? "end" : lbl.x > cx + 8 ? "start" : "middle";
          return (
            <g key={i}>
              <line x1={cx} y1={cy} x2={edge.x} y2={edge.y} stroke="var(--bb-chart-grid, currentColor)" strokeWidth={1} />
              <text x={lbl.x} y={lbl.y + 4} fontSize="11" textAnchor={anchor} fill="var(--bb-chart-axis, currentColor)">
                {clipLabel(label, 14)}
              </text>
            </g>
          );
        })}
        {series.map((s, sIdx) => {
          const color = seriesColor(sIdx, s.tone);
          const pts = Array.from({ length: n }, (_, i) => pointAt(i, isNum(s.values[i]) ? Math.max(0, s.values[i]!) : 0));
          const poly = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
          return (
            <g key={sIdx} data-chart-series={s.name}>
              <polygon points={poly} fill={color} fillOpacity={0.22} stroke={color} strokeWidth={2} />
              {pts.map((pt, i) => (
                <circle
                  key={i}
                  cx={pt.x}
                  cy={pt.y}
                  r={3.5}
                  fill={color}
                  onMouseEnter={() =>
                    showTip(pt.x, pt.y, labels[i] ?? "", series.map((row, j) => ({
                      label: row.name,
                      value: isNum(row.values[i]) ? formatTick(row.values[i]!) : "—",
                      color: seriesColor(j, row.tone),
                    })))
                  }
                />
              ))}
            </g>
          );
        })}
      </svg>
    );
  } else if (type === "funnel") {
    const first = series[0]?.values ?? [];
    const stages = labels.flatMap((label, i) => (isNum(first[i]) && first[i]! >= 0 ? [{ label: label || `Stage ${i + 1}`, value: first[i]! }] : []));
    const top = Math.max(1, stages[0]?.value ?? 1);
    const topPad = 12;
    const bottomPad = 12;
    const maxW = Math.min(340, width * 0.56);
    const cx = width * 0.36;
    const usableH = Math.max(40, height - topPad - bottomPad);
    const stepH = stages.length > 0 ? usableH / stages.length : usableH;
    content = (
      <svg viewBox={`0 0 ${width} ${height}`} className="block size-full overflow-visible" style={fontStyle}>
        <g data-chart-series={series[0]?.name ?? "Funnel"}>
          {stages.map((stage, i) => {
            const w0 = Math.max(18, (stage.value / top) * maxW);
            const nextVal = i + 1 < stages.length ? stages[i + 1]!.value : stage.value * 0.72;
            const w1 = Math.max(18, (nextVal / top) * maxW);
            const y0 = topPad + i * stepH;
            const y1 = y0 + stepH - 3;
            const color = seriesColor(i);
            const pts = `${cx - w0 / 2},${y0} ${cx + w0 / 2},${y0} ${cx + w1 / 2},${y1} ${cx - w1 / 2},${y1}`;
            const pct = top > 0 ? ((stage.value / top) * 100).toFixed(0) : "0";
            return (
              <g
                key={i}
                opacity={activeIndex === null || activeIndex === i ? 1 : 0.45}
                className={trans}
                onMouseEnter={() => {
                  setActiveIndex(i);
                  showTip(cx + w0 / 2, (y0 + y1) / 2, stage.label, [
                    { label: series[0]?.name ?? "Count", value: `${formatTick(stage.value)} (${pct}%)`, color },
                  ]);
                }}
              >
                <polygon points={pts} fill={color} rx={3} />
                <text x={cx + maxW / 2 + 12} y={(y0 + y1) / 2 + 4} fontSize="12" fill="var(--bb-text, currentColor)">
                  {`${clipLabel(stage.label, 18)}: ${formatTick(stage.value)} (${pct}%)`}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    );
  } else if (type === "heatmap") {
    const nums = series.flatMap((s) => s.values.filter(isNum));
    const min = nums.length ? Math.min(...nums) : 0;
    const max = nums.length ? Math.max(...nums) : 1;
    const leftPad = Math.min(120, Math.max(56, Math.max(4, ...series.map((s) => s.name.length)) * 7));
    const topPad = 14;
    const bottomPad = xLabel ? 44 : 26;
    const rightPad = 12;
    const plotW = Math.max(60, width - leftPad - rightPad);
    const plotH = Math.max(40, height - topPad - bottomPad);
    const cols = Math.max(1, labels.length);
    const rows = Math.max(1, series.length);
    const cellW = plotW / cols;
    const cellH = plotH / rows;
    content = (
      <svg viewBox={`0 0 ${width} ${height}`} className="block size-full overflow-visible" style={fontStyle}>
        {series.map((s, y) => (
          <g key={y} data-chart-series={s.name}>
            <text x={leftPad - 8} y={topPad + y * cellH + cellH / 2 + 4} fontSize="11" textAnchor="end" fill="var(--bb-chart-axis, currentColor)">
              {clipLabel(s.name, 15)}
            </text>
            {labels.map((label, x) => {
              const val = s.values[x];
              if (!isNum(val)) return null;
              const ratio = max === min ? 1 : (val - min) / (max - min);
              const opacity = 0.18 + ratio * 0.77;
              const cx = leftPad + x * cellW;
              const cy = topPad + y * cellH;
              return (
                <g
                  key={x}
                  onMouseEnter={() =>
                    showTip(cx + cellW / 2, cy + 4, `${s.name} · ${label}`, [
                      { label: "Value", value: formatTick(val), color: "var(--bb-chart-1)" },
                    ])
                  }
                >
                  <rect x={cx + 1.5} y={cy + 1.5} width={Math.max(4, cellW - 3)} height={Math.max(4, cellH - 3)} rx={4} fill="var(--bb-chart-1)" fillOpacity={opacity} />
                  {cellW >= 28 && cellH >= 22 ? (
                    <text x={cx + cellW / 2} y={cy + cellH / 2 + 4} fontSize="11" fontWeight="500" textAnchor="middle" fill="var(--bb-strong, currentColor)">
                      {formatTick(val)}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </g>
        ))}
        {labels.map((label, x) => (
          <text key={x} x={leftPad + x * cellW + cellW / 2} y={topPad + plotH + 16} fontSize="11" textAnchor="middle" fill="var(--bb-chart-axis, currentColor)">
            {clipLabel(label, 10)}
          </text>
        ))}
        {xLabel ? (
          <text x={leftPad + plotW / 2} y={height - 4} fontSize="11" textAnchor="middle" fill="var(--bb-chart-axis, currentColor)">
            {xLabel}
          </text>
        ) : null}
      </svg>
    );
  } else if (type === "box") {
    const boxes = series.map((s) => boxSummary(readSample(s.name, s.values).values));
    const allNums = boxes.flatMap((b) => (b ? [b.low, b.high, ...b.outliers] : []));
    const tickInfo = niceAxisTicks(allNums.length ? Math.min(...allNums) : 0, allNums.length ? Math.max(...allNums) : 10, 5);
    const leftPad = Math.min(160, Math.max(84, Math.max(8, ...series.map((s) => s.name.length + 6)) * 6.5));
    const rightPad = 18;
    const topPad = 12;
    const bottomPad = xLabel || yLabel ? 42 : 26;
    const plotW = Math.max(60, width - leftPad - rightPad);
    const plotH = Math.max(40, height - topPad - bottomPad);
    const span = Math.max(1e-9, tickInfo.max - tickInfo.min);
    const toX = (v: number) => leftPad + ((v - tickInfo.min) / span) * plotW;
    const bandH = plotH / Math.max(1, series.length);
    content = (
      <svg viewBox={`0 0 ${width} ${height}`} className="block size-full overflow-visible" style={fontStyle}>
        {tickInfo.ticks.map((tick, i) => {
          const x = toX(tick);
          return (
            <g key={i}>
              <line x1={x} y1={topPad} x2={x} y2={topPad + plotH} stroke="var(--bb-chart-grid, currentColor)" strokeWidth={1} />
              <text x={x} y={topPad + plotH + 15} fontSize="11" textAnchor="middle" fill="var(--bb-chart-axis, currentColor)">
                {formatTick(tick)}
              </text>
            </g>
          );
        })}
        {series.map((s, i) => {
          const b = boxes[i];
          const cy = topPad + (i + 0.5) * bandH;
          const color = seriesColor(i, s.tone);
          const boxH = Math.min(26, Math.max(12, bandH * 0.5));
          return (
            <g key={i} data-chart-series={s.name}>
              <text x={leftPad - 8} y={cy + 4} fontSize="11" textAnchor="end" fill="var(--bb-text, currentColor)">
                {`${clipLabel(s.name, 14)} (n=${b?.n ?? 0})`}
              </text>
              {b ? (
                <g
                  onMouseEnter={() =>
                    showTip(toX(b.median), cy - boxH / 2, `${s.name} (n=${b.n})`, [
                      { label: "Min / Low", value: formatTick(b.low), color },
                      { label: "Median (Q1–Q3)", value: `${formatTick(b.median)} (${formatTick(b.q1)}–${formatTick(b.q3)})`, color },
                      { label: "High / Max", value: formatTick(b.high), color },
                    ])
                  }
                >
                  <line x1={toX(b.low)} y1={cy} x2={toX(b.high)} y2={cy} stroke={color} strokeWidth={1.5} />
                  <line x1={toX(b.low)} y1={cy - boxH * 0.35} x2={toX(b.low)} y2={cy + boxH * 0.35} stroke={color} strokeWidth={1.5} />
                  <line x1={toX(b.high)} y1={cy - boxH * 0.35} x2={toX(b.high)} y2={cy + boxH * 0.35} stroke={color} strokeWidth={1.5} />
                  <rect x={toX(b.q1)} y={cy - boxH / 2} width={Math.max(2, toX(b.q3) - toX(b.q1))} height={boxH} rx={2} fill={color} fillOpacity={0.22} stroke={color} strokeWidth={1.5} />
                  <line x1={toX(b.median)} y1={cy - boxH / 2} x2={toX(b.median)} y2={cy + boxH / 2} stroke={color} strokeWidth={2.5} />
                  {b.outliers.map((outVal, oi) => (
                    <circle key={oi} cx={toX(outVal)} cy={cy} r={3} fill="none" stroke={color} strokeWidth={1.5} />
                  ))}
                </g>
              ) : null}
            </g>
          );
        })}
        {yLabel || xLabel ? (
          <text x={leftPad + plotW / 2} y={height - 4} fontSize="11" textAnchor="middle" fill="var(--bb-chart-axis, currentColor)">
            {yLabel ?? xLabel}
          </text>
        ) : null}
      </svg>
    );
  } else if (type === "horizontalBar") {
    const nums = series.flatMap((s) => s.values.filter(isNum));
    const tickInfo = niceAxisTicks(Math.min(0, ...nums), Math.max(0, ...nums), 5);
    const leftPad = Math.min(160, Math.max(64, Math.max(4, ...labels.map((l) => l.length)) * 6.5));
    const rightPad = 18;
    const topPad = 10;
    const bottomPad = yLabel ? 42 : 26;
    const plotW = Math.max(60, width - leftPad - rightPad);
    const plotH = Math.max(40, height - topPad - bottomPad);
    const span = Math.max(1e-9, tickInfo.max - tickInfo.min);
    const toX = (v: number) => leftPad + ((v - tickInfo.min) / span) * plotW;
    const zeroX = toX(0);
    const nRows = Math.max(1, labels.length);
    const bandH = plotH / nRows;
    const nSer = Math.max(1, series.length);
    const barH = Math.max(4, Math.min(20, (bandH * 0.72) / nSer));
    const groupH = barH * nSer;
    content = (
      <svg viewBox={`0 0 ${width} ${height}`} className="block size-full overflow-visible" style={fontStyle}>
        {tickInfo.ticks.map((tick, i) => {
          const x = toX(tick);
          return (
            <g key={i}>
              <line x1={x} y1={topPad} x2={x} y2={topPad + plotH} stroke="var(--bb-chart-grid, currentColor)" strokeWidth={tick === 0 ? 1.5 : 1} />
              <text x={x} y={topPad + plotH + 15} fontSize="11" textAnchor="middle" fill="var(--bb-chart-axis, currentColor)">
                {formatTick(tick)}
              </text>
            </g>
          );
        })}
        {series.map((s, sIdx) => {
          const color = seriesColor(sIdx, s.tone);
          return (
            <g key={sIdx} data-chart-series={s.name}>
              {labels.map((_, rIdx) => {
                const val = s.values[rIdx];
                if (!isNum(val)) return null;
                const y = topPad + rIdx * bandH + (bandH - groupH) / 2 + sIdx * barH;
                const endX = toX(val);
                const rx = Math.min(zeroX, endX);
                const rw = Math.max(1, Math.abs(endX - zeroX));
                return (
                  <rect
                    key={rIdx}
                    x={rx}
                    y={y}
                    width={rw}
                    height={Math.max(2, barH - 2)}
                    rx={2}
                    fill={color}
                    opacity={activeIndex === null || activeIndex === rIdx ? 1 : 0.45}
                    className={trans}
                    onMouseEnter={() => {
                      setActiveIndex(rIdx);
                      showTip(endX, y, labels[rIdx] ?? "", series.map((row, j) => ({
                        label: row.name,
                        value: isNum(row.values[rIdx]) ? formatTick(row.values[rIdx]!) : "—",
                        color: seriesColor(j, row.tone),
                      })));
                    }}
                  />
                );
              })}
            </g>
          );
        })}
        {labels.map((label, rIdx) => (
          <text key={rIdx} x={leftPad - 8} y={topPad + (rIdx + 0.5) * bandH + 4} fontSize="11" textAnchor="end" fill="var(--bb-chart-axis, currentColor)">
            {clipLabel(label, 18)}
          </text>
        ))}
        {yLabel ? (
          <text x={leftPad + plotW / 2} y={height - 4} fontSize="11" textAnchor="middle" fill="var(--bb-chart-axis, currentColor)">
            {yLabel}
          </text>
        ) : null}
      </svg>
    );
  } else if (type === "scatter") {
    const xs = labels.map(parseNumber);
    const ptsPerSeries = series.map((s) =>
      xs.flatMap((x, i) => (x !== null && isNum(s.values[i]) ? [{ x, y: s.values[i]! }] : [])),
    );
    const allX = ptsPerSeries.flatMap((pts) => pts.map((p) => p.x));
    const allY = ptsPerSeries.flatMap((pts) => pts.map((p) => p.y));
    const xTicks = niceAxisTicks(allX.length ? Math.min(...allX) : 0, allX.length ? Math.max(...allX) : 10, 5);
    const yTicks = niceAxisTicks(allY.length ? Math.min(...allY) : 0, allY.length ? Math.max(...allY) : 10, 5);
    const leftPad = yLabel ? 54 : 42;
    const rightPad = 16;
    const topPad = 12;
    const bottomPad = xLabel ? 42 : 28;
    const plotW = Math.max(60, width - leftPad - rightPad);
    const plotH = Math.max(40, height - topPad - bottomPad);
    const toX = (v: number) => leftPad + ((v - xTicks.min) / Math.max(1e-9, xTicks.max - xTicks.min)) * plotW;
    const toY = (v: number) => topPad + plotH - ((v - yTicks.min) / Math.max(1e-9, yTicks.max - yTicks.min)) * plotH;
    content = (
      <svg viewBox={`0 0 ${width} ${height}`} className="block size-full overflow-visible" style={fontStyle}>
        {yTicks.ticks.map((tick, i) => {
          const y = toY(tick);
          return (
            <g key={i}>
              <line x1={leftPad} y1={y} x2={leftPad + plotW} y2={y} stroke="var(--bb-chart-grid, currentColor)" strokeWidth={1} />
              <text x={leftPad - 6} y={y + 4} fontSize="11" textAnchor="end" fill="var(--bb-chart-axis, currentColor)">
                {formatTick(tick)}
              </text>
            </g>
          );
        })}
        {xTicks.ticks.map((tick, i) => {
          const x = toX(tick);
          return (
            <g key={i}>
              <line x1={x} y1={topPad} x2={x} y2={topPad + plotH} stroke="var(--bb-chart-grid, currentColor)" strokeWidth={1} opacity={0.5} />
              <text x={x} y={topPad + plotH + 15} fontSize="11" textAnchor="middle" fill="var(--bb-chart-axis, currentColor)">
                {formatTick(tick)}
              </text>
            </g>
          );
        })}
        {series.map((s, sIdx) => {
          const color = seriesColor(sIdx, s.tone);
          return (
            <g key={sIdx} data-chart-series={s.name}>
              {ptsPerSeries[sIdx]!.map((pt, pi) => {
                const cx = toX(pt.x);
                const cy = toY(pt.y);
                return (
                  <circle
                    key={pi}
                    cx={cx}
                    cy={cy}
                    r={4}
                    fill={color}
                    fillOpacity={0.85}
                    onMouseEnter={() =>
                      showTip(cx, cy, s.name, [
                        { label: xLabel || "x", value: formatTick(pt.x), color },
                        { label: yLabel || "y", value: formatTick(pt.y), color },
                      ])
                    }
                  />
                );
              })}
            </g>
          );
        })}
        {xLabel ? (
          <text x={leftPad + plotW / 2} y={height - 4} fontSize="11" textAnchor="middle" fill="var(--bb-chart-axis, currentColor)">
            {xLabel}
          </text>
        ) : null}
        {yLabel ? (
          <text x={14} y={topPad + plotH / 2} fontSize="11" textAnchor="middle" transform={`rotate(-90 14 ${topPad + plotH / 2})`} fill="var(--bb-chart-axis, currentColor)">
            {yLabel}
          </text>
        ) : null}
      </svg>
    );
  } else {
    // bar, stackedBar, line, area, histogram
    const effLabels = type === "histogram" && bins ? bins.edges.slice(0, -1).map((edge, i) => `${edge}–${bins.edges[i + 1]}`) : labels;
    const effSeries: readonly SvgSeries[] =
      type === "histogram" && bins
        ? series.map((s, i) => ({ name: s.name, values: [...(bins.counts[i] ?? [])], tone: s.tone }))
        : series;
    const nCats = Math.max(1, effLabels.length);
    const allNums =
      type === "stackedBar"
        ? Array.from({ length: nCats }, (_, c) => {
            let pos = 0;
            let neg = 0;
            for (const s of effSeries) {
              const v = s.values[c];
              if (isNum(v)) {
                if (v >= 0) pos += v;
                else neg += v;
              }
            }
            return [neg, pos];
          }).flat()
        : effSeries.flatMap((s) => s.values.filter(isNum));
    const hasNegative = allNums.some((v) => v < 0);
    const yTicks = niceAxisTicks(hasNegative ? Math.min(0, ...allNums) : 0, Math.max(0, ...allNums), 5);
    const leftPad = yLabel ? 54 : 42;
    const rightPad = 14;
    const topPad = 12;
    const bottomPad = xLabel ? 42 : 28;
    const plotW = Math.max(60, width - leftPad - rightPad);
    const plotH = Math.max(40, height - topPad - bottomPad);
    const ySpan = Math.max(1e-9, yTicks.max - yTicks.min);
    const toY = (v: number) => topPad + plotH - ((v - yTicks.min) / ySpan) * plotH;
    const zeroY = toY(Math.max(yTicks.min, Math.min(yTicks.max, 0)));
    const bandW = plotW / nCats;
    const xStep = nCats > 1 ? Math.ceil(nCats / Math.max(2, Math.floor(plotW / 58))) : 1;

    content = (
      <svg viewBox={`0 0 ${width} ${height}`} className="block size-full overflow-visible" style={fontStyle}>
        {yTicks.ticks.map((tick, i) => {
          const y = toY(tick);
          return (
            <g key={i}>
              <line x1={leftPad} y1={y} x2={leftPad + plotW} y2={y} stroke="var(--bb-chart-grid, currentColor)" strokeWidth={tick === 0 ? 1.5 : 1} />
              <text x={leftPad - 6} y={y + 4} fontSize="11" textAnchor="end" fill="var(--bb-chart-axis, currentColor)">
                {formatTick(tick)}
              </text>
            </g>
          );
        })}
        {type === "line" || type === "area" ? (
          <>
            {activeIndex !== null ? (
              <line
                x1={leftPad + (activeIndex + 0.5) * bandW}
                y1={topPad}
                x2={leftPad + (activeIndex + 0.5) * bandW}
                y2={topPad + plotH}
                stroke="var(--bb-chart-grid, currentColor)"
                strokeDasharray="3 3"
              />
            ) : null}
            {effSeries.map((s, sIdx) => {
              const color = seriesColor(sIdx, s.tone);
              const segments: { x: number; y: number; idx: number; val: number }[][] = [];
              let current: { x: number; y: number; idx: number; val: number }[] = [];
              for (let i = 0; i < effLabels.length; i++) {
                const v = s.values[i];
                if (isNum(v)) {
                  current.push({ x: leftPad + (i + 0.5) * bandW, y: toY(v), idx: i, val: v });
                } else if (current.length) {
                  segments.push(current);
                  current = [];
                }
              }
              if (current.length) segments.push(current);
              const lines = buildSegmentedPaths(segments);
              const areas = type === "area" ? buildAreaPaths(segments, zeroY) : [];
              return (
                <g key={sIdx} data-chart-series={s.name}>
                  {areas.map((d, si) => (d ? <path key={si} d={d} fill={color} fillOpacity={0.18} /> : null))}
                  {lines.map((d, si) => (d ? <path key={si} d={d} fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" /> : null))}
                  {segments.flat().map((pt) => (
                    <circle
                      key={pt.idx}
                      cx={pt.x}
                      cy={pt.y}
                      r={activeIndex === pt.idx ? 4.5 : nCats <= 12 ? 3 : 2.5}
                      fill={color}
                      onMouseEnter={() => {
                        setActiveIndex(pt.idx);
                        showTip(pt.x, pt.y, effLabels[pt.idx] ?? "", effSeries.map((row, j) => ({
                          label: row.name,
                          value: isNum(row.values[pt.idx]) ? formatTick(row.values[pt.idx]!) : "—",
                          color: seriesColor(j, row.tone),
                        })));
                      }}
                    />
                  ))}
                </g>
              );
            })}
          </>
        ) : type === "stackedBar" ? (
          effSeries.map((s, sIdx) => {
            const color = seriesColor(sIdx, s.tone);
            const barW = Math.max(4, Math.min(48, bandW * 0.68));
            return (
              <g key={sIdx} data-chart-series={s.name}>
                {effLabels.map((_, cIdx) => {
                  const val = s.values[cIdx];
                  if (!isNum(val) || val === 0) return null;
                  let base = 0;
                  for (let k = 0; k < sIdx; k++) {
                    const prev = effSeries[k]!.values[cIdx];
                    if (isNum(prev) && ((val > 0 && prev > 0) || (val < 0 && prev < 0))) base += prev;
                  }
                  const yA = toY(base);
                  const yB = toY(base + val);
                  const ry = Math.min(yA, yB);
                  const rh = Math.max(1, Math.abs(yB - yA));
                  const rx = leftPad + cIdx * bandW + (bandW - barW) / 2;
                  return (
                    <rect
                      key={cIdx}
                      x={rx}
                      y={ry}
                      width={barW}
                      height={rh}
                      rx={1.5}
                      fill={color}
                      opacity={activeIndex === null || activeIndex === cIdx ? 1 : 0.45}
                      className={trans}
                      onMouseEnter={() => {
                        setActiveIndex(cIdx);
                        showTip(rx + barW / 2, ry, effLabels[cIdx] ?? "", effSeries.map((row, j) => ({
                          label: row.name,
                          value: isNum(row.values[cIdx]) ? formatTick(row.values[cIdx]!) : "—",
                          color: seriesColor(j, row.tone),
                        })));
                      }}
                    />
                  );
                })}
              </g>
            );
          })
        ) : (
          effSeries.map((s, sIdx) => {
            const color = seriesColor(sIdx, s.tone);
            const nSer = Math.max(1, effSeries.length);
            const gapRatio = type === "histogram" ? 0.94 : 0.72;
            const groupW = Math.min(84, bandW * gapRatio);
            const barW = Math.max(2, groupW / nSer);
            const innerGap = type === "histogram" ? 1 : Math.min(3, barW * 0.15);
            return (
              <g key={sIdx} data-chart-series={s.name}>
                {effLabels.map((_, cIdx) => {
                  const val = s.values[cIdx];
                  if (!isNum(val)) return null;
                  const yVal = toY(val);
                  const ry = Math.min(zeroY, yVal);
                  const rh = Math.max(1, Math.abs(zeroY - yVal));
                  const rx = leftPad + cIdx * bandW + (bandW - groupW) / 2 + sIdx * barW;
                  return (
                    <rect
                      key={cIdx}
                      x={rx}
                      y={ry}
                      width={Math.max(1.5, barW - innerGap)}
                      height={rh}
                      rx={type === "histogram" ? 1 : 2}
                      fill={color}
                      opacity={activeIndex === null || activeIndex === cIdx ? 1 : 0.45}
                      className={trans}
                      onMouseEnter={() => {
                        setActiveIndex(cIdx);
                        showTip(rx + barW / 2, ry, effLabels[cIdx] ?? "", effSeries.map((row, j) => ({
                          label: row.name,
                          value: isNum(row.values[cIdx]) ? formatTick(row.values[cIdx]!) : "—",
                          color: seriesColor(j, row.tone),
                        })));
                      }}
                    />
                  );
                })}
              </g>
            );
          })
        )}
        {effLabels.map((label, cIdx) =>
          cIdx % xStep === 0 ? (
            <text key={cIdx} x={leftPad + (cIdx + 0.5) * bandW} y={topPad + plotH + 15} fontSize="11" textAnchor="middle" fill="var(--bb-chart-axis, currentColor)">
              {clipLabel(label, 12)}
            </text>
          ) : null,
        )}
        {xLabel ? (
          <text x={leftPad + plotW / 2} y={height - 4} fontSize="11" textAnchor="middle" fill="var(--bb-chart-axis, currentColor)">
            {xLabel}
          </text>
        ) : null}
        {yLabel ? (
          <text x={14} y={topPad + plotH / 2} fontSize="11" textAnchor="middle" transform={`rotate(-90 14 ${topPad + plotH / 2})`} fill="var(--bb-chart-axis, currentColor)">
            {yLabel}
          </text>
        ) : null}
      </svg>
    );
  }

  return (
    <div ref={hostRef} onMouseLeave={clearTip} className="relative size-full select-none">
      {content}
      <SvgTooltip tip={tip} />
    </div>
  );
}
