import path from "node:path";
import { cliCommand, PLUGIN_CLI_OUTPUT_MAX_BYTES, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { PagesCliCommands } from "../../cli.js";
import { specTools } from "../../app/spec/tools.js";
import { checkApp, MAX_APP_CHARS } from "./app-lint.js";
import { checkTsxApp } from "./tsx-lint.js";
import { checkOpenUi, MAX_SPEC_CHARS, parseCheckedSpec, type SpecCheck, type SpecIssue } from "./check.js";
import { runTool } from "./data.js";
import { evalQueryCall, evalToolName, orderQueries } from "./evaluate.js";
import examples from "./examples.json";
import { exportMarkdown } from "./export.js";
import { specBlocks } from "../../render/spec-baked.js";
import { CATALOG_INDEX, CODE_WORK_INSTRUCTIONS, EXAMPLES_INSTRUCTIONS } from "../guidance.js";
import type { Diagnostic } from "./diagnostics.js";
import { formatRecipes, RECIPES_NAME } from "./recipes.js";

type Language = "openui-lang" | "app" | "tsx";
export type AuthorCheck = ({ language: "openui-lang" } & SpecCheck) | { language: "app"; ok: boolean; report: string; issues: Diagnostic[] } | { language: "tsx"; ok: boolean; report: string; issues: Diagnostic[] };
const queryTools = new Set(specTools.filter(({ annotations }) => annotations?.readOnlyHint !== false).map(({ name }) => name));
const mutationTools = new Set(specTools.filter(({ annotations }) => annotations?.readOnlyHint === false).map(({ name }) => name));
const MAX_QUERIES = 16;
const languageSchema = z.enum(["openui-lang", "app", "tsx"]);

const COMMON_ALIASES: Record<string, readonly string[]> = {
  link: ["File", "Sources"],
  markdown: ["Text", "Callout"],
  section: ["Card", "Details", "Tabs"],
  audio: ["Video", "Transcript"],
  audioplayer: ["Video", "Transcript"],
  search: ["Input", "Table"],
  action: ["Button", "IconButton"],
  box: ["Card", "Stack"],
  alert: ["Callout", "Status"],
  kpi: ["Stat", "Stats"],
  metrics: ["Stats", "Stat"],
  gantt: ["Roadmap"],
  kanban: ["Board"],
  request: ["HttpExchange"],
  http: ["HttpExchange"],
  codetour: ["AnnotatedCode"],
  schemadiff: ["SchemaDiff"],
  cronjob: ["Cron"],
  tokens: ["ContextMeter"],
  context: ["ContextMeter"],
  timezone: ["TimeZones"],
  timezones: ["TimeZones"],
  matrix: ["FeatureMatrix"],
  tsx: ["ReactApp"],
  react: ["ReactApp"],
  jsx: ["ReactApp"],
  widget: ["ReactApp", "App"],
};

const GROUPS = [...new Set(examples.map(entry => entry.group))];

function editDistance(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const next = dp[j]!;
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!);
      prev = next;
    }
  }
  return dp[n]!;
}

export function suggestComponent(missing: string): string[] {
  const key = missing.trim().toLowerCase();
  if (!key) return [];
  const aliased = COMMON_ALIASES[key];
  if (aliased) return [...aliased];
  const scored: Array<{ name: string; score: number }> = [];
  for (const entry of examples) {
    const lower = entry.name.toLowerCase();
    if (lower.startsWith(key) || lower.includes(key) || key.includes(lower)) {
      scored.push({ name: entry.name, score: 0 });
    } else {
      const dist = editDistance(key, lower);
      if (dist <= 3) scored.push({ name: entry.name, score: dist });
    }
  }
  scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return scored.slice(0, 3).map(item => item.name);
}

/** Checks never execute app scripts, publish a page, or send a reply. */
export async function checkSource(bb: BbPluginApi, threadId: string | undefined, code: string, language: Language): Promise<AuthorCheck> {
  const budget = { loaded: 0 };
  if (language === "openui-lang") return { language, ...await checkProgram(bb, threadId, code, budget) };
  if (language === "tsx") return { language, ...checkTsxApp(code) };
  const app = checkApp(code);
  if (code.length > MAX_APP_CHARS) return { language, ...app };
  const blocks = specBlocks(code.replace(/<!--[\s\S]*?(?:-->|$)/gu, ""));
  const reports = [app.report];
  let ok = app.ok;
  for (const [index, block] of blocks.entries()) {
    const result = await checkProgram(bb, threadId, block.code, budget);
    ok = ok && result.ok;
    reports.push(`OpenUI block ${index + 1}:\n${textReport({ language: "openui-lang", ...result })}`);
  }
  return { language, ok, report: reports.join("\n\n"), issues: app.issues };
}

