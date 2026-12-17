// Extra Dev & Ops components: ContextMeter, HttpExchange, AnnotatedCode, SchemaDiff, and Regex.
import { useEffect, useMemo, useState } from "react";
import { defineComponent } from "@openuidev/react-lang";
import { z } from "zod";
import { Check, ChevronLeft, ChevronRight, Code, Copy, ExternalLink, Eye, Lock, TriangleAlert } from "../icons.generated.js";
import { useCopy, useHost } from "../host.js";
import { focusRing, type Entry } from "../kit.js";

const tone = z.enum(["neutral", "info", "success", "warning", "danger"]);
type Tone = z.infer<typeof tone>;

const METER_TONE_BG: Record<Tone, string> = {
  neutral: "bg-muted-foreground",
  info: "bg-primary",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
};
const METER_SERIES_BG = ["bg-primary", "bg-success", "bg-warning", "bg-destructive", "bg-muted-foreground"] as const;
const meterSegmentBg = (index: number, toneName?: Tone): string =>
  toneName ? METER_TONE_BG[toneName] : METER_SERIES_BG[index % METER_SERIES_BG.length]!;

const fmtCount = (n: number): string => {
  if (!Number.isFinite(n)) return "0";
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`;
  if (n >= 1_000) return `${Number((n / 1_000).toFixed(1))}k`;
  return String(Math.round(n));
};

const ContextMeter = defineComponent({
  name: "ContextMeter",
  props: z.object({
    used: z.number(),
    limit: z.number(),
    segments: z.array(z.object({ label: z.string(), value: z.number(), tone: tone.optional() })).optional(),
    label: z.string().optional(),
  }),
  description: 'Token context or quota meter with optional labeled breakdown segments (System, History, Tools). Shows usage % and warns above 75% / 90%.',
  component: ({ props }) => {
    const limit = props.limit > 0 ? props.limit : 1;
    const used = Math.max(0, props.used);
    const pct = Math.min(100, Math.round((used / limit) * 100));
    const segments = (props.segments ?? []).filter((s) => s && typeof s.label === "string" && Number.isFinite(s.value) && s.value > 0);
    const totalSeg = segments.reduce((sum, s) => sum + s.value, 0);
    const denom = Math.max(limit, totalSeg);
    const badge = pct >= 90 ? { text: "Near limit", cls: "bg-destructive/10 text-destructive" }
      : pct >= 75 ? { text: "High", cls: "bg-warning/10 text-warning" }
      : { text: `${pct}% used`, cls: "bg-muted text-muted-foreground" };
    const title = props.label ?? "Context window";

    return <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border-hairline px-3 py-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium text-foreground">{title}</span>
        <span className="flex items-center gap-2 text-xs tabular-nums">
          <span className="text-muted-foreground">{fmtCount(used)} / {fmtCount(limit)}</span>
          <span className={`rounded px-1.5 py-0.5 font-medium ${badge.cls}`}>{badge.text}</span>
        </span>
      </div>
      <div
        role="meter"
        aria-label={title}
        aria-valuenow={used}
        aria-valuemin={0}
        aria-valuemax={limit}
        className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted"
      >
        {segments.length > 0 ? (
          segments.map((seg, i) => {
            const width = Math.max(1, (seg.value / denom) * 100);
            const segPct = Math.round((seg.value / limit) * 100);
            const bgClass = meterSegmentBg(i, seg.tone);
            return <span key={i} data-context-segment={seg.label} title={`${seg.label}: ${fmtCount(seg.value)} · ${segPct}%`} className={`h-full shrink-0 ${bgClass}`} style={{ width: `${width}%` }} />;
          })
        ) : (
          <span className={`h-full ${pct >= 90 ? "bg-destructive" : pct >= 75 ? "bg-warning" : "bg-primary"}`} style={{ width: `${pct}%` }} />
        )}
      </div>
      {segments.length > 0 ? (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {segments.map((seg, i) => {
            const segPct = Math.round((seg.value / limit) * 100);
            const bgClass = meterSegmentBg(i, seg.tone);
            return <span key={i} className="inline-flex items-center gap-1.5">
              <span aria-hidden data-context-dot={seg.label} className={`size-2 shrink-0 rounded-full ${bgClass}`} />
              <span className="text-foreground">{seg.label}</span>
              <span className="tabular-nums">{fmtCount(seg.value)} · {segPct}%</span>
            </span>;
          })}
        </div>
      ) : null}
    </div>;
  },
});

const SENSITIVE_HEADER = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-access-token|x-secret|x-csrf-token)$/iu;

export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER.test(name.trim());
}

export function maskHeaderValue(value: string): string {
  const match = /^([A-Za-z]+)\s+\S+/u.exec(value.trim());
  return match ? `${match[1]} ••••••` : "••••••";
}

function prettyBody(body: unknown): string {
  if (body === undefined || body === null) return "";
  if (typeof body !== "string") return JSON.stringify(body, null, 2);
  const trimmed = body.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try { return JSON.stringify(JSON.parse(trimmed), null, 2); } catch { /* keep raw string */ }
  }
  return body;
}

const shellQuote = (value: string) => `'${value.replace(/'/gu, `'\\''`)}'`;

