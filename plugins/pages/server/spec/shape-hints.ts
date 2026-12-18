import type { ElementNode } from "@openuidev/lang-core";
import { findSyntheticComboOptions, isNextStepsSelection, type SelectionOption } from "../../app/spec/selection-guards.js";
import { specElements } from "./evaluate.js";
import type { SpecIssue } from "./check.js";

export const PARAGRAPH_CHARS = 240;

const BEFORE = new Set(["before", "old", "was", "baseline", "previous", "prev"]);
const AFTER = new Set(["after", "new", "now"]);
const CHECK = new Set(["check", "criterion", "criteria", "requirement", "requirements", "acceptance", "claim"]);
const RESULT = new Set(["result", "outcome", "verdict", "pass", "passed"]);
const STATUS = new Set(["status", "state"]);
const PASS_FAIL = /^(pass(ed)?|fail(ed)?|ok|blocked|untested|unknown|skipped|yes|no|done|missing)$/iu;
const MATRIX_CELL = /^(yes|no|true|false|✓|✗|–|-|—|partial|beta|addon|add-on|limited)$/iu;
const SEVERITY = new Set(["severity", "sev"]);
const LOOSE_SEVERITY = new Set(["priority", "impact"]);
const WHERE = new Set(["where", "file", "location", "path", "line", "place"]);
const WHAT = new Set(["what", "issue", "finding", "problem", "bug", "defect", "rule"]);
const WHEN = new Set(["when", "time", "timestamp"]);
const DATE = new Set(["date", "day", "month"]);
const EVENT = new Set(["event", "title", "what", "happened", "milestone", "phase", "summary"]);
const START = new Set(["start", "from", "begin"]);
const END = new Set(["end", "to", "finish", "until"]);
const COLOR_COL = new Set(["color", "colour", "hex", "background", "bg", "accent", "foreground", "fg", "swatch", "tint"]);

