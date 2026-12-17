import { defineFunction, type EvaluationContext } from "@openuidev/lang-core";
import { z } from "zod";

interface MathDefinition {
  name: string;
  params: string[];
  description: string;
  run: (...args: number[]) => number | number[];
}
const definitions: MathDefinition[] = [
  { name: "Sin", params: ["x"], description: "Sine of x radians.", run: Math.sin },
  { name: "Cos", params: ["x"], description: "Cosine of x radians.", run: Math.cos },
  { name: "Tan", params: ["x"], description: "Tangent of x radians.", run: Math.tan },
  { name: "Asin", params: ["x"], description: "Inverse sine, in radians.", run: Math.asin },
  { name: "Acos", params: ["x"], description: "Inverse cosine, in radians.", run: Math.acos },
  { name: "Atan", params: ["x"], description: "Inverse tangent, in radians.", run: Math.atan },
  { name: "Atan2", params: ["y", "x"], description: "Angle of y/x, in radians, preserving its quadrant.", run: Math.atan2 },
  { name: "Sqrt", params: ["x"], description: "Square root of a nonnegative number.", run: Math.sqrt },
  { name: "Pow", params: ["base", "exponent"], description: "Base raised to exponent.", run: Math.pow },
  { name: "Exp", params: ["x"], description: "e raised to x.", run: Math.exp },
  { name: "Log", params: ["x"], description: "Natural logarithm of a positive number.", run: Math.log },
  { name: "Log10", params: ["x"], description: "Base-10 logarithm of a positive number.", run: Math.log10 },
  { name: "Clamp", params: ["value", "min", "max"], description: "Clamp a number to inclusive bounds.", run: (value, min, max) => Math.min(max, Math.max(min, value)) },
  { name: "Lerp", params: ["start", "end", "t"], description: "Linear interpolation; t=0 gives start and t=1 gives end.", run: (start, end, t) => start + (end - start) * t },
  { name: "Pi", params: [], description: "The circle constant pi.", run: () => Math.PI },
  { name: "Tau", params: [], description: "One full turn in radians, 2*pi.", run: () => 2 * Math.PI },
  { name: "Range", params: ["count"], description: "Integers 0 through count-1. Count must be an integer from 0 to 2000.", run: (count) => {
    if (!Number.isInteger(count) || count < 0 || count > 2000) throw new Error("Range count must be an integer from 0 to 2000.");
    return Array.from({ length: count }, (_, index) => index);
  } },
  { name: "Random", params: ["seed"], description: "A deterministic pseudorandom number from 0 to 1 for a numeric seed.", run: (seed) => {
    const value = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
    return value - Math.floor(value);
  } },
];

export const mathFunctions = definitions.map((definition) => defineFunction({
  name: definition.name,
  description: definition.description,
  params: z.object(Object.fromEntries(definition.params.map((name) => [name, z.number()]))),
  fn: (args: Record<string, number>) => {
    const value = definition.run(...definition.params.map((name) => args[name]));
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error(`${definition.name} has no finite result for these inputs.`);
    return value;
  },
}));

/** The same functions for a Scene's quoted expression. OpenUI still owns parsing and evaluation. */
export const mathRuntimeFunctions: NonNullable<EvaluationContext["functions"]> = Object.fromEntries(mathFunctions.map((definition, index) => [definition.name, {
  params: { type: "object", properties: Object.fromEntries(definitions[index].params.map((name) => [name, { type: "number" }])) },
  fn: definition.fn,
}]));

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

export function formatBytesValue(bytes: number): string {
  if (!Number.isFinite(bytes)) return "";
  const sign = bytes < 0 ? "-" : "";
  let value = Math.abs(bytes);
  if (value < 1024) return `${sign}${Math.round(value)} B`;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${sign}${value.toFixed(1).replace(/\.0$/u, "")} ${BYTE_UNITS[unit]}`;
}

export function formatDurationValue(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1).replace(/\.0$/u, "")} s`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 3600) {
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  if (totalSec < 86_400) {
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3600);
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

export function formatPercentValue(part: number, total: number, decimals?: number): string {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total === 0) return "0%";
  const places = decimals === undefined || !Number.isFinite(decimals) ? 1 : Math.min(4, Math.max(0, Math.trunc(decimals)));
  const raw = ((part / total) * 100).toFixed(places);
  const clean = places > 0 ? raw.replace(/\.0+$/u, "").replace(/(\.\d*[1-9])0+$/u, "$1") : raw;
  return `${clean}%`;
}

export function formatNumberValue(value: number, decimals?: number): string {
  if (!Number.isFinite(value)) return "";
  if (decimals === undefined || !Number.isFinite(decimals)) return new Intl.NumberFormat("en-US").format(value);
  const places = Math.min(6, Math.max(0, Math.trunc(decimals)));
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: places, maximumFractionDigits: places }).format(value);
}

