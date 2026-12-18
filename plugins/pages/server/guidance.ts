// Guidance and audience structure adapted from ComicBit/bb-plugin-genui (Apache-2.0). See THIRD_PARTY.md.
import examples from "./spec/examples.json";

export type GuidanceStance = "eager" | "balanced";

export function parseSkipPlugins(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map(entry => entry.trim()).filter(Boolean));
}

function compactSignature(name: string, signature: string): string {
  const match = /^([A-Za-z0-9_]+)\((.*)\)$/u.exec(signature.trim());
  if (!match) return name;
  const raw = match[2]!.trim();
  if (!raw) return `${name}()`;
  let depth = 0;
  const parts: string[] = [];
  let current = "";
  for (const ch of raw) {
    if ("([{<".includes(ch)) depth++;
    else if (")]}>".includes(ch)) depth--;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  const params = parts.map(part => {
    const paramMatch = /^([A-Za-z0-9_]+)(\?)?\s*:/u.exec(part);
    return paramMatch ? `${paramMatch[1]}${paramMatch[2] ?? ""}` : part.split(":")[0]!.trim();
  });
  return `${name}(${params.join(",")})`;
}

/** Compact positional index of every component grouped by family, for EXAMPLES_INSTRUCTIONS. */
export function formatCompactCatalogIndex(entries: ReadonlyArray<{ name: string; group: string; signature: string }> = examples): string {
  const grouped = new Map<string, string[]>();
  for (const entry of entries) {
    const list = grouped.get(entry.group);
    const sig = compactSignature(entry.name, entry.signature);
    if (list) list.push(sig);
    else grouped.set(entry.group, [sig]);
  }
  return [...grouped.entries()].map(([group, sigs]) => `${group}: ${sigs.join(" ")}`).join("\n");
}

export const CATALOG_INDEX = formatCompactCatalogIndex(examples);
export const CATALOG_COMPONENT_NAMES: readonly string[] = examples.map(entry => entry.name);

// Each row is a moment in an ordinary reply, not a data type: agents reach for UI when the moment matches.
export const GUIDANCE_COMPONENT_MAP = [
  { content: "explaining how something works, an architecture, flow or dependency", components: ["Diagram", "Mermaid"], note: "sequences, states, schemas → Mermaid; structure → Tree; order of events → Timeline" },
  { content: "comparing two or more options, tools or approaches", components: ["Compare", "Table"], note: "with a recommendation → Decision" },
  { content: "needing the user's choice, priorities, ratings or feedback", components: ["Form", "OptionCards", "Radio", "Checklist", "Rating", "Slider", "TextArea"], note: "multi-select unless mutually exclusive; no combo cards (Both/All/Mix) or single-select next-steps; Forms auto-add comments, files, pivot, Cancel" },
  { content: "likely next asks", components: ["FollowUps"], note: "2-4 prompts; multi-checklist by default (false only if mutually exclusive)" },
  { content: "numbers, trends, shares, limits", components: ["Stats", "Chart", "Sparkline", "SegmentedBar", "Gauge"], note: "Stats takes Stat(...) calls; Chart type: bar|line|area|stackedBar|horizontalBar|pie|donut|radar|radial|scatter|funnel|histogram|box|heatmap" },
  { content: "how-to, setup with a current step, or a key caveat", components: ["Steps", "Snippet", "Callout"] },
  { content: "status or readiness with two or more checks", components: ["Status", "Acceptance", "Provenance"], note: "Status state: on-track|at-risk|off-track|blocked|done, next actions in Status.next; pass/fail checks → Acceptance; build identity → Provenance" },
  { content: "plans, effort, schedules", components: ["Plan", "Estimate", "Roadmap", "Board", "Calendar"], note: "phases across lanes → Roadmap" },
  { content: "tests, lint, logs, CI jobs, exceptions, timings", components: ["Tests", "Findings", "Logs", "Pipeline", "StackTrace", "Benchmark"], note: "never paste raw output" },
  { content: "code, diffs, files, git", components: ["FileCode", "Diff", "Changes", "Commits", "PullRequest"] },
  { content: "alternatives or optional depth", components: ["Tabs", "Details"] },
  { content: "teaching, visuals, places, sources", components: ["Walkthrough", "Quiz", "Flashcards", "BeforeAfter", "App", "Map", "Sources"] },
] as const;
const COMPONENT_MAP_TEXT = GUIDANCE_COMPONENT_MAP.map(group => `- ${group.content} → ${group.components.join(", ")}${"note" in group ? `; ${group.note}` : ""}`).join("\n");

export function pagesGuidance(stance: GuidanceStance = "eager"): string {
  const lead = stance === "eager"
    ? "Show, don't tell: when a reply explains, compares, measures, plans or asks, render that part as an openui-lang fence and keep prose for the story. Expect UI in at least a quarter of replies. Before any reply longer than a few sentences, ask: would a diagram, table, chart or form show this better? Skip UI only for a one-line answer, plain conversation or an explicit text-only request."
    : "Use an openui-lang fence whenever a part of a reply reads better as UI than prose: numbers, comparisons, plans, flows, code results, or forms. Keep short answers in prose and skip UI for plain conversation or explicit text-only requests.";
  return `# Pages in BB
Replies render in BB as UI, not terminal text. ${lead} "No tools" allows a fence: it is not a tool call. Never use markdown tables, ASCII diagrams, status bullets or pasted output where a component fits.
Pick by moment. Mix several in one Stack and vary them; do not reuse one layout every time:
${COMPONENT_MAP_TEXT}
All ${CATALOG_COMPONENT_NAMES.length} components are indexed under page_examples; query component/group names or ["Recipes"] for args, and run page_check for Query(), inputs, or Tables.
Reply UI needs no file or publish; publish long docs to keep/share and copy ::page on its own line. Saved pages (Markdown or HTML <script type="text/openui-lang">) use Tabs for sections, Table for lists, Tree/Diagram; never rebuild in CSS. Saved Forms are read-only. Use page_ask to block for input, Query(..., refreshSec>=5) + Mutation("kv_set"|"kv_delete") for live state, and page_pin to pin sticky cards.
Inline supplied data. Query("file") is only for existing workspace files, never invented paths or results. Examples below are illustrative. Each fence opens with \`\`\`openui-lang, closes with \`\`\`, and holds a complete root = Component(...) program.
\`\`\`openui-lang
root = Diagram([{id: "ui", label: "Web app"}, {id: "api", label: "API"}, {id: "q", label: "Queue", tone: "info"}, {id: "db", label: "Postgres"}], [{from: "ui", to: "api"}, {from: "api", to: "db", label: "reads"}, {from: "api", to: "q", label: "jobs"}, {from: "q", to: "db", label: "writes"}], "right")
\`\`\`
\`\`\`openui-lang
root = Compare(["Vitest", "Jest"], [{criterion: "Cold run (s)", values: [1.2, 4.8], better: "low"}, {criterion: "ESM", values: ["Native", "Flag"]}], "Vitest")
\`\`\`
\`\`\`openui-lang
form = Form("next", [OptionCards("focus", [{label: "Speed", icon: "zap", detail: "Cut cold start first"}, {label: "Polish", icon: "sparkles", detail: "Fix the rough UI edges"}], "What matters most?", true)], [Button("Continue")])
more = FollowUps(["Show the slow paths", "Draft the plan"])
root = Stack([form, more])
\`\`\`
Before sending: could a fitting specialized component replace Table? Real data only; unknown checks stay unknown.`;
}

export const PAGES_GUIDANCE = pagesGuidance("eager");

export const CODE_WORK_INSTRUCTIONS = `# Pages code-work reference
Replies render in BB; a fitting component beats a markdown table.
Inline supplied data. Read existing saved reports rather than pasting or retyping output. State conclusions and unverified limits in prose. Query("file") needs an existing workspace file; never copy illustrative paths as evidence.
Query("file", {path: "..."}, {data: null, text: ""}) returns .data for JSON and .text for logs, XML and LCOV. CSV/TSV/JSONL use .rows. Query is read-only; a default is not proof that the file was read.
- tests → Tests(report): Vitest/Jest JSON or JUnit XML. Save Vitest with --reporter=json --outputFile=<path>.
- compiler / lint / review → Findings(report): tsc --noEmit --pretty false text, ESLint/Ruff JSON, SARIF, or observed review rows.
- build / server output → Logs(text, title?, wrap?); exceptions → StackTrace(text).
- coverage → Coverage(report): coverage-summary.json or lcov.info text.
- timings → Benchmark(rows): [{name,before,after,unit}]; hyperfine JSON also works. Keep conditions and uncertainty.
- CI → Pipeline(data): gh run view <id> --json jobs.
- dependencies → Dependencies(data): npm outdated/audit JSON. API response → Json(data).
- traces → Waterfall(data); sizes → Treemap(rows).
- uncommitted files: c = Query("changes", {}, {files: []}); show Changes(c.files).
- branch commits: c = Query("commits", {}, {commits: []}); show Commits(c.commits).
- branch PR: p = Query("pull_request", {}, {pullRequest: null, message: "Loading"}); show PullRequest(p.pullRequest, p.message).
- code → FileCode(path, from?, to?) reads actual source; Snippet(text, label?) only copies supplied text. Diff(patch, file) needs a unified diff.
- project state → Query("threads") / Query("environments"), then Threads(data.threads) / Environments(data.environments).
- live shared KV state → Query("kv_get"|"kv_list", {key, scope?}, defaults, refreshSec>=5?); Mutation("kv_set"|"kv_delete", {key, value?, scope?}).
- optional fleet/plugin data → Query("hosts"|"tasks"|"journal"|"trace"|"gateway", {}, defaults) (read-only; sibling plugins are optional).
These are expressions to place in a complete root program, not zero-argument project components. Never use GenUI's Load or its different component signatures.
Illustrative example:
\`\`\`openui-lang
root = Stack([Benchmark([{name: "Build", before: 12, after: 8, unit: "s"}], "Illustrative timings"), Findings([{severity: "high", title: "Retry loses payload", file: "src/queue.ts", line: 88, detail: "Only the id is requeued"}], "Illustrative review")])
\`\`\`
page_check checks syntax, input bounds, Table/Gallery fit and readability warnings, and outlines what the reader will see (not a browser or security proof). For HTML it also checks author styles; data-pages-style="custom" waives style lint only.`;

export const EXAMPLES_INSTRUCTIONS = `# Catalog (${CATALOG_COMPONENT_NAMES.length} components)
Positional args (? optional, null skips); $var state; no Load(). Pass names, groups, or ["Recipes"] to page_examples for field shapes.
${CATALOG_INDEX}
\`\`\`openui-lang
root = Form("f", [Choice("fmt", ["CSV", "JSON"], "Format")], [Button("Send")])
\`\`\``;

export const PUBLISH_INSTRUCTIONS = `# Publishing Pages
Replies render in BB; a fitting component beats a markdown table.
Publish a long document to keep or share. Direct reply UI needs only an openui-lang fence. Copy the returned ::page directive exactly onto its own line. The page is visible there; do not announce, describe or restate it.
Build a saved page from the same components as a reply fence: Markdown with openui-lang fences, or HTML with <script type="text/openui-lang">root = ...</script> blocks. Use Tabs for several sections, Table for lists, Tree or Diagram for hierarchies and org charts, Stats for numbers. Do not rebuild them with custom CSS cards, tab bars or nested divs. The style rules below cover the HTML around the blocks. Zero warnings does not mean the page is good.
Use display: "inline" for one chart, small table, diagram, stat row or form. Keep the default card for tabs, a contents list or several sections. An HTML form defaults to inline unless display is given. Saved OpenUI answer controls are read-only.
Use body.auto and main.page, .page.wide or .page.dashboard. Keep theme typography, colours and page widths. Prefer .note, .meta-line, .badge, .scroll, .grid and var(--bb-text), var(--bb-muted), var(--bb-surface), var(--bb-rule), var(--bb-positive), var(--bb-negative), var(--bb-warning). Do not add base-element resets, fonts, bold styling, raw colours, gradients, left rails or uppercase tracked eyebrows.
Only art/mockups may opt out: data-pages-style="custom" on each <style> block or inline-styled element. Keep selectors within the mockup. The attribute waives style lint only. Publication succeeds with style warnings; fix the source or justify a scoped opt-out. Use page_examples when unsure of component fields, page_check before publishing HTML or complex blocks, and page_browse to find prior artifacts in fresh threads.`;

export const WORKER_INSTRUCTIONS = "This thread returns to an agent. Use plain text for handoffs. Pages tools remain available for explicitly requested artifacts; do not add reply UI proactively.";

export function isPersonReadThread(
  context: { pluginMetadata: unknown; thread: { parentThreadId: string | null }; origin: { pluginId: string | null } },
  options: { skipPlugins?: ReadonlySet<string> } = {},
): boolean {
  const metadata = context.pluginMetadata;
  const audience = metadata && typeof metadata === "object" && !Array.isArray(metadata) && "audience" in metadata ? metadata.audience : undefined;
  if (audience === "person") return true;
  if (audience === "agent") return false;
  if (context.thread.parentThreadId !== null) return false;
  if (context.origin.pluginId !== null && options.skipPlugins?.has(context.origin.pluginId)) return false;
  return true;
}