const IMAGE = /\.(png|jpe?g|gif|webp|svg|avif)(?:\?.*)?$/iu;
const COLOR = /^(#[0-9a-f]{3,8}|rgba?\(|hsla?\(|oklch\(|var\(--)/iu;
const NUMBER_OR_UNIT = /^-?\d+(?:\.\d+)?\s*(%|ms|s|m|h|kb|mb|gb|b|px|x)?$/iu;
const BEFORE_AFTER_TEXT = /\b(before|after|baseline)\b/iu;

function tokenize(header: string): string[] {
  return header
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

function cellText(cell: unknown): string {
  if (typeof cell === "string") return cell.trim();
  if (typeof cell === "number" && Number.isFinite(cell)) return String(cell);
  if (cell && typeof cell === "object" && "type" in cell && (cell as { type?: unknown }).type === "element") {
    const props = (cell as ElementNode).props;
    for (const key of ["text", "label", "title", "name", "value"]) {
      const value = props[key];
      if (typeof value === "string") return value.trim();
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
    }
  }
  return "";
}

function majority(values: string[], test: (value: string) => boolean): boolean {
  const nonEmpty = values.filter(Boolean);
  if (nonEmpty.length === 0) return false;
  return nonEmpty.filter(test).length >= Math.ceil(nonEmpty.length / 2);
}

function tableHints(props: Record<string, unknown>): string[] {
  const rawCols = Array.isArray(props.columns) ? props.columns : [];
  const rawRows = Array.isArray(props.rows) ? props.rows : [];
  const cols = rawCols.map((c, index) => ({
    index,
    label: typeof c === "string" ? c : cellText(c),
    words: tokenize(typeof c === "string" ? c : cellText(c)),
  }));
  const rows = rawRows.filter((r): r is unknown[] => Array.isArray(r));
  if (cols.length === 0 || rows.length === 0) return [];

  const out: string[] = [];
  const sample = rows.slice(0, 50);
  const colValues = (index: number) => sample.slice(0, 20).map(row => cellText(row[index]));
  const findCol = (set: Set<string>, exclude?: number) => cols.find(c => c.index !== exclude && c.words.some(w => set.has(w)));
  const names = cols.map(c => c.label).join(", ");

  if (cols.length >= 2 && rows.length >= 2) {
    const before = findCol(BEFORE);
    const after = before ? findCol(AFTER, before.index) : undefined;
    if (before && after) {
      const beforeVals = colValues(before.index);
      const afterVals = colValues(after.index);
      if (majority(beforeVals, v => IMAGE.test(v)) && majority(afterVals, v => IMAGE.test(v))) {
        out.push(`Table holds before/after images (${names}). Use BeforeAfter([{label, src, alt, tone?, caption?}]) for interactive comparison.`);
      } else if (majority(beforeVals, v => NUMBER_OR_UNIT.test(v)) && majority(afterVals, v => NUMBER_OR_UNIT.test(v))) {
        out.push(`Table holds before/after measurements (${names}). Use Benchmark([{name, before, after, unit}]) to show % deltas and highlight improvements.`);
      } else {
        out.push(`Table looks like a comparison (${names}). Use Compare(options, [{criterion, values, better?}]) instead of a raw Table.`);
      }
    }

    const strictSev = findCol(SEVERITY);
    const sev = strictSev ?? findCol(LOOSE_SEVERITY);
    const where = findCol(WHERE, sev?.index);
    const what = findCol(WHAT, sev?.index);
    if (sev && (strictSev ? (where || what) : where)) {
      out.push(`Table looks like review findings (${names}). Use Findings([{severity, title, file, line?, detail?}]) to group by severity with clickable locations.`);
    }

    const check = findCol(CHECK);
    const result = check
      ? (findCol(RESULT, check.index) ?? (() => {
          const st = findCol(STATUS, check.index);
          return st && majority(colValues(st.index), v => PASS_FAIL.test(v)) ? st : undefined;
        })())
      : undefined;
    if (check && result) {
      out.push(`Table looks like verification checks (${names}). Use Acceptance([{criterion, status, evidence?, note?}]) so pass, fail, and unknown stay distinct.`);
    }

    const start = findCol(START);
    const end = start ? findCol(END, start.index) : undefined;
    if (start && end) {
      out.push(`Table holds start/end ranges (${names}). Use Roadmap([{title, start, end?, lane?, status?}]) for a lane Gantt.`);
    } else if (rows.length >= 3 && cols.length <= 4) {
      const when = findCol(WHEN) ?? findCol(DATE);
      const event = when ? findCol(EVENT, when.index) : undefined;
      if (when && event) {
        out.push(`Table looks like a chronological sequence (${names}). Use Timeline([{time?, title, detail?, tone?}]) for ordered events.`);
      }
    }

    const colorCols = cols.filter(c => c.words.some(w => COLOR_COL.has(w)) || majority(colValues(c.index), v => COLOR.test(v)));
    if (colorCols.length >= 2 || (colorCols.length === 1 && majority(colValues(colorCols[0]!.index), v => COLOR.test(v)))) {
      out.push(`Table holds colors (${names}). Use Swatches(name, [{value, name?}]) to render live color swatches.`);
    }

    if (cols.length >= 3 && rows.length >= 3 && cols.slice(1).every(c => majority(colValues(c.index), v => MATRIX_CELL.test(v)))) {
      out.push(`Table looks like a capability/plan matrix (${names}). Use FeatureMatrix(columns, [{feature, group?, values}]) for clean icons and grouped rows.`);
    }
  }

  for (const col of cols) {
    for (const row of sample) {
      const raw = row[col.index];
      if (typeof raw !== "string") continue;
      if (raw.length > PARAGRAPH_CHARS && (raw.match(/\s+/gu)?.length ?? 0) >= 10) {
        out.push(`Column ${JSON.stringify(col.label)} holds a paragraph (${raw.length} chars). Table cells truncate to one line; use List, Findings, Details, or Accordion when each row needs a paragraph.`);
        break;
      }
    }
  }

  return out;
}

function galleryHints(props: Record<string, unknown>): string[] {
  const items = Array.isArray(props.items) ? props.items : [];
  if (items.length < 2) return [];
  const texts = items.map(item => {
    if (typeof item === "string") return item.startsWith("data:") ? "" : item.split("/").pop() ?? item;
    if (item && typeof item === "object" && "type" in item && (item as { type?: unknown }).type === "element") {
      const p = (item as ElementNode).props;
      const src = typeof p.src === "string" && !p.src.startsWith("data:") ? p.src.split("/").pop() ?? "" : "";
      return [p.caption, p.alt, src].filter(v => typeof v === "string").join(" ");
    }
    return "";
  });
  const hits = texts.filter(text => BEFORE_AFTER_TEXT.test(text.replace(/[-_.]/gu, " "))).length;
  if (hits >= Math.ceil(items.length / 2)) {
    return ["Gallery items look like before/after shots. Use BeforeAfter([{label, src, alt, tone?, caption?}]) for side-by-side comparison."];
  }
  return [];
}

function selectionOptions(raw: unknown): SelectionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: SelectionOption[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push({ value: item.trim(), label: item.trim() });
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim()
        : typeof rec.title === "string" && rec.title.trim() ? rec.title.trim()
        : typeof rec.value === "string" && rec.value.trim() ? rec.value.trim()
        : "";
      if (!label) continue;
      const value = typeof rec.value === "string" && rec.value.trim() ? rec.value.trim() : label;
      const detail = typeof rec.detail === "string" ? rec.detail : typeof rec.description === "string" ? rec.description : undefined;
      out.push({ value, label, ...(detail ? { detail } : {}) });
    }
  }
  return out;
}

