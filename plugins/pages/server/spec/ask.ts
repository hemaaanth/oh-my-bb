import type { BbPluginApi, JsonValue } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { checkApp, MAX_APP_CHARS } from "./app-lint.js";
import { checkSource, textReport } from "./authoring.js";
import { MAX_SPEC_CHARS } from "./check.js";

export const ASK_RENDERER_ID = "page-ask";

const MAX_TITLE_LEN = 160;
const MIN_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;

export function askLabels(title: string): { pending: string; completed: string } {
  const clean = title.replace(/\s+/g, " ").trim().slice(0, 80) || "input";
  return { pending: `Waiting for ${clean}`, completed: `Answered ${clean}` };
}

function describeSubmission(title: string, value: JsonValue): { title: string; detail?: string } {
  const base = { title: askLabels(title).completed };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    return raw ? { ...base, detail: raw.slice(0, 240) } : base;
  }
  const rec = value as Record<string, unknown>;
  const raw = typeof rec.summary === "string" ? rec.summary
    : typeof rec.text === "string" ? rec.text
      : JSON.stringify(value);
  return raw ? { ...base, detail: raw.slice(0, 240) } : base;
}

export const ASK_INSTRUCTIONS = `# Using page_ask
Use page_ask when you need structured input from the user before continuing the current turn: selecting options, filling parameters, confirming settings, or picking from a list. For non-blocking UI in a finished reply, emit an openui-lang fence instead.

\`language\` defaults to \`"openui-lang"\` (recommended: Form with OptionCards, Choice, CheckBoxGroup, Checklist, Toggle, Slider, Input, Button). Use multi-select (\`CheckBoxGroup\`, \`Checklist\`, or \`multiple: true\`) unless options are strictly mutually exclusive; never invent synthetic combo options ("Both", "All", "Mix", "A + B") or put next-steps lists in single-select Choice/OptionCards/Radio (rejected by \`page_check\`). Interactive Forms automatically include Additional comments, image/file attachments, Different direction, and Cancel. You may also pass \`"app"\` with sandboxed HTML calling \`genui.answer(text)\` (or \`bbPages.answer(text)\`). Programs are validated with \`page_check\` rules before the picker opens.

Worked example:
\`\`\`openui-lang
root = Form("deploy", [OptionCards("env", [{label: "Staging", detail: "Deploy to staging first"}, {label: "Production", detail: "Deploy directly to live"}], "Target environment"), Toggle("smoke", "Run smoke checks after deploy")], [Button("Continue")])
\`\`\``;

const inputSchema = z.object({
  title: z.string().min(1).max(MAX_TITLE_LEN),
  code: z.string().min(1).max(Math.max(MAX_APP_CHARS, MAX_SPEC_CHARS)),
  language: z.enum(["openui-lang", "app"]).default("openui-lang"),
  timeoutMs: z.number().int().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).optional(),
}).strict();

/** Registers the blocking `page_ask` interactive prompt tool. */
export function registerAsk(bb: BbPluginApi): void {
  bb.agents.registerTool({
    name: "page_ask",
    description: "Pause the turn and show the user an interactive OpenUI form or HTML widget to pick or enter structured input. Validates UI before showing and returns { outcome: \"submitted\", value } or { outcome: \"cancelled\", reason }.",
    instructions: ASK_INSTRUCTIONS,
    presentation: {
      label: { pending: "Waiting for user input", completed: "Received user input" },
      icon: { glyph: "MessageSquare" },
    },
    parameters: inputSchema,
    async execute({ title, code, language, timeoutMs }, ctx) {
      if (language === "openui-lang") {
        const checked = await checkSource(bb, ctx.threadId, code, "openui-lang");
        if (!checked.ok) {
          return JSON.stringify({
            outcome: "invalid",
            report: textReport(checked),
            issues: checked.issues,
          });
        }
      } else {
        const checked = checkApp(code, { styleLint: false });
        if (!checked.ok) {
          return JSON.stringify({
            outcome: "invalid",
            report: checked.report,
            issues: checked.issues,
          });
        }
      }

      const result = await bb.ui.requestInput({
        threadId: ctx.threadId,
        rendererId: ASK_RENDERER_ID,
        title,
        payload: { language, code },
        timeoutMs,
        presentation: {
          label: askLabels(title),
          icon: { glyph: "MessageSquare" },
        },
        describeSubmission(value) {
          return describeSubmission(title, value);
        },
      }, { signal: ctx.signal });

      return JSON.stringify(result);
    },
  });
}
