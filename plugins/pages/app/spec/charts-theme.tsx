// Shared MIT SVG charting theme tokens, scales, treemap layout, and tooltip helpers.
import { useEffect, useState, type RefObject } from "react";
import { useHost } from "./host.js";

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

export const TONE_COLOR: Record<Tone, string> = {
  neutral: "var(--bb-muted, var(--muted-foreground))",
  info: "var(--bb-accent, var(--primary))",
  success: "var(--bb-positive, var(--success))",
  warning: "var(--bb-warning, var(--warning))",
  danger: "var(--bb-negative, var(--destructive))",
};

export const CHART_PALETTE = [
  "var(--bb-chart-1, var(--primary))",
  "var(--bb-chart-2, var(--muted-foreground))",
  "var(--bb-chart-3, var(--success))",
  "var(--bb-chart-4, var(--warning))",
  "var(--bb-chart-5, var(--destructive))",
  "var(--bb-chart-6, color-mix(in oklch, var(--primary) 50%, var(--background)))",
  "color-mix(in oklch, var(--bb-chart-1, var(--primary)) 65%, var(--bb-chart-5, var(--destructive)))",
  "color-mix(in oklch, var(--bb-chart-3, var(--success)) 65%, var(--bb-chart-1, var(--primary)))",
  "color-mix(in oklch, var(--bb-chart-4, var(--warning)) 70%, var(--bb-chart-2, var(--muted-foreground)))",
  "color-mix(in oklch, var(--bb-chart-6, var(--primary)) 70%, var(--bb-chart-3, var(--success)))",
] as const;

export function seriesColor(index: number, tone?: Tone): string {
  if (tone && tone in TONE_COLOR) return TONE_COLOR[tone];
  return CHART_PALETTE[((index % CHART_PALETTE.length) + CHART_PALETTE.length) % CHART_PALETTE.length]!;
}

const bbTokensCss = `.bb-spec-chart-bb {
  --bb-bg: var(--background);
  --bb-surface: var(--muted);
  --bb-text: var(--foreground);
  --bb-strong: var(--foreground);
  --bb-muted: var(--muted-foreground);
  --bb-rule: var(--border);
  --bb-link-line: var(--border);
  --bb-accent: var(--primary);
  --bb-positive: var(--success);
  --bb-negative: var(--destructive);
  --bb-warning: var(--warning);
  --bb-font-sans: var(--font-sans);
  --bb-chart-1: var(--primary);
  --bb-chart-2: var(--muted-foreground);
  --bb-chart-3: var(--success);
  --bb-chart-4: var(--warning);
  --bb-chart-5: var(--destructive);
  --bb-chart-6: color-mix(in oklch, var(--primary) 50%, var(--background));
  --bb-chart-grid: var(--border);
  --bb-chart-axis: var(--muted-foreground);
}`;

const styledRoots = new WeakSet<Node>();

/** Injects `.bb-spec-chart-bb` tokens once per document or shadow root. */
export function useChartStyles(ref: RefObject<Element | null>): void {
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof document === "undefined") return;
    const root = node.getRootNode();
    if (styledRoots.has(root)) return;
    styledRoots.add(root);
    const style = document.createElement("style");
    style.setAttribute("data-bb-spec-charts", "");
    style.textContent = bbTokensCss;
    (root instanceof ShadowRoot ? root : document.head).append(style);
  }, [ref]);
}

/** In chat, map `--bb-*` chart tokens to BB's theme variables; on pages, use site tokens. */
export function useChartClass(): string {
  return useHost().kind === "page" ? "bb-spec-chart" : "bb-spec-chart bb-spec-chart-bb";
}

/** Observes a container element's width, falling back cleanly when layout is unavailable (jsdom/SSR). */
export function useContainerWidth(ref: RefObject<HTMLElement | null>, fallback = 560): number {
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.clientWidth);
      if (next > 0) setWidth(next);
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

const cleanFloat = (value: number): number => Number(value.toPrecision(12));