async function checkProgram(bb: BbPluginApi, threadId: string | undefined, code: string, budget: { loaded: number }): Promise<SpecCheck> {
  if (code.length > MAX_SPEC_CHARS) return checkOpenUi(code);
  let parsed;
  try { parsed = parseCheckedSpec(code); }
  catch (error) { return { ok: false, checks: 0, issues: [{ severity: "error", kind: "parse", message: error instanceof Error ? error.message : String(error) }] }; }
  const queries = new Map<string, unknown>();
  const issues: SpecIssue[] = [];
  const { ordered } = orderQueries(parsed.queryStatements);
  for (const query of ordered) {
    const toolName = evalToolName(query, queries);
    if (toolName !== null && mutationTools.has(toolName)) {
      issues.push({ severity: "error", kind: "runtime", component: "Query", message: `Tool ${JSON.stringify(toolName)} is a Mutation tool, not a Query tool.` });
      continue;
    }
    const call = evalQueryCall(parsed, query, queries);
    if (!call) {
      if (toolName !== null && !queryTools.has(toolName)) {
        issues.push({ severity: "error", kind: "runtime", component: "Query", message: `Unknown Query tool ${JSON.stringify(toolName)}.` });
        continue;
      }
      issues.push({ severity: "warning", kind: "probe", component: "Query", message: "A dynamic Query was checked with its declared default, not fetched." });
      continue;
    }
    const { tool, args } = call;
    if (!queryTools.has(tool)) {
      issues.push({ severity: "error", kind: "runtime", component: "Query", message: `Unknown Query tool ${JSON.stringify(tool)}.` });
      continue;
    }
    if ((tool === "kv_get" || tool === "kv_list") && !threadId) continue;
    if (budget.loaded >= MAX_QUERIES) {
      issues.push({ severity: "warning", kind: "probe", component: "Query", message: `Fetched the first ${MAX_QUERIES} queries. Remaining queries use their defaults.` });
      break;
    }
    budget.loaded++;
    try { queries.set(query.statementId, await runTool(bb, { threadId, tool, args })); }
    catch (error) { issues.push({ severity: "error", kind: "runtime", component: "Query", message: `Query(${JSON.stringify(tool)}): ${error instanceof Error ? error.message : String(error)}` }); }
  }
  for (const mutation of parsed.mutationStatements ?? []) {
    const tool = evalToolName(mutation, queries);
    if (tool === null) continue;
    if (queryTools.has(tool)) {
      issues.push({ severity: "error", kind: "runtime", component: "Mutation", message: `Tool ${JSON.stringify(tool)} is read-only; use Query(${JSON.stringify(tool)}, ...) instead of Mutation.` });
    } else if (!mutationTools.has(tool)) {
      issues.push({ severity: "error", kind: "runtime", component: "Mutation", message: `Unknown Mutation tool ${JSON.stringify(tool)}.` });
    }
  }
  const checked = checkOpenUi(code, queries, parsed);
  return { ...checked, ok: checked.ok && !issues.some(({ severity }) => severity === "error"), issues: [...issues, ...checked.issues] };
}

export function findExamples(names: readonly string[] = []) {
  const wanted = names.map((name) => name.toLowerCase());
  return examples.filter((entry) => !wanted.length || wanted.some((name) => entry.name.toLowerCase() === name || entry.group.toLowerCase() === name));
}