function selectionGuardErrors(node: ElementNode): SpecIssue[] {
  const { typeName, props } = node;
  if (typeName !== "OptionCards" && typeName !== "Choice" && typeName !== "Radio") return [];
  if (props.multiple === true) return [];
  const options = selectionOptions(props.options);
  if (options.length < 2) return [];
  const name = typeof props.name === "string" ? props.name : undefined;
  const label = typeof props.label === "string" ? props.label : undefined;
  const issues: SpecIssue[] = [];

  const combos = findSyntheticComboOptions(options);
  if (combos.length > 0) {
    const quoted = combos.slice(0, 3).map((c) => JSON.stringify(c)).join(", ");
    issues.push({
      severity: "error",
      kind: "hint",
      component: typeName,
      message: `Synthetic combo option(s) ${quoted} in single-select ${typeName}. Remove combo options and set multiple: true (or use CheckBoxGroup / Checklist) so the reader can select any combination.`,
    });
  }

  if (isNextStepsSelection(name, label, options)) {
    issues.push({
      severity: "error",
      kind: "hint",
      component: typeName,
      message: `Next-steps list in single-select ${typeName}${name ? ` (${JSON.stringify(name)})` : ""}. Use FollowUps (multi-select checklist by default), CheckBoxGroup, or pass multiple: true unless choices are strictly mutually exclusive.`,
    });
  }

  return issues;
}

/** Design, readability, and selection-guard checks for evaluated OpenUI component trees. */
export function collectHints(root: ElementNode): SpecIssue[] {
  const issues: SpecIssue[] = [];
  for (const node of specElements(root)) {
    if (node.typeName === "Table") {
      for (const message of tableHints(node.props)) {
        issues.push({ severity: "warning", kind: "hint", component: "Table", message });
      }
    } else if (node.typeName === "Gallery") {
      for (const message of galleryHints(node.props)) {
        issues.push({ severity: "warning", kind: "hint", component: "Gallery", message });
      }
    } else if (node.typeName === "OptionCards" || node.typeName === "Choice" || node.typeName === "Radio") {
      issues.push(...selectionGuardErrors(node));
    }
  }
  return issues;
}