export function formatRelativeTimeValue(timestamp: string | number, now?: number): string {
  const ts = typeof timestamp === "number"
    ? timestamp
    : (() => {
      const parsed = Date.parse(timestamp);
      if (Number.isFinite(parsed)) return parsed;
      const numeric = Number(timestamp);
      return timestamp.trim() !== "" && Number.isFinite(numeric) ? numeric : Number.NaN;
    })();
  if (!Number.isFinite(ts)) return "";
  const ref = now !== undefined && Number.isFinite(now) ? now : Date.now();
  const diffMs = ts - ref;
  const absSec = Math.round(Math.abs(diffMs) / 1000);
  if (absSec < 45) return "just now";
  const label = absSec < 3600
    ? `${Math.max(1, Math.round(absSec / 60))}m`
    : absSec < 86_400
      ? `${Math.max(1, Math.round(absSec / 3600))}h`
      : `${Math.max(1, Math.round(absSec / 86_400))}d`;
  return diffMs < 0 ? `${label} ago` : `in ${label}`;
}

export function joinValues(items: unknown[], separator?: string): string {
  if (!Array.isArray(items)) return "";
  const sep = typeof separator === "string" ? separator : ", ";
  return items.filter((item) => item !== null && item !== undefined).map((item) => String(item)).join(sep);
}

export const formatFunctions = [
  defineFunction({
    name: "FormatBytes",
    description: "Format byte count into human units such as B, KB, MB, or GB.",
    params: z.object({ bytes: z.number() }),
    returns: z.string(),
    fn: ({ bytes }) => formatBytesValue(bytes),
  }),
  defineFunction({
    name: "FormatDuration",
    description: "Format milliseconds into human durations such as ms, s, m s, or h m.",
    params: z.object({ ms: z.number() }),
    returns: z.string(),
    fn: ({ ms }) => formatDurationValue(ms),
  }),
  defineFunction({
    name: "Percent",
    description: "Format part/total as a percentage string, with optional decimal places (0-4, default 1).",
    params: z.object({ part: z.number(), total: z.number(), decimals: z.number().optional() }),
    returns: z.string(),
    fn: ({ part, total, decimals }) => formatPercentValue(part, total, decimals),
  }),
  defineFunction({
    name: "FormatNumber",
    description: "Format a number with thousands separators and optional fixed decimal places.",
    params: z.object({ value: z.number(), decimals: z.number().optional() }),
    returns: z.string(),
    fn: ({ value, decimals }) => formatNumberValue(value, decimals),
  }),
  defineFunction({
    name: "RelativeTime",
    description: "Format an ISO timestamp or epoch ms relative to now (or optional reference epoch ms).",
    params: z.object({ timestamp: z.union([z.string(), z.number()]), now: z.number().optional() }),
    returns: z.string(),
    fn: ({ timestamp, now }) => formatRelativeTimeValue(timestamp, now),
  }),
  defineFunction({
    name: "Join",
    description: "Join an array into a string with an optional separator (default \", \").",
    params: z.object({ items: z.array(z.any()), separator: z.string().optional() }),
    returns: z.string(),
    fn: ({ items, separator }) => joinValues(items, separator),
  }),
];

const formatRuntimeFunctions: NonNullable<EvaluationContext["functions"]> = {
  FormatBytes: { params: { type: "object", properties: { bytes: { type: "number" } }, required: ["bytes"] }, returns: { type: "string" }, fn: ({ bytes }: { bytes: number }) => formatBytesValue(bytes) },
  FormatDuration: { params: { type: "object", properties: { ms: { type: "number" } }, required: ["ms"] }, returns: { type: "string" }, fn: ({ ms }: { ms: number }) => formatDurationValue(ms) },
  Percent: { params: { type: "object", properties: { part: { type: "number" }, total: { type: "number" }, decimals: { type: "number" } }, required: ["part", "total"] }, returns: { type: "string" }, fn: ({ part, total, decimals }: { part: number; total: number; decimals?: number }) => formatPercentValue(part, total, decimals) },
  FormatNumber: { params: { type: "object", properties: { value: { type: "number" }, decimals: { type: "number" } }, required: ["value"] }, returns: { type: "string" }, fn: ({ value, decimals }: { value: number; decimals?: number }) => formatNumberValue(value, decimals) },
  RelativeTime: { params: { type: "object", properties: { timestamp: { type: ["string", "number"] }, now: { type: "number" } }, required: ["timestamp"] }, returns: { type: "string" }, fn: ({ timestamp, now }: { timestamp: string | number; now?: number }) => formatRelativeTimeValue(timestamp, now) },
  Join: { params: { type: "object", properties: { items: { type: "array" }, separator: { type: "string" } }, required: ["items"] }, returns: { type: "string" }, fn: ({ items, separator }: { items: unknown[]; separator?: string }) => joinValues(items, separator) },
};

export const specFunctions = [...mathFunctions, ...formatFunctions];
export const specRuntimeFunctions: NonNullable<EvaluationContext["functions"]> = {
  ...mathRuntimeFunctions,
  ...formatRuntimeFunctions,
};