export function formatExamplesText(names: readonly string[] = []): string {
  if (names.length === 0) {
    return [
      `# Pages OpenUI catalog (${examples.length} components)`,
      `Pass component names, group names (${GROUPS.join(", ")}), or ["${RECIPES_NAME}"] for full signatures and worked examples.`,
      "",
      CATALOG_INDEX,
    ].join("\n");
  }
  const sections: string[] = [];
  const seen = new Set<string>();
  const missing: string[] = [];
  let wantsRecipes = false;
  for (const raw of names) {
    const key = raw.trim().toLowerCase();
    if (!key) continue;
    if (key === RECIPES_NAME.toLowerCase()) {
      wantsRecipes = true;
      continue;
    }
    const exactComp = examples.find(entry => entry.name.toLowerCase() === key);
    if (exactComp) {
      if (!seen.has(exactComp.name)) {
        seen.add(exactComp.name);
        const exText = exactComp.examples.map(ex => `${ex.name}:\n\`\`\`openui-lang\n${ex.code}\n\`\`\``).join("\n\n");
        sections.push(`## ${exactComp.name} (${exactComp.group})\n${exactComp.signature}\n${exactComp.description}${exText ? `\n${exText}` : ""}`);
      }
      continue;
    }
    const groupEntries = examples.filter(entry => entry.group.toLowerCase() === key);
    if (groupEntries.length > 0) {
      for (const entry of groupEntries) {
        if (seen.has(entry.name)) continue;
        seen.add(entry.name);
        const first = entry.examples[0];
        const exText = first ? `\n${first.name}:\n\`\`\`openui-lang\n${first.code}\n\`\`\`` : "";
        sections.push(`## ${entry.name} (${entry.group})\n${entry.signature}\n${entry.description}${exText}`);
      }
      continue;
    }
    missing.push(raw);
  }
  if (wantsRecipes) sections.push(formatRecipes());
  if (missing.length > 0) {
    const hints = missing.map(name => {
      const alts = suggestComponent(name);
      return alts.length ? `${name} (did you mean: ${alts.join(", ")}?)` : name;
    });
    sections.push(`Not found: ${hints.join("; ")}. Groups: ${GROUPS.join(", ")}, ${RECIPES_NAME}.`);
  }
  return sections.join("\n\n");
}

export function textReport(result: AuthorCheck): string {
  if (result.language !== "openui-lang") return result.report;
  return [
    `${result.ok ? "Passed" : "Failed"}: ${result.checks} default and independent input-state checks.`,
    ...result.issues.map((issue) => `${issue.severity}: ${issue.component ? `${issue.component}: ` : ""}${issue.state ? `[${issue.state}] ` : ""}${issue.message}`),
    ...(result.outline ? ["What the person will see:", result.outline] : []),
    "This is a static check, not a browser rendering or full state-combination test.",
  ].join("\n");
}