export function formatCurl(
  method: string,
  url: string,
  headers?: Record<string, string | number>,
  body?: unknown,
  revealSecrets = false,
): string {
  const parts = [`curl -X ${method.toUpperCase()} ${shellQuote(url)}`];
  for (const [k, rawVal] of Object.entries(headers ?? {})) {
    const str = String(rawVal);
    const val = !revealSecrets && isSensitiveHeader(k) ? maskHeaderValue(str) : str;
    parts.push(`-H ${shellQuote(`${k}: ${val}`)}`);
  }
  if (body !== undefined && body !== null && body !== "") {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    parts.push(`-d ${shellQuote(raw)}`);
  }
  return parts.join(" \\\n  ");
}

const httpPayload = z.object({
  headers: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  body: z.any().optional(),
});

const HttpExchange = defineComponent({
  name: "HttpExchange",
  props: z.object({
    method: z.string(),
    url: z.string(),
    status: z.number().optional(),
    request: httpPayload.optional(),
    response: httpPayload.optional(),
    ms: z.number().optional(),
  }),
  description: "HTTP request/response inspector. Masks auth/cookie/key headers by default, formats JSON bodies, and includes Copy as curl.",
  component: ({ props }) => {
    const hasReq = Boolean(props.request && ((props.request.headers && Object.keys(props.request.headers).length) || props.request.body !== undefined));
    const hasRes = Boolean(props.response && ((props.response.headers && Object.keys(props.response.headers).length) || props.response.body !== undefined));
    const [tab, setTab] = useState<"request" | "response">(hasRes || !hasReq ? "response" : "request");
    const [reveal, setReveal] = useState(false);

    const hasSensitive = useMemo(() => {
      const keys = [...Object.keys(props.request?.headers ?? {}), ...Object.keys(props.response?.headers ?? {})];
      return keys.some(isSensitiveHeader);
    }, [props.request?.headers, props.response?.headers]);

    const curlText = useMemo(
      () => formatCurl(props.method, props.url, props.request?.headers, props.request?.body, reveal),
      [props.method, props.url, props.request?.headers, props.request?.body, reveal],
    );
    const [copied, copy] = useCopy(curlText);

    const statusBadge = props.status === undefined ? null
      : props.status >= 500 ? "bg-destructive/10 text-destructive"
      : props.status >= 400 ? "bg-warning/10 text-warning"
      : props.status >= 300 ? "bg-primary/10 text-primary"
      : "bg-success/10 text-success";

    const active = tab === "request" ? props.request : props.response;
    const headerEntries = Object.entries(active?.headers ?? {});
    const bodyText = prettyBody(active?.body);

    return <div className="flex min-w-0 flex-col overflow-hidden rounded-md border border-border-hairline">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-hairline bg-muted/40 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-xs font-semibold text-foreground">{props.method.toUpperCase()}</span>
          <span className="min-w-0 truncate font-mono text-xs text-foreground" title={props.url}>{props.url}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2 text-xs">
          {props.status !== undefined ? <span className={`rounded px-1.5 py-0.5 font-medium tabular-nums ${statusBadge}`}>{props.status}</span> : null}
          {props.ms !== undefined ? <span className="tabular-nums text-muted-foreground">{Math.round(props.ms)} ms</span> : null}
          {hasSensitive ? (
            <button type="button" onClick={() => setReveal((v) => !v)} className={`inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`}>
              {reveal ? <Eye className="size-3" aria-hidden /> : <Lock className="size-3" aria-hidden />}
              <span>{reveal ? "Hide secrets" : "Show secrets"}</span>
            </button>
          ) : null}
          <button type="button" onClick={copy} className={`inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`}>
            {copied ? <Check className="size-3 text-success" aria-hidden /> : <Copy className="size-3" aria-hidden />}
            <span>{copied ?? "Copy curl"}</span>
          </button>
        </div>
      </div>
      {(hasReq || hasRes) ? (
        <div className="flex flex-col gap-2 p-3">
          <div role="tablist" className="flex gap-4 border-b border-border-hairline text-xs">
            {(["request", "response"] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={tab === kind}
                onClick={() => setTab(kind)}
                className={`-mb-px cursor-pointer border-b-2 pb-1.5 font-medium ${focusRing} ${tab === kind ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}
              >
                {kind === "request" ? "Request" : "Response"}
              </button>
            ))}
          </div>
          {headerEntries.length > 0 ? (
            <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono text-xs">
              {headerEntries.map(([name, rawVal]) => {
                const secret = isSensitiveHeader(name);
                const val = secret && !reveal ? maskHeaderValue(String(rawVal)) : String(rawVal);
                return <div key={name} className="contents">
                  <dt className="text-muted-foreground">{name}</dt>
                  <dd className="m-0 break-all text-foreground">{val}</dd>
                </div>;
              })}
            </dl>
          ) : null}
          {bodyText ? (
            <pre className="m-0 max-h-60 overflow-auto rounded bg-muted/60 p-2 font-mono text-xs text-foreground"><code>{bodyText}</code></pre>
          ) : !headerEntries.length ? (
            <p className="m-0 text-xs text-muted-foreground">No {tab} payload recorded.</p>
          ) : null}
        </div>
      ) : null}
    </div>;
  },
});

const AnnotatedCode = defineComponent({
  name: "AnnotatedCode",
  props: z.object({
    code: z.string(),
    notes: z.array(z.object({
      line: z.number(),
      endLine: z.number().optional(),
      title: z.string().optional(),
      text: z.string(),
      tone: tone.optional(),
    })),
    language: z.string().optional(),
    file: z.string().optional(),
  }),
  description: "Code with line-pinned callout notes and Next/Prev tour controls. line/endLine are 1-based inclusive line numbers.",
  component: ({ props }) => {
    const host = useHost();
    const lines = useMemo(() => props.code.replace(/\r\n?/gu, "\n").split("\n"), [props.code]);
    const notes = useMemo(
      () => [...props.notes].filter((n) => n && Number.isFinite(n.line) && n.line >= 1 && typeof n.text === "string").sort((a, b) => a.line - b.line),
      [props.notes],
    );
    const [active, setActive] = useState(0);
    const [showAll, setShowAll] = useState(false);
    const idx = Math.min(active, Math.max(0, notes.length - 1));
    const current = notes[idx];

    const notesEndingAt = new Map<number, typeof notes>();
    for (const [i, note] of notes.entries()) {
      if (!showAll && i !== idx) continue;
      const end = Math.min(lines.length, Math.max(note.line, note.endLine ?? note.line));
      notesEndingAt.set(end, [...(notesEndingAt.get(end) ?? []), note]);
    }

    const isHighlighted = (lineNo: number) => {
      if (showAll) return notes.some((n) => lineNo >= n.line && lineNo <= (n.endLine ?? n.line));
      return current ? lineNo >= current.line && lineNo <= (current.endLine ?? current.line) : false;
    };

    const noteTone = (t?: Tone) =>
      t === "danger" ? "border-destructive bg-destructive/5"
        : t === "warning" ? "border-warning bg-warning/5"
        : t === "success" ? "border-success bg-success/5"
        : "border-primary bg-primary/5";

    return <div className="flex min-w-0 flex-col overflow-hidden rounded-md border border-border-hairline">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-hairline bg-muted/40 px-3 py-1.5 text-xs">
        <span className="flex items-center gap-2 font-mono text-muted-foreground">
          <Code className="size-3.5" aria-hidden />
          <span>{props.file || (props.language ? `.${props.language}` : "Snippet")}</span>
          {props.file && host.openFile ? (
            <button type="button" onClick={() => void host.openFile?.(props.file!, current?.line)} className={`inline-flex cursor-pointer items-center gap-1 font-sans text-primary hover:underline ${focusRing}`}>
              Open <ExternalLink className="size-3" aria-hidden />
            </button>
          ) : null}
        </span>
        {notes.length > 0 ? (
          <div className="flex items-center gap-1.5">
            {!showAll && notes.length > 1 ? (
              <>
                <span className="tabular-nums text-muted-foreground">{idx + 1} / {notes.length}</span>
                <button type="button" aria-label="Previous note" disabled={idx === 0} onClick={() => setActive(idx - 1)} className={`inline-flex size-6 cursor-pointer items-center justify-center rounded hover:bg-state-hover disabled:opacity-40 ${focusRing}`}>
                  <ChevronLeft className="size-3.5" aria-hidden />
                </button>
                <button type="button" aria-label="Next note" disabled={idx >= notes.length - 1} onClick={() => setActive(idx + 1)} className={`inline-flex size-6 cursor-pointer items-center justify-center rounded hover:bg-state-hover disabled:opacity-40 ${focusRing}`}>
                  <ChevronRight className="size-3.5" aria-hidden />
                </button>
              </>
            ) : null}
            <button type="button" onClick={() => setShowAll((v) => !v)} className={`cursor-pointer rounded px-1.5 py-0.5 text-muted-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`}>
              {showAll ? "Step one" : "Show all"}
            </button>
          </div>
        ) : null}
      </div>
      <div className="overflow-x-auto py-1.5 font-mono text-xs leading-relaxed">
        {lines.map((lineText, i) => {
          const lineNo = i + 1;
          const hl = isHighlighted(lineNo);
          const attached = notesEndingAt.get(lineNo) ?? [];
          const hitIndex = notes.findIndex((n) => lineNo >= n.line && lineNo <= (n.endLine ?? n.line));
          return <div key={lineNo}>
            <div
              onClick={hitIndex >= 0 ? () => { setShowAll(false); setActive(hitIndex); } : undefined}
              className={`flex min-w-0 gap-3 px-3 ${hitIndex >= 0 ? "cursor-pointer" : ""} ${hl ? "border-l-2 border-primary bg-primary/10 pl-[10px]" : ""}`}
            >
              <span aria-hidden className="w-7 shrink-0 select-none text-right tabular-nums text-muted-foreground">{lineNo}</span>
              <span className="whitespace-pre text-foreground">{lineText || " "}</span>
            </div>
            {attached.map((note, ni) => (
              <div key={ni} className={`mx-3 my-1.5 rounded-r border-l-2 px-3 py-2 font-sans text-xs ${noteTone(note.tone)}`}>
                {note.title ? <div className="font-semibold text-foreground">{note.title}</div> : null}
                <div className="text-foreground">{note.text}</div>
              </div>
            ))}
          </div>;
        })}
      </div>
    </div>;
  },
});

const SchemaDiff = defineComponent({
  name: "SchemaDiff",
  props: z.object({
    changes: z.array(z.object({
      table: z.string(),
      op: z.enum(["create", "alter", "drop"]),
      columns: z.array(z.object({
        op: z.enum(["add", "drop", "alter", "rename"]),
        name: z.string(),
        to: z.string().optional(),
        type: z.string().optional(),
        fromType: z.string().optional(),
        nullable: z.boolean().optional(),
        breaking: z.boolean().optional(),
      })).optional(),
      indexes: z.array(z.object({
        op: z.enum(["add", "drop"]),
        name: z.string(),
        columns: z.array(z.string()).optional(),
      })).optional(),
    })),
    title: z.string().optional(),
  }),
  description: "SQL/DB migration diff per table (create/alter/drop) with column type changes and Breaking badges on destructive changes.",
  component: ({ props }) => {
    const tableOpStyle = { create: "bg-success/10 text-success", alter: "bg-primary/10 text-primary", drop: "bg-destructive/10 text-destructive" } as const;
    const colOpGlyph = { add: { ch: "+", cls: "text-success" }, drop: { ch: "−", cls: "text-destructive" }, alter: { ch: "~", cls: "text-warning" }, rename: { ch: "→", cls: "text-primary" } } as const;
    const breakingCount = props.changes.reduce((sum, tbl) =>
      sum + (tbl.op === "drop" ? 1 : (tbl.columns ?? []).filter((c) => c.op === "drop" || c.breaking).length), 0);

    return <div className="flex min-w-0 flex-col gap-2">
      {props.title || breakingCount > 0 ? (
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          {props.title ? <h3 className="m-0 font-semibold text-foreground">{props.title}</h3> : <span />}
          {breakingCount > 0 ? (
            <span className="inline-flex items-center gap-1 rounded bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive">
              <TriangleAlert className="size-3" aria-hidden />
              {breakingCount} breaking {breakingCount === 1 ? "change" : "changes"}
            </span>
          ) : null}
        </div>
      ) : null}
      {props.changes.map((tbl, ti) => {
        const tableBreaking = tbl.op === "drop";
        return <div key={ti} className="overflow-hidden rounded-md border border-border-hairline">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-hairline bg-muted/40 px-3 py-1.5 text-xs">
            <span className="flex items-center gap-2 font-mono">
              <span className={`rounded px-1.5 py-0.5 font-semibold uppercase ${tableOpStyle[tbl.op]}`}>{tbl.op}</span>
              <span className="font-semibold text-foreground">{tbl.table}</span>
            </span>
            {tableBreaking ? <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-xs font-medium text-destructive">Breaking</span> : null}
          </div>
          <ul className="m-0 flex list-none flex-col divide-y divide-border-hairline p-0 text-xs">
            {(tbl.columns ?? []).map((col, ci) => {
              const glyph = colOpGlyph[col.op];
              const isBreak = col.op === "drop" || col.breaking;
              return <li key={ci} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 font-mono">
                <span className="flex min-w-0 items-center gap-2">
                  <span aria-hidden className={`w-3 text-center font-bold ${glyph.cls}`}>{glyph.ch}</span>
                  <span className="text-foreground">{col.to ? `${col.name} → ${col.to}` : col.name}</span>
                  {col.fromType && col.type ? <span className="text-muted-foreground">{col.fromType} → {col.type}</span> : col.type ? <span className="text-muted-foreground">{col.type}</span> : null}
                  {col.nullable !== undefined ? <span className="text-muted-foreground">{col.nullable ? "NULL" : "NOT NULL"}</span> : null}
                </span>
                {isBreak ? <span className="rounded bg-destructive/10 px-1.5 py-0.5 font-sans font-medium text-destructive">Breaking</span> : null}
              </li>;
            })}
            {(tbl.indexes ?? []).map((idx, ii) => (
              <li key={`idx-${ii}`} className="flex items-center gap-2 px-3 py-1.5 font-mono text-muted-foreground">
                <span aria-hidden className={idx.op === "add" ? "w-3 text-center font-bold text-success" : "w-3 text-center font-bold text-destructive"}>
                  {idx.op === "add" ? "+" : "−"}
                </span>
                <span>INDEX {idx.name}{idx.columns?.length ? ` (${idx.columns.join(", ")})` : ""}</span>
              </li>
            ))}
          </ul>
        </div>;
      })}
    </div>;
  },
});

const MAX_REGEX_PATTERN = 500;
const MAX_REGEX_SAMPLES = 25;
const MAX_REGEX_SAMPLE_CHARS = 2_000;
const MAX_REGEX_MATCHES = 100;

/** Heuristic static check for catastrophic nested quantifiers when Worker timeout is unavailable. */
export function hasNestedQuantifier(pattern: string): boolean {
  let inClass = false;
  let escaped = false;
  const quantStack: boolean[] = [false];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (ch === "[") { inClass = true; continue; }
    if (ch === "]" && inClass) { inClass = false; continue; }
    if (inClass) continue;
    if (ch === "(") {
      quantStack.push(false);
    } else if (ch === ")") {
      const groupHadQuant = quantStack.pop() ?? false;
      const next = pattern[i + 1];
      const outerQuant = next === "+" || next === "*" || next === "{";
      if (groupHadQuant && outerQuant) return true;
      if (outerQuant && quantStack.length > 0) quantStack[quantStack.length - 1] = true;
    } else if (ch === "+" || ch === "*") {
      quantStack[quantStack.length - 1] = true;
    } else if (ch === "{" && /^\{\d*,?\d*\}/u.test(pattern.slice(i))) {
      quantStack[quantStack.length - 1] = true;
    }
  }
  return false;
}

export type RegexMatchSpan = { start: number; end: number; text: string; groups: string[] };
export type RegexSampleResult = { sample: string; matches: RegexMatchSpan[] };

export function evaluateRegexSync(pattern: string, flags: string, samples: readonly string[]): { ok: true; results: RegexSampleResult[] } | { ok: false; error: string } {
  if (!pattern) return { ok: true, results: samples.map((sample) => ({ sample, matches: [] })) };
  if (pattern.length > MAX_REGEX_PATTERN) return { ok: false, error: `Pattern exceeds ${MAX_REGEX_PATTERN} character limit.` };
  if (hasNestedQuantifier(pattern)) return { ok: false, error: "Pattern blocked: nested quantifier risks catastrophic backtracking." };
  let re: RegExp;
  try {
    const cleanFlags = [...new Set(`${flags.replace(/[^gimsuy]/gu, "")}g`)].join("");
    re = new RegExp(pattern, cleanFlags);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid regular expression." };
  }
  const results = samples.slice(0, MAX_REGEX_SAMPLES).map((rawSample) => {
    const sample = rawSample.slice(0, MAX_REGEX_SAMPLE_CHARS);
    const matches: RegexMatchSpan[] = [];
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(sample)) !== null && matches.length < MAX_REGEX_MATCHES) {
      matches.push({ start: m.index, end: m.index + m[0].length, text: m[0], groups: m.slice(1).map((g) => g ?? "") });
      if (m[0].length === 0) re.lastIndex = m.index + 1;
    }
    return { sample, matches };
  });
  return { ok: true, results };
}

const REGEX_WORKER_SRC = `
self.onmessage = (e) => {
  const { id, pattern, flags, samples } = e.data;
  try {
    const re = new RegExp(pattern, flags);
    const results = samples.map((sample) => {
      const matches = [];
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(sample)) !== null && matches.length < ${MAX_REGEX_MATCHES}) {
        matches.push({ start: m.index, end: m.index + m[0].length, text: m[0], groups: m.slice(1).map((g) => g ?? "") });
        if (m[0].length === 0) re.lastIndex = m.index + 1;
      }
      return { sample, matches };
    });
    self.postMessage({ id, ok: true, results });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err && err.message ? err.message : "Invalid regular expression." });
  }
};`;

const Regex = defineComponent({
  name: "Regex",
  props: z.object({
    pattern: z.string(),
    flags: z.string().optional(),
    samples: z.array(z.string()).optional(),
    title: z.string().optional(),
  }),
  description: "Interactive regular expression tester with match highlighting, capture groups, and ReDoS timeout protection.",
  component: ({ props }) => {
    const [pattern, setPattern] = useState(props.pattern);
    const [flags, setFlags] = useState(props.flags ?? "g");
    const samples = useMemo(() => (props.samples ?? []).slice(0, MAX_REGEX_SAMPLES).map((s) => s.slice(0, MAX_REGEX_SAMPLE_CHARS)), [props.samples]);
    const [error, setError] = useState<string | null>(null);
    const [results, setResults] = useState<RegexSampleResult[]>(() => {
      const initial = evaluateRegexSync(props.pattern, props.flags ?? "g", samples);
      return initial.ok ? initial.results : samples.map((sample) => ({ sample, matches: [] }));
    });

    useEffect(() => { setPattern(props.pattern); }, [props.pattern]);
    useEffect(() => { if (props.flags !== undefined) setFlags(props.flags); }, [props.flags]);

    useEffect(() => {
      if (!pattern) {
        setError(null);
        setResults(samples.map((sample) => ({ sample, matches: [] })));
        return;
      }
      if (pattern.length > MAX_REGEX_PATTERN) {
        setError(`Pattern exceeds ${MAX_REGEX_PATTERN} character limit.`);
        return;
      }
      const cleanFlags = [...new Set(`${flags.replace(/[^gimsuy]/gu, "")}g`)].join("");
      try { new RegExp(pattern, cleanFlags); } catch (err) {
        setError(err instanceof Error ? err.message : "Invalid regular expression.");
        return;
      }

      if (typeof Worker !== "function" || typeof URL.createObjectURL !== "function") {
        const res = evaluateRegexSync(pattern, flags, samples);
        if (res.ok) { setError(null); setResults(res.results); } else setError(res.error);
        return;
      }

      let active = true;
      const blob = new Blob([REGEX_WORKER_SRC], { type: "text/javascript" });
      const blobUrl = URL.createObjectURL(blob);
      const worker = new Worker(blobUrl);
      const timer = setTimeout(() => {
        if (!active) return;
        active = false;
        worker.terminate();
        URL.revokeObjectURL(blobUrl);
        setError("Timed out (>250ms): possible backtracking pattern.");
      }, 250);

      worker.onmessage = (event: MessageEvent<{ ok: boolean; results?: RegexSampleResult[]; error?: string }>) => {
        if (!active) return;
        clearTimeout(timer);
        worker.terminate();
        URL.revokeObjectURL(blobUrl);
        if (event.data.ok && event.data.results) { setError(null); setResults(event.data.results); }
        else setError(event.data.error ?? "Regex evaluation failed.");
      };
      worker.onerror = () => {
        if (!active) return;
        clearTimeout(timer);
        worker.terminate();
        URL.revokeObjectURL(blobUrl);
        const res = evaluateRegexSync(pattern, flags, samples);
        if (res.ok) { setError(null); setResults(res.results); } else setError(res.error);
      };
      worker.postMessage({ id: 1, pattern, flags: cleanFlags, samples });

      return () => {
        active = false;
        clearTimeout(timer);
        worker.terminate();
        URL.revokeObjectURL(blobUrl);
      };
    }, [pattern, flags, samples]);

    const totalMatches = results.reduce((sum, r) => sum + r.matches.length, 0);

    return <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border-hairline p-3">
      {props.title ? <h3 className="m-0 font-semibold text-foreground">{props.title}</h3> : null}
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-1 rounded-md border border-input bg-background px-2.5 py-1 font-mono text-xs">
          <span className="text-muted-foreground">/</span>
          <input aria-label="Regex pattern" value={pattern} onChange={(e) => setPattern(e.target.value)} className="min-w-0 flex-1 bg-transparent text-foreground outline-none" />
          <span className="text-muted-foreground">/</span>
          <input aria-label="Regex flags" value={flags} onChange={(e) => setFlags(e.target.value)} className="w-12 bg-transparent text-primary outline-none" />
        </label>
        <span className="text-xs tabular-nums text-muted-foreground">{totalMatches} {totalMatches === 1 ? "match" : "matches"}</span>
      </div>
      {error ? <p role="alert" className="m-0 text-xs text-destructive">{error}</p> : null}
      {samples.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 font-mono text-xs">
          {results.map((res, ri) => {
            const pieces: { text: string; hit?: RegexMatchSpan }[] = [];
            let cursor = 0;
            for (const m of res.matches) {
              if (m.start > cursor) pieces.push({ text: res.sample.slice(cursor, m.start) });
              if (m.end > m.start) pieces.push({ text: res.sample.slice(m.start, m.end), hit: m });
              cursor = Math.max(cursor, m.end);
            }
            if (cursor < res.sample.length) pieces.push({ text: res.sample.slice(cursor) });
            const groups = res.matches.flatMap((m) => m.groups).filter(Boolean);
            return <li key={ri} className="rounded bg-muted/40 px-2.5 py-1.5">
              <div className="break-all text-foreground">
                {pieces.map((p, pi) => p.hit
                  ? <mark key={pi} className="rounded bg-primary/20 px-0.5 text-foreground">{p.text}</mark>
                  : <span key={pi}>{p.text}</span>)}
              </div>
              {groups.length > 0 ? <div className="mt-1 text-[11px] text-muted-foreground">Groups: {groups.map((g, gi) => `$${gi + 1}=${JSON.stringify(g)}`).join(" ")}</div> : null}
            </li>;
          })}
        </ul>
      ) : null}
    </div>;
  },
});

export const devExtraEntries: Entry[] = [
  { component: ContextMeter, summary: "segmented token/quota bar", examples: [
    { name: "Token budget", code: `root = ContextMeter(148200, 200000, [{label: "System", value: 14000, tone: "info"}, {label: "History", value: 98200, tone: "success"}, {label: "Files", value: 36000, tone: "warning"}], "Claude context")` },
  ] },
  { component: HttpExchange, summary: "HTTP request/response inspector with masked secrets", examples: [
    { name: "POST JSON", code: `root = HttpExchange("POST", "https://api.example.com/v1/orders", 201, {headers: {"Authorization": "Bearer secret-token", "Content-Type": "application/json"}, body: {plan: "pro"}}, {headers: {"X-Request-Id": "req_91a"}, body: {id: "ord_42", status: "active"}}, 142)` },
  ] },
  { component: AnnotatedCode, summary: "line-pinned code tour", examples: [
    { name: "Middleware check", code: `root = AnnotatedCode("export function auth(req) {\\n  const tok = req.headers.get(\\"authorization\\");\\n  if (!tok) return new Response(null, { status: 401 });\\n  return next(req);\\n}", [{line: 2, title: "Token extraction", text: "Reads bearer header cleanly."}, {line: 3, title: "Fail closed", text: "Returns 401 when header is absent.", tone: "success"}], "ts", "src/auth.ts")` },
  ] },
  { component: SchemaDiff, summary: "DB migration table diff", examples: [
    { name: "Users migration", code: `root = SchemaDiff([{table: "users", op: "alter", columns: [{op: "add", name: "role", type: "text", nullable: false}, {op: "alter", name: "plan", fromType: "text", type: "varchar(32)"}, {op: "drop", name: "legacy_id", type: "int"}]}], "0042_user_roles.sql")` },
  ] },
  { component: Regex, summary: "live regex tester with ReDoS guard", examples: [
    { name: "Semantic tag", code: `root = Regex("([a-z-]+)/v(\\\\d+\\\\.\\\\d+\\\\.\\\\d+)", "g", ["pages/v0.8.3", "invalid-tag", "catalog/v1.2.0"], "Release tags")` },
  ] },
];
