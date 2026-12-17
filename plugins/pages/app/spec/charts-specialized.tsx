// Specialized pure-React MIT SVG visualizations: Sparkline, Gauge, CalendarHeatmap, Treemap, and Waterfall.
import { useRef, useState } from "react";
import { visibleTiles, type Span, type Tile } from "./groups/dev-logic.js";
import {
  CHART_PALETTE,
  formatTick,
  squarify,
  SvgTooltip,
  TONE_COLOR,
  useChartClass,
  useChartStyles,
  useContainerWidth,
  type Tone,
  type TooltipInfo,
} from "./charts-theme.js";

const GROUP_COLORS = [0, 2, 3, 4, 1];
const HEAT_OPACITY = [0, 0.3, 0.55, 0.8, 1] as const;
const clipText = (text: string, max: number) => (text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text);

export function SvgSparkline({ values, tone, label }: { values: readonly number[]; tone: Tone; label: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useChartStyles(ref);
  const chartClass = useChartClass();
  if (values.length === 0) return null;

  const w = 80;
  const h = 20;
  const pad = 3;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const color = TONE_COLOR[tone] ?? TONE_COLOR.info;
  const points = values.map((v, i) => {
    const x = values.length === 1 ? w / 2 : pad + (i / (values.length - 1)) * (w - pad * 2);
    const y = span === 0 ? h / 2 : h - pad - ((v - min) / span) * (h - pad * 2);
    return { x, y };
  });
  const line = points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const last = points[points.length - 1]!;
  const area = `${line} L ${last.x.toFixed(1)} ${(h - pad).toFixed(1)} L ${points[0]!.x.toFixed(1)} ${(h - pad).toFixed(1)} Z`;

  return (
    <span ref={ref} role="img" aria-label={label} className={`${chartClass} relative inline-block h-5 w-20 shrink-0 align-middle`}>
      <svg viewBox={`0 0 ${w} ${h}`} aria-hidden="true" className="block size-full">
        <path d={area} fill={color} fillOpacity={0.14} />
        <path d={line} fill="none" stroke={color} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
        <circle cx={last.x} cy={last.y} r={2} fill={color} />
      </svg>
    </span>
  );
}

export function SvgGauge({ value, max, tone, formattedValue }: { value: number; max: number; tone: Tone; formattedValue: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useChartStyles(ref);
  const chartClass = useChartClass();
  const safeMax = max > 0 ? max : 100;
  const pct = Math.max(0, Math.min(1, value / safeMax));
  const color = TONE_COLOR[tone] ?? TONE_COLOR.info;

  const cx = 72;
  const cy = 67;
  const r = 55;
  const strokeWidth = 11;
  const arcLen = Math.PI * r;
  const trackPath = `M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`;

  return (
    <div ref={ref} className={`${chartClass} relative h-[77px] w-full`}>
      <svg viewBox="0 0 144 77" aria-hidden="true" className="block size-full">
        <path d={trackPath} fill="none" stroke="var(--bb-surface, #e5e7eb)" strokeWidth={strokeWidth} strokeLinecap="butt" />
        {pct > 0 ? (
          <path
            d={trackPath}
            fill="none"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeDasharray={`${(arcLen * pct).toFixed(2)} ${arcLen.toFixed(2)}`}
            strokeLinecap="butt"
          />
        ) : null}
      </svg>
      <span aria-hidden="true" className="absolute inset-x-0 bottom-2 text-center text-lg font-semibold leading-none tabular-nums text-foreground">
        {formattedValue}
      </span>
    </div>
  );
}

export type CalendarCell = { x: number; y: number; value: number; level: number };

export function SvgCalendarHeatmap({
  cells,
  months,
  weeks,
  start,
  tone,
  summary,
  formatDay,
  formatValue,
}: {
  cells: readonly CalendarCell[];
  months: readonly { week: number; label: string }[];
  weeks: number;
  start: number;
  tone: Tone;
  summary: string;
  formatDay: (day: number) => string;
  formatValue: (value: number) => string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useChartStyles(ref);
  const chartClass = useChartClass();
  const [tip, setTip] = useState<TooltipInfo | null>(null);

  const step = 13;
  const left = 28;
  const top = 16;
  const width = left + Math.max(1, weeks) * step;
  const height = top + 7 * step;
  const color = TONE_COLOR[tone] ?? TONE_COLOR.success;
  const dayLabels = [
    { row: 1, text: "Mon" },
    { row: 3, text: "Wed" },
    { row: 5, text: "Fri" },
  ];

  return (
    <div className="overflow-x-auto">
      <div
        ref={ref}
        role="img"
        aria-label={summary}
        onMouseLeave={() => setTip(null)}
        className={`${chartClass} relative`}
        style={{ width, height }}
      >
        <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true" className="block size-full overflow-visible">
          {months.map((m, i) => (
            <text key={i} x={left + m.week * step} y={11} fontSize="10" fill="var(--bb-chart-axis, currentColor)">
              {m.label}
            </text>
          ))}
          {dayLabels.map((d) => (
            <text key={d.row} x={0} y={top + d.row * step + 9} fontSize="10" fill="var(--bb-chart-axis, currentColor)">
              {d.text}
            </text>
          ))}
          {cells.map((cell, i) => {
            const cx = left + cell.x * step;
            const cy = top + cell.y * step;
            const opacity = HEAT_OPACITY[Math.max(0, Math.min(4, cell.level))] ?? 0;
            return (
              <rect
                key={i}
                x={cx}
                y={cy}
                width={step - 2}
                height={step - 2}
                rx={2}
                fill={cell.level === 0 ? "var(--bb-surface, #e5e7eb)" : color}
                fillOpacity={cell.level === 0 ? 1 : opacity}
                onMouseEnter={() =>
                  setTip({
                    x: cx + step / 2,
                    y: cy,
                    containerWidth: width,
                    title: formatDay(start + cell.x * 7 + cell.y),
                    lines: [{ label: "Count", value: formatValue(cell.value), color: cell.level === 0 ? undefined : color }],
                  })
                }
              />
            );
          })}
        </svg>
        <SvgTooltip tip={tip} />
      </div>
    </div>
  );
}

export function SvgTreemap({
  tiles,
  total,
  ariaLabel,
  formatValue,
}: {
  tiles: readonly Tile[];
  total: number;
  ariaLabel: string;
  formatValue: (value: number) => string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useChartStyles(ref);
  const chartClass = useChartClass();
  const width = useContainerWidth(ref, 560);
  const [tip, setTip] = useState<TooltipInfo | null>(null);
  const height = Math.max(180, Math.round((width * 9) / 16));

  const shareText = (value: number) => `${formatValue(value)} (${total > 0 ? ((value / total) * 100).toFixed(1) : 0}%)`;
  const named = [...new Set(tiles.map((tile) => tile.group ?? ""))];

  type RenderRect = { key: string; name: string; value: number; x: number; y: number; w: number; h: number; color: string; isHeader?: boolean };
  const rects: RenderRect[] = [];

  if (named.length < 2) {
    const kept = visibleTiles(tiles);
    const color = CHART_PALETTE[GROUP_COLORS[0]!]!;
    for (const [i, box] of squarify(kept, 0, 0, width, height).entries()) {
      rects.push({ key: `t-${i}`, name: box.item.name, value: box.item.value, x: box.x, y: box.y, w: box.w, h: box.h, color });
    }
  } else {
    const groups = visibleTiles(
      named.map((name) => ({
        name: name || "Other",
        group: name,
        value: tiles.filter((tile) => (tile.group ?? "") === name).reduce((sum, tile) => sum + tile.value, 0),
      })),
      12,
    );
    const groupBoxes = squarify(groups, 0, 0, width, height);
    for (const [gIdx, gBox] of groupBoxes.entries()) {
      const ci = GROUP_COLORS[Math.max(0, named.indexOf(gBox.item.group ?? "")) % GROUP_COLORS.length]!;
      const color = CHART_PALETTE[ci % CHART_PALETTE.length]!;
      if (gBox.item.more) {
        rects.push({ key: `gmore-${gIdx}`, name: gBox.item.name, value: gBox.item.value, x: gBox.x, y: gBox.y, w: gBox.w, h: gBox.h, color });
        continue;
      }
      const headerH = gBox.h >= 44 && gBox.w >= 54 ? 18 : 0;
      if (headerH > 0) {
        rects.push({ key: `gh-${gIdx}`, name: gBox.item.name, value: gBox.item.value, x: gBox.x, y: gBox.y, w: gBox.w, h: headerH, color, isHeader: true });
      }
      const children = visibleTiles(tiles.filter((tile) => (tile.group ?? "") === gBox.item.group), 12);
      for (const [cIdx, cBox] of squarify(children, gBox.x, gBox.y + headerH, gBox.w, Math.max(0, gBox.h - headerH)).entries()) {
        rects.push({ key: `gc-${gIdx}-${cIdx}`, name: cBox.item.name, value: cBox.item.value, x: cBox.x, y: cBox.y, w: cBox.w, h: cBox.h, color });
      }
    }
  }

  return (
    <div
      ref={ref}
      role="img"
      aria-label={ariaLabel}
      onMouseLeave={() => setTip(null)}
      className={`${chartClass} relative aspect-[16/9] w-full min-w-0 select-none`}
    >
      <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true" className="block size-full">
        {rects.map((r) => {
          const pad = r.isHeader ? 2 : 0.75;
          const rw = Math.max(0, r.w - pad * 2);
          const rh = Math.max(0, r.h - pad * 2);
          const maxChars = Math.max(3, Math.floor((rw - 10) / 6.5));
          return (
            <g
              key={r.key}
              onMouseEnter={() =>
                setTip({
                  x: r.x + r.w / 2,
                  y: r.y + 4,
                  containerWidth: width,
                  title: r.name,
                  lines: [{ label: r.isHeader ? "Group total" : "Size", value: shareText(r.value), color: r.color }],
                })
              }
            >
              <rect
                x={r.x + pad}
                y={r.y + pad}
                width={rw}
                height={rh}
                rx={2}
                fill={r.color}
                fillOpacity={r.isHeader ? 0.14 : 0.28}
                stroke="var(--bb-bg, #ffffff)"
                strokeWidth={r.isHeader ? 0 : 1}
              />
              {r.isHeader && rw >= 48 ? (
                <text x={r.x + 6} y={r.y + 13} fontSize="10.5" fontWeight="600" fill="var(--bb-text, currentColor)">
                  {`${clipText(r.name, maxChars)} ${formatValue(r.value)}`}
                </text>
              ) : null}
              {!r.isHeader && rw >= 48 && rh >= 24 ? (
                <text x={r.x + 6} y={r.y + 15} fontSize="11" fill="var(--bb-text, currentColor)">
                  {clipText(r.name, maxChars)}
                </text>
              ) : null}
              {!r.isHeader && rw >= 48 && rh >= 38 ? (
                <text x={r.x + 6} y={r.y + 29} fontSize="10" fill="var(--bb-muted, currentColor)">
                  {formatValue(r.value)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      <SvgTooltip tip={tip} />
    </div>
  );
}

export function SvgWaterfall({
  spans,
  ticks,
  ariaLabel,
  formatMs,
}: {
  spans: readonly Span[];
  ticks: readonly number[];
  ariaLabel: string;
  formatMs: (ms: number) => string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useChartStyles(ref);
  const chartClass = useChartClass();
  const width = useContainerWidth(ref, 560);
  const [tip, setTip] = useState<TooltipInfo | null>(null);

  const rowH = 24;
  const headerH = 22;
  const height = headerH + Math.max(1, spans.length) * rowH + 6;
  const tickMax = Math.max(1e-6, ticks[ticks.length - 1] ?? 1);
  const labelW = Math.min(200, Math.max(96, Math.round(width * 0.34)));
  const durW = 60;
  const plotW = Math.max(60, width - labelW - durW);
  const toX = (ms: number) => labelW + (ms / tickMax) * plotW;

  return (
    <div
      ref={ref}
      role="img"
      aria-label={ariaLabel}
      onMouseLeave={() => setTip(null)}
      className={`${chartClass} relative min-w-0 select-none`}
      style={{ height }}
    >
      <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true" className="block size-full overflow-visible">
        {ticks.map((tick, i) => {
          const x = toX(tick);
          return (
            <g key={i}>
              <text x={x} y={13} fontSize="10" textAnchor={i === ticks.length - 1 ? "end" : "middle"} fill="var(--bb-chart-axis, currentColor)">
                {formatTick(tick)}ms
              </text>
              <line x1={x} y1={headerH - 2} x2={x} y2={height - 4} stroke="var(--bb-chart-grid, currentColor)" strokeWidth={1} />
            </g>
          );
        })}
        {spans.map((span, i) => {
          const cy = headerH + i * rowH;
          const x0 = toX(span.start);
          const barW = Math.max(3, (span.duration / tickMax) * plotW);
          const indent = Math.min(span.depth * 10, labelW * 0.45);
          const maxLabelChars = Math.max(6, Math.floor((labelW - indent - 8) / 6.5));
          const color = span.failed ? TONE_COLOR.danger : TONE_COLOR.info;
          return (
            <g
              key={i}
              onMouseEnter={() =>
                setTip({
                  x: Math.min(width - 8, x0 + barW / 2),
                  y: cy + 4,
                  containerWidth: width,
                  title: span.name,
                  lines: [
                    { label: "Start", value: formatMs(span.start), color },
                    { label: "Duration", value: `${formatMs(span.duration)}${span.failed ? " (failed)" : ""}`, color },
                    ...(span.detail ? [{ label: "Detail", value: span.detail }] : []),
                  ],
                })
              }
            >
              <title>{span.detail ? `${span.name} · ${span.detail}` : span.name}</title>
              <text x={indent} y={cy + 15} fontSize="11" fill={span.failed ? TONE_COLOR.danger : "var(--bb-text, currentColor)"}>
                {clipText(span.name, maxLabelChars)}
              </text>
              <rect x={x0} y={cy + 7} width={barW} height={10} rx={2} fill={color} />
              <text x={width - 2} y={cy + 15} fontSize="10.5" textAnchor="end" fill="var(--bb-muted, currentColor)">
                {formatMs(span.duration)}
              </text>
            </g>
          );
        })}
      </svg>
      <SvgTooltip tip={tip} />
    </div>
  );
}
