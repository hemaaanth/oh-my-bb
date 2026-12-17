import type { ElementNode } from "@openuidev/lang-core";

const MAX_LINES = 40;
const MAX_CHARS = 2000;

const isElement = (value: unknown): value is ElementNode =>
  typeof value === "object" && value !== null && (value as { type?: unknown }).type === "element" && typeof (value as { typeName?: unknown }).typeName === "string";

function clip(value: unknown, max = 60): string {
  const text = typeof value === "string"
    ? value.replace(/\s+/gu, " ").trim()
    : typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function statusCounts(items: unknown[], key = "status"): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const raw = (item as Record<string, unknown>)[key];
    const label = typeof raw === "string" && raw.trim() ? raw.trim() : "unspecified";
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()].map(([k, v]) => `${v} ${k}`).join(", ");
}

function pushChildren(lines: string[], items: unknown, depth: number): void {
  for (const item of asArray(items)) {
    if (lines.length >= MAX_LINES) return;
    if (isElement(item)) walk(item, depth, lines);
  }
}

function walk(node: ElementNode, depth: number, lines: string[]): void {
  if (lines.length >= MAX_LINES) return;
  const pad = "  ".repeat(depth);
  const p = node.props ?? {};
  const name = node.typeName;

  switch (name) {
    case "Stack":
    case "Row":
    case "Grid": {
      const meta = name === "Grid" && typeof p.columns === "number" ? ` (${p.columns} cols)` : name === "Stack" && p.direction === "row" ? " (row)" : "";
      lines.push(`${pad}${name}${meta}`);
      pushChildren(lines, p.children, depth + 1);
      return;
    }
    case "Card": {
      const title = clip(p.title);
      lines.push(`${pad}Card${title ? ` ${JSON.stringify(title)}` : ""}`);
      pushChildren(lines, p.children, depth + 1);
      return;
    }
    case "Details":
    case "AccordionItem":
    case "Tab": {
      const label = clip(p.title ?? p.label);
      lines.push(`${pad}${name}${label ? ` ${JSON.stringify(label)}` : ""}`);
      pushChildren(lines, p.children, depth + 1);
      return;
    }
    case "Modal": {
      const title = clip(p.title ?? p.label);
      lines.push(`${pad}Modal${title ? ` ${JSON.stringify(title)}` : ""}`);
      pushChildren(lines, p.children, depth + 1);
      return;
    }
    case "Tabs": {
      const tabs = asArray(p.tabs);
      lines.push(`${pad}Tabs (${tabs.length})`);
      pushChildren(lines, tabs, depth + 1);
      return;
    }
    case "Accordion": {
      const items = asArray(p.items);
      lines.push(`${pad}Accordion (${items.length})`);
      pushChildren(lines, items, depth + 1);
      return;
    }
    case "Form": {
      const formName = clip(p.name);
      const fields = asArray(p.fields);
      const buttons = asArray(p.buttons);
      lines.push(`${pad}Form ${formName ? JSON.stringify(formName) : ""} (${fields.length} fields, ${buttons.length} buttons)`.trimEnd());
      pushChildren(lines, fields, depth + 1);
      pushChildren(lines, buttons, depth + 1);
      return;
    }
    case "Stats": {
      const items = asArray(p.items).filter(isElement).slice(0, 6).map(item => `${clip(item.props.label, 24)}=${clip(item.props.value, 24)}`);
      lines.push(`${pad}Stats: ${items.join(", ") || "empty"}`);
      return;
    }
    case "Stat": {
      lines.push(`${pad}Stat: ${clip(p.label, 30)}=${clip(p.value, 30)}`);
      return;
    }
    case "Table": {
      const cols = asArray(p.columns).map(c => clip(c, 24)).filter(Boolean);
      const rows = asArray(p.rows);
      const shownCols = cols.slice(0, 6).join(" | ") + (cols.length > 6 ? ` | +${cols.length - 6}` : "");
      lines.push(`${pad}Table (${cols.length} cols × ${rows.length} rows)${shownCols ? `: ${shownCols}` : ""}`);
      return;
    }
    case "Chart": {
      const title = clip(p.title);
      const labels = asArray(p.labels);
      const series = asArray(p.series);
      lines.push(`${pad}Chart (${clip(p.type) || "chart"})${title ? ` ${JSON.stringify(title)}` : ""}: ${series.length} series × ${labels.length} labels`);
      return;
    }
    case "Status": {
      const summary = clip(p.summary);
      const h = asArray(p.highlights).length;
      const r = asArray(p.risks).length;
      const n = asArray(p.next).length;
      lines.push(`${pad}Status (${clip(p.state) || "?"})${summary ? `: ${summary}` : ""} [highlights:${h}, risks:${r}, next:${n}]`);
      return;
    }
    case "Acceptance": {
      const title = clip(p.title);
      const items = asArray(p.criteria);
      const counts = items.length ? statusCounts(items) : typeof p.criteria === "string" ? "text" : "object";
      lines.push(`${pad}Acceptance${title ? ` ${JSON.stringify(title)}` : ""}: ${items.length || 1} (${counts})`);
      return;
    }
    case "Findings": {
      const title = clip(p.title);
      const count = Array.isArray(p.findings) ? p.findings.length : typeof p.findings === "string" ? `${p.findings.split(/\r?\n/u).filter(Boolean).length} lines` : "report";
      lines.push(`${pad}Findings${title ? ` ${JSON.stringify(title)}` : ""}: ${count}`);
      return;
    }
    case "Plan": {
      const steps = asArray(p.steps);
      lines.push(`${pad}Plan: ${steps.length} steps (${statusCounts(steps)})`);
      return;
    }
    case "Steps":
    case "Timeline":
    case "Roadmap":
    case "Walkthrough": {
      const list = asArray(p.items ?? p.steps);
      lines.push(`${pad}${name}: ${list.length} items`);
      return;
    }
    case "Board": {
      const boardName = clip(p.name);
      const cards = asArray(p.cards);
      lines.push(`${pad}Board${boardName ? ` ${JSON.stringify(boardName)}` : ""}: ${cards.length} cards`);
      return;
    }
    case "Benchmark": {
      const title = clip(p.title);
      const count = Array.isArray(p.results) ? p.results.length : "report";
      lines.push(`${pad}Benchmark${title ? ` ${JSON.stringify(title)}` : ""}: ${count}`);
      return;
    }
    case "Compare": {
      const opts = asArray(p.options).map(o => clip(typeof o === "object" && o !== null && "label" in o ? (o as { label?: unknown }).label : o, 20)).filter(Boolean);
      const rows = asArray(p.rows);
      lines.push(`${pad}Compare: ${opts.join(" vs ") || "options"} (${rows.length} rows)`);
      return;
    }
    case "Decision": {
      const q = clip(p.question);
      const opts = asArray(p.options);
      const rec = clip(p.recommend);
      lines.push(`${pad}Decision ${JSON.stringify(q)}: ${opts.length} options${rec ? ` (rec: ${rec})` : ""}`);
      return;
    }
    case "Tests":
    case "Pipeline":
    case "Changes":
    case "Commits": {
      const title = clip(p.title);
      const items = asArray(p.results ?? p.jobs ?? p.files ?? p.commits);
      lines.push(`${pad}${name}${title ? ` ${JSON.stringify(title)}` : ""}: ${items.length || "report"}`);
      return;
    }
    case "PullRequest": {
      const pr = p.pullRequest && typeof p.pullRequest === "object" ? p.pullRequest as Record<string, unknown> : null;
      lines.push(pr ? `${pad}PullRequest: #${clip(pr.number)} ${clip(pr.title)} (${clip(pr.state)})` : `${pad}PullRequest: ${clip(p.message) || "none"}`);
      return;
    }
    case "Diagram": {
      lines.push(`${pad}Diagram (${clip(p.direction) || "down"}): ${asArray(p.nodes).length} nodes, ${asArray(p.edges).length} edges`);
      return;
    }
    case "Tree": {
      lines.push(`${pad}Tree: ${asArray(p.items).length} top items`);
      return;
    }
    case "Callout": {
      lines.push(`${pad}Callout (${clip(p.tone) || "info"}): ${clip(p.title)}`);
      return;
    }
    case "Heading":
    case "Text": {
      lines.push(`${pad}${name}: ${JSON.stringify(clip(p.text))}`);
      return;
    }
    case "FollowUps": {
      lines.push(`${pad}FollowUps: ${asArray(p.prompts).length} prompts`);
      return;
    }
    case "Delta": {
      lines.push(`${pad}Delta: ${clip(p.label)} (${p.before} -> ${p.after}${typeof p.unit === "string" && p.unit ? ` ${p.unit}` : ""})`);
      return;
    }
    case "Cron": {
      const title = clip(p.title);
      lines.push(`${pad}Cron${title ? ` ${JSON.stringify(title)}` : ""}: ${clip(p.expr)}${p.tz ? ` (${clip(p.tz)})` : ""}`);
      return;
    }
    case "ContextMeter": {
      const label = clip(p.label);
      lines.push(`${pad}ContextMeter${label ? ` ${JSON.stringify(label)}` : ""}: ${p.used} / ${p.limit}`);
      return;
    }
    case "HttpExchange": {
      lines.push(`${pad}HttpExchange: ${clip(p.method)} ${clip(p.url, 40)}${typeof p.status === "number" ? ` (${p.status})` : ""}`);
      return;
    }
    case "AnnotatedCode": {
      const file = clip(p.file);
      lines.push(`${pad}AnnotatedCode${file ? ` ${JSON.stringify(file)}` : ""}: ${asArray(p.notes).length} notes`);
      return;
    }
    case "SchemaDiff": {
      const title = clip(p.title);
      lines.push(`${pad}SchemaDiff${title ? ` ${JSON.stringify(title)}` : ""}: ${asArray(p.changes).length} tables`);
      return;
    }
    case "Regex": {
      const title = clip(p.title);
      lines.push(`${pad}Regex${title ? ` ${JSON.stringify(title)}` : ""}: /${clip(p.pattern, 30)}/${clip(p.flags, 6) || "g"} (${asArray(p.samples).length} samples)`);
      return;
    }
    case "Redline": {
      const title = clip(p.title);
      lines.push(`${pad}Redline${title ? ` ${JSON.stringify(title)}` : ""}: ${Array.isArray(p.blocks) ? `${p.blocks.length} spans` : "before/after"}`);
      return;
    }
    case "FeatureMatrix": {
      const title = clip(p.title);
      lines.push(`${pad}FeatureMatrix${title ? ` ${JSON.stringify(title)}` : ""}: ${asArray(p.rows).length} features × ${asArray(p.columns).length} cols`);
      return;
    }
    case "TimeZones": {
      const title = clip(p.title);
      lines.push(`${pad}TimeZones${title ? ` ${JSON.stringify(title)}` : ""}: ${asArray(p.zones).length} zones`);
      return;
    }
    case "ReactApp": {
      lines.push(`${pad}ReactApp ${JSON.stringify(clip(p.name))}`);
      return;
    }
    default: {
      const label = clip(p.title ?? p.label ?? p.name ?? p.claim ?? p.file ?? p.query ?? p.text);
      const listCount = Object.values(p).find(Array.isArray)?.length;
      const suffix = [label ? JSON.stringify(label) : "", listCount !== undefined ? `${listCount} items` : ""].filter(Boolean).join(", ");
      lines.push(`${pad}${name}${suffix ? ` (${suffix})` : ""}`);
    }
  }
}

/** Compact bounded text outline of what an evaluated OpenUI root renders. */
export function renderOutline(root: ElementNode): string {
  const lines: string[] = [];
  walk(root, 0, lines);
  let text = lines.join("\n");
  if (lines.length >= MAX_LINES) text += "\n…";
  if (text.length > MAX_CHARS) text = `${text.slice(0, MAX_CHARS - 2)}\n…`;
  return text;
}