export function registerAuthoring(bb: BbPluginApi): PagesCliCommands {
  bb.agents.registerTool({
    name: "page_check",
    description: "Check an openui-lang program, HTML, or React TSX code, including embedded text/openui-lang blocks and author style conflicts. Returns parse/boundary checks, Table/Gallery component-fit and readability warnings, and a rendered text outline. Reads at most 16 literal Query sources. Static check only.",
    instructions: CODE_WORK_INSTRUCTIONS,
    presentation: { label: { pending: "Checking UI", completed: "Checked UI" }, icon: { glyph: "FileText" } },
    parameters: z.object({ code: z.string().max(Math.max(MAX_APP_CHARS, MAX_SPEC_CHARS)), language: languageSchema.default("openui-lang") }).strict(),
    async execute({ code, language }, { threadId }) { return JSON.stringify(await checkSource(bb, threadId, code, language)); },
  });
  bb.agents.registerTool({
    name: "page_examples",
    description: "Get compact Pages component signatures and worked OpenUI examples by component name, group name, or [\"Recipes\"] for multi-component patterns. With no names, returns the compact full catalog index. Replace illustrative Query paths with files in the thread.",
    instructions: EXAMPLES_INSTRUCTIONS,
    presentation: { label: { pending: "Reading UI examples", completed: "Read UI examples" }, icon: { glyph: "FileText" } },
    parameters: z.object({ names: z.array(z.string().min(1).max(80)).max(16).default([]) }).strict(),
    execute({ names }) { return formatExamplesText(names); },
  });
  return {
    render: cliCommand({
      summary: "Export Pages UI as Markdown, preserving surrounding prose",
      positionals: [{ name: "path", description: "OpenUI or Markdown source file; omit for this thread's latest assistant output" }],
      options: { state: { type: "string", description: "Native form/state snapshot as a JSON object; defaults to the source's initial values" } },
      async run({ positionals, options }, ctx) {
        if (!ctx.threadId) throw new PluginCliError("Run this command from a BB thread.", { code: "thread_required" });
        let state: Record<string, unknown> = {};
        if (options.state !== undefined) {
          let value: unknown;
          try { value = JSON.parse(options.state); } catch { throw new PluginCliError("--state must be a JSON object.", { code: "invalid_state" }); }
          if (!value || typeof value !== "object" || Array.isArray(value)) throw new PluginCliError("--state must be a JSON object.", { code: "invalid_state" });
          state = value as Record<string, unknown>;
        }
        const file = positionals.path ? (ctx.cwd ? path.posix.resolve(ctx.cwd, positionals.path) : positionals.path) : null;
        const source = file ? await runTool(bb, { threadId: ctx.threadId, tool: "read_text", args: { path: file } }) : (await bb.sdk.threads.output({ threadId: ctx.threadId })).output;
        if (typeof source !== "string") throw new PluginCliError("No assistant output is available to export.", { code: "no_output" });
        let output: string;
        try { output = await exportMarkdown(bb, ctx.threadId, source, state, file !== null && !/\.(?:md|markdown)$/iu.test(file)); }
        catch (error) { throw new PluginCliError(error instanceof Error ? error.message : "Could not export Markdown.", { code: "render_failed" }); }
        if (Buffer.byteLength(output, "utf8") > PLUGIN_CLI_OUTPUT_MAX_BYTES) throw new PluginCliError("The Markdown exceeds the CLI output limit. Export a smaller source file.", { code: "output_too_large" });
        return { exitCode: 0, stdout: output };
      },
    }),
    check: cliCommand({
      summary: "Check an OpenUI source file, sandboxed React TSX widget, or sandboxed app HTML without publishing",
      positionals: [{ name: "path", required: true, description: "A source file in the workspace, thread storage, or /tmp" }],
      options: {
        language: { type: "enum", values: ["openui-lang", "app", "tsx"] as const, description: "Default: tsx for .tsx/.jsx, app for .html/.htm, otherwise openui-lang" },
        json: { type: "boolean", description: "Emit machine-readable results" },
      },
      async run({ positionals, options }, ctx) {
        if (!ctx.threadId) throw new PluginCliError("Run this command from a BB thread.", { code: "thread_required" });
        const file = ctx.cwd ? path.posix.resolve(ctx.cwd, positionals.path) : positionals.path;
        const code = await runTool(bb, { threadId: ctx.threadId, tool: "read_text", args: { path: file } });
        const result = await checkSource(bb, ctx.threadId, code as string, options.language ?? (/\.(?:tsx|jsx)$/iu.test(file) ? "tsx" : /\.html?$/iu.test(file) ? "app" : "openui-lang"));
        return { exitCode: result.ok ? 0 : 1, stdout: options.json ? JSON.stringify(result, null, 2) : textReport(result) };
      },
    }),
    examples: cliCommand({
      summary: "List compact catalog signatures or read examples for a component, group, or Recipes",
      positionals: [{ name: "name", description: "Component, group, or Recipes; omit for compact catalog index" }],
      options: { json: { type: "boolean", description: "Emit machine-readable examples" } },
      run({ positionals, options }) {
        const name = positionals.name;
        if (options.json) {
          if (name && name.trim().toLowerCase() === RECIPES_NAME.toLowerCase()) {
            return { exitCode: 0, stdout: formatRecipes() };
          }
          const found = findExamples(name ? [name] : []);
          if (name && !found.length) {
            const alts = suggestComponent(name);
            throw new PluginCliError(`No component or group named ${JSON.stringify(name)}.${alts.length ? ` Did you mean: ${alts.join(", ")}?` : ""} Run bb pages examples to list them.`, { code: "not_found" });
          }
          return { exitCode: 0, stdout: JSON.stringify(found, null, 2) };
        }
        if (name) {
          const isRecipe = name.trim().toLowerCase() === RECIPES_NAME.toLowerCase();
          if (!isRecipe && !findExamples([name]).length) {
            const alts = suggestComponent(name);
            throw new PluginCliError(`No component or group named ${JSON.stringify(name)}.${alts.length ? ` Did you mean: ${alts.join(", ")}?` : ""} Run bb pages examples to list them.`, { code: "not_found" });
          }
        }
        return { exitCode: 0, stdout: formatExamplesText(name ? [name] : []) };
      },
    }),
  };
}
