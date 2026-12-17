import path from "node:path";
import { cliCommand, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { PagesCliCommands } from "../../cli.js";
import { REALTIME_CHANNEL, titleSchema } from "../../contract.js";
import { checkSource, textReport } from "./authoring.js";
import { MAX_SPEC_CHARS } from "./check.js";
import { runTool } from "./data.js";
import { createLiveStore } from "./live-store.js";

export const PIN_INSTRUCTIONS = `# Using page_pin
Use page_pin to pin, update, or remove sticky interactive openui-lang cards at the top of the current thread (up to 5 pins per thread). Updating an existing \`pinKey\` replaces its card in place without adding a duplicate.

Use \`Query("kv_get"|"kv_list", ...)\` with a \`refreshInterval\` of at least 5 seconds and \`Mutation("kv_set"|"kv_delete", ...)\` with \`Action([@Run(...)])\` for live shared boards. Programs are validated with \`page_check\` before pinning.

Worked example:
\`\`\`openui-lang
note = Query("kv_get", {key: "status-note", scope: "project"}, {found: false, value: null}, 30)
$draft = ""
save = Mutation("kv_set", {key: "status-note", scope: "project", value: $draft})
controls = Stack([Input("draft", "Shared note", "Type update...", $draft), Button("Save", Action([@Run(save), @Run(note)]))])
root = Card([Text(note.found ? note.value : "No note yet."), controls], "Project status note")
\`\`\``;

const pinKeySchema = z.string().trim().regex(/^[A-Za-z0-9._:-]{1,120}$/u);

const pinParamsSchema = z.object({
  action: z.enum(["pin", "unpin", "list"]).default("pin"),
  pinKey: pinKeySchema.optional(),
  title: titleSchema.optional(),
  code: z.string().min(1).max(MAX_SPEC_CHARS).optional(),
  language: z.enum(["openui-lang", "openui"]).default("openui-lang"),
}).strict();

function requireThread(threadId: string | undefined): string {
  if (threadId) return threadId;
  throw new PluginCliError("Run this command from a BB thread.", { code: "thread_required" });
}

/** Registers `page_pin` and returns CLI parity commands (`pin`, `unpin`, `pins`). */
export function registerPin(bb: BbPluginApi): PagesCliCommands {
  let liveStore: ReturnType<typeof createLiveStore> | null = null;
  const live = () => (liveStore ??= createLiveStore(bb.storage.database()));

  const unpinCard = (threadId: string, pinKey: string): boolean => {
    const removed = live().removePin(threadId, pinKey);
    if (removed) bb.realtime.publish(REALTIME_CHANNEL, { kind: "pin", threadId, pinKey });
    return removed;
  };

  const pinValidCard = async (input: {
    threadId: string;
    pinKey: string;
    title: string;
    code: string;
    language: "openui-lang" | "openui";
  }) => {
    const checked = await checkSource(bb, input.threadId, input.code, "openui-lang");
    if (!checked.ok) {
      return { ok: false as const, code: "invalid_spec" as const, report: textReport(checked), issues: checked.issues };
    }
    try {
      const pin = live().upsertPin({ ...input, pinnedBy: "agent" });
      bb.realtime.publish(REALTIME_CHANNEL, { kind: "pin", threadId: input.threadId, pinKey: pin.pinKey });
      return { ok: true as const, pin };
    } catch (error) {
      return {
        ok: false as const,
        code: "pin_failed" as const,
        report: error instanceof Error ? error.message : "Could not pin card.",
      };
    }
  };

  bb.agents.registerTool({
    name: "page_pin",
    description: "Pin, update, unpin, or list sticky openui-lang cards above this thread's timeline (up to 5 per thread). Validates UI with page_check before pinning.",
    instructions: PIN_INSTRUCTIONS,
    presentation: {
      label: { pending: "Updating pinned card", completed: "Updated pinned card" },
      icon: { glyph: "Pin" },
    },
    parameters: pinParamsSchema,
    async execute({ action, pinKey, title, code, language }, ctx) {
      if (action === "list") {
        const pins = live().listPins(ctx.threadId).map((pin) => ({
          pinKey: pin.pinKey,
          title: pin.title,
          language: pin.language,
          pinnedBy: pin.pinnedBy,
          updatedAt: pin.updatedAt,
        }));
        return JSON.stringify({ pins });
      }

      if (!pinKey) {
        return JSON.stringify({ outcome: "invalid", report: "pinKey is required for pin and unpin actions." });
      }

      if (action === "unpin") {
        return JSON.stringify({ ok: true, removed: unpinCard(ctx.threadId, pinKey) });
      }

      if (!title || !code) {
        return JSON.stringify({ outcome: "invalid", report: "title and code are required when pinning a card." });
      }

      const result = await pinValidCard({ threadId: ctx.threadId, pinKey, title, code, language });
      if (!result.ok) {
        return JSON.stringify({
          outcome: "invalid",
          report: result.report,
          ...(result.issues ? { issues: result.issues } : {}),
        });
      }
      return JSON.stringify({ outcome: "pinned", pin: result.pin });
    },
  });

  return {
    pin: cliCommand({
      summary: "Pin or update a live openui-lang card above this thread's timeline",
      positionals: [{ name: "path", required: true, description: "An OpenUI source file in the workspace, thread storage, or /tmp" }],
      options: {
        key: { type: "string", required: true, description: "Stable pin key (1–120 letters, digits, ., _, :, -)", placeholder: "KEY" },
        title: { type: "string", required: true, description: "Short chip title shown in the pinned header bar", placeholder: "TEXT" },
        language: { type: "enum", values: ["openui-lang", "openui"] as const, description: "Fence language (default: openui-lang)" },
        json: { type: "boolean", description: "Emit machine-readable JSON" },
      },
      async run({ positionals, options }, ctx) {
        const threadId = requireThread(ctx.threadId);
        const keyParsed = pinKeySchema.safeParse(options.key);
        if (!keyParsed.success) {
          throw new PluginCliError("Pin key must be 1–120 characters of letters, digits, ., _, :, or -.", { code: "invalid_input" });
        }
        const titleParsed = titleSchema.safeParse(options.title);
        if (!titleParsed.success) {
          throw new PluginCliError("Title must be 1–180 non-empty characters.", { code: "invalid_input" });
        }
        const file = ctx.cwd ? path.posix.resolve(ctx.cwd, positionals.path) : positionals.path;
        let raw: unknown;
        try {
          raw = await runTool(bb, { threadId, tool: "read_text", args: { path: file } });
        } catch (error) {
          throw new PluginCliError(error instanceof Error ? error.message : "Could not read OpenUI file.", { code: "invalid_input" });
        }
        const code = typeof raw === "string" ? raw : "";
        if (!code.trim()) {
          throw new PluginCliError("OpenUI file is empty.", { code: "invalid_input" });
        }
        if (code.length > MAX_SPEC_CHARS) {
          throw new PluginCliError(`OpenUI source exceeds the ${MAX_SPEC_CHARS} character limit.`, { code: "invalid_input" });
        }
        const result = await pinValidCard({
          threadId,
          pinKey: keyParsed.data,
          title: titleParsed.data,
          code,
          language: options.language ?? "openui-lang",
        });
        if (!result.ok) {
          throw new PluginCliError(result.report, { code: result.code });
        }
        return {
          exitCode: 0,
          stdout: options.json ? JSON.stringify(result.pin, null, 2) : `Pinned ${result.pin.pinKey}: ${result.pin.title}`,
        };
      },
    }),
    unpin: cliCommand({
      summary: "Remove a pinned card from this thread",
      positionals: [{ name: "key", required: true, description: "Pin key to remove" }],
      options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
      run({ positionals, options }, ctx) {
        const threadId = requireThread(ctx.threadId);
        const keyParsed = pinKeySchema.safeParse(positionals.key);
        if (!keyParsed.success) {
          throw new PluginCliError("Pin key must be 1–120 characters of letters, digits, ., _, :, or -.", { code: "invalid_input" });
        }
        const removed = unpinCard(threadId, keyParsed.data);
        return {
          exitCode: 0,
          stdout: options.json
            ? JSON.stringify({ ok: true, removed }, null, 2)
            : removed
              ? `Unpinned ${keyParsed.data}.`
              : `No pinned card named ${keyParsed.data}.`,
        };
      },
    }),
    pins: cliCommand({
      summary: "List pinned cards in this thread",
      options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
      run({ options }, ctx) {
        const threadId = requireThread(ctx.threadId);
        const pins = live().listPins(threadId);
        return {
          exitCode: 0,
          stdout: options.json
            ? JSON.stringify({ pins }, null, 2)
            : pins.map((pin) => `${pin.pinKey}  ${pin.title}  (${pin.pinnedBy})`).join("\n") || "No pinned cards.",
        };
      },
    }),
  };
}