/** Formats an axis tick compactly without floating-point noise. */
export function formatTick(value: number): string {
  if (!Number.isFinite(value)) return "";
  if (Object.is(value, -0) || value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${Number((value / 1e9).toFixed(1))}B`;
  if (abs >= 1e6) return `${Number((value / 1e6).toFixed(1))}M`;
  if (abs >= 1e4) return `${Number((value / 1e3).toFixed(1))}k`;
  if (abs >= 100) return String(Math.round(value));
  if (abs >= 1) return String(Number(value.toFixed(2)));
  return String(Number(value.toFixed(3)));
}

/** Computes round axis limits and evenly spaced tick marks. */
export function niceAxisTicks(rawMin: number, rawMax: number, targetCount = 5): { min: number; max: number; ticks: number[] } {
  let lo = Number.isFinite(rawMin) ? rawMin : 0;
  let hi = Number.isFinite(rawMax) ? rawMax : 1;
  if (lo > hi) [lo, hi] = [hi, lo];
  if (lo === hi) {
    if (lo === 0) hi = 1;
    else {
      const pad = Math.abs(lo) * 0.2 || 1;
      lo = lo > 0 ? 0 : lo - pad;
      hi = hi > 0 ? hi + pad : 0;
    }
  }
  const span = hi - lo;
  const rawStep = span / Math.max(1, targetCount - 1);
  const power = 10 ** Math.floor(Math.log10(rawStep));
  const frac = rawStep / power;
  const step = cleanFloat((frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10) * power);
  const min = cleanFloat(Math.floor(lo / step) * step);
  const max = cleanFloat(Math.ceil(hi / step) * step);
  const ticks: number[] = [];
  for (let i = 0; i <= 20; i++) {
    const val = cleanFloat(min + i * step);
    if (val > max + step * 1e-6) break;
    ticks.push(val);
  }
  if (ticks.length < 2) ticks.push(max);
  return { min, max: ticks[ticks.length - 1]!, ticks };
}

export type TreemapRect<T> = { item: T; x: number; y: number; w: number; h: number };

function worstRatio(row: readonly { area: number }[], side: number): number {
  if (row.length === 0 || side <= 0) return Infinity;
  let sum = 0;
  let minA = Infinity;
  let maxA = 0;
  for (const r of row) {
    sum += r.area;
    if (r.area < minA) minA = r.area;
    if (r.area > maxA) maxA = r.area;
  }
  if (sum <= 0 || minA <= 0) return Infinity;
  const s2 = side * side;
  return Math.max((s2 * maxA) / (sum * sum), (sum * sum) / (s2 * minA));
}

/** Squarified treemap layout (Bruls, Huizing, van Wijk). */
export function squarify<T extends { value: number }>(
  items: readonly T[],
  x: number,
  y: number,
  width: number,
  height: number,
): TreemapRect<T>[] {
  const positive = items.filter((item) => Number.isFinite(item.value) && item.value > 0).sort((a, b) => b.value - a.value);
  if (positive.length === 0 || width <= 0 || height <= 0) return [];
  const totalValue = positive.reduce((sum, item) => sum + item.value, 0);
  const totalArea = width * height;
  const nodes = positive.map((item) => ({ item, area: (item.value / totalValue) * totalArea }));

  const out: TreemapRect<T>[] = [];
  let rx = x;
  let ry = y;
  let rw = width;
  let rh = height;
  let idx = 0;

  while (idx < nodes.length) {
    const shortSide = Math.max(1e-6, Math.min(rw, rh));
    const row: typeof nodes = [nodes[idx]!];
    idx++;
    while (idx < nodes.length) {
      const next = nodes[idx]!;
      if (worstRatio([...row, next], shortSide) <= worstRatio(row, shortSide)) {
        row.push(next);
        idx++;
      } else {
        break;
      }
    }

    const rowArea = row.reduce((sum, entry) => sum + entry.area, 0);
    if (rw < rh) {
      const stripH = rw > 0 ? Math.min(rh, rowArea / rw) : 0;
      let cx = rx;
      for (let i = 0; i < row.length; i++) {
        const isLast = i === row.length - 1;
        const w = stripH > 0 ? (isLast ? Math.max(0, rx + rw - cx) : row[i]!.area / stripH) : 0;
        out.push({ item: row[i]!.item, x: cx, y: ry, w: Math.max(0, w), h: Math.max(0, stripH) });
        cx += w;
      }
      ry += stripH;
      rh = Math.max(0, rh - stripH);
    } else {
      const stripW = rh > 0 ? Math.min(rw, rowArea / rh) : 0;
      let cy = ry;
      for (let i = 0; i < row.length; i++) {
        const isLast = i === row.length - 1;
        const h = stripW > 0 ? (isLast ? Math.max(0, ry + rh - cy) : row[i]!.area / stripW) : 0;
        out.push({ item: row[i]!.item, x: rx, y: cy, w: Math.max(0, stripW), h: Math.max(0, h) });
        cy += h;
      }
      rx += stripW;
      rw = Math.max(0, rw - stripW);
    }
  }
  return out;
}

export type TooltipInfo = {
  x: number;
  y: number;
  containerWidth: number;
  title: string;
  lines: { label: string; value: string; color?: string }[];
};

export function SvgTooltip({ tip }: { tip: TooltipInfo | null }) {
  if (!tip) return null;
  const alignRight = tip.x > tip.containerWidth * 0.62;
  const left = Math.max(4, Math.min(tip.containerWidth - 12, tip.x));
  return (
    <div
      role="status"
      aria-live="off"
      style={{
        left,
        top: Math.max(4, tip.y - 8),
        transform: alignRight ? "translate(-100%, -100%)" : "translate(0%, -100%)",
      }}
      className="pointer-events-none absolute z-20 min-w-[7rem] max-w-[16rem] rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md"
    >
      {tip.title ? <div className="mb-0.5 truncate font-medium text-foreground">{tip.title}</div> : null}
      <div className="flex flex-col gap-0.5">
        {tip.lines.map((line, i) => (
          <div key={i} className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
              {line.color ? <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: line.color }} /> : null}
              <span className="truncate">{line.label}</span>
            </span>
            <span className="shrink-0 font-medium tabular-nums text-foreground">{line.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
