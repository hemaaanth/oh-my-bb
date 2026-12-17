import { createHash, randomUUID } from "node:crypto";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const scopeType = z.enum(["global", "project", "environment"]);
const itemType = z.enum(["context", "napkin", "papercut"]);
const contextKind = z.enum(["fact", "preference"]);
const contextTopic = z.enum(["design", "copy", "engineering", "workflow"]);
// Design and Copy are appended after the original five so the legacy category
// order (and therefore the injected section order) is unchanged.
const napkinCategory = z.enum([
  "Execution",
  "Validation",
  "Tooling",
  "Repository Conventions",
  "Domain Guardrails",
  "Design",
  "Copy",
]);
const DESIGN_COPY_TOPICS: ReadonlySet<z.infer<typeof contextTopic>> = new Set([
  "design",
  "copy",
]);
const DESIGN_COPY_CATEGORIES: ReadonlySet<z.infer<typeof napkinCategory>> =
  new Set(["Design", "Copy"]);
const severity = z.enum(["minor", "major", "blocker"]);
const SEVERITY_RANK = { minor: 1, major: 2, blocker: 3 } as const;
const importanceLevel = z.enum(["low", "normal", "high", "critical"]);
const IMPORTANCE_PRIORITY = { low: 25, normal: 50, high: 75, critical: 95 } as const;
const lifecycle = z.enum(["open", "resolved", "dismissed"]);
const safeKey = z.string().min(1).max(80).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);
const safeText = z.string().min(1).max(240).refine(isSafeText, {
  message: "Use one generalized line without paths, source excerpts, or secrets",
});
const agentSafeText = z.string().min(1).max(360).refine(isSafeText, {
  message: "Use one generalized line without file paths, source excerpts, or secrets",
});
const scopeRef = z.object({ type: scopeType, id: z.string().min(1).max(120) }).strict();

const scopeRecord = z.object({
  type: scopeType,
  id: z.string(),
  label: z.string(),
  parentId: z.string().nullable(),
});
const contextRecord = z.object({
  id: z.string(), logicalKey: z.string(), kind: contextKind, value: z.string(),
  priority: z.number().int(), updatedAt: z.number().int(),
  topic: contextTopic,
  // Audit metadata: surfaced in the dashboard only, never injected into instructions.
  sourceThreadId: z.string().nullable(), consentRef: z.string().nullable(),
  unconsented: z.boolean(),
});
const napkinRecord = z.object({
  id: z.string(), logicalKey: z.string(), category: napkinCategory,
  priority: z.number().int(), recurrence: z.number().int(), hitCount: z.number().int(),
  situation: z.string(), action: z.string(), updatedAt: z.number().int(),
  sourceThreadId: z.string().nullable(),
});
const papercutRecord = z.object({
  id: z.string(), fingerprint: z.string(), summary: z.string(), severity,
  prevention: z.string(), acceptanceCondition: z.string(), lifecycle,
  recurrence: z.number().int(), updatedAt: z.number().int(),
  sourceThreadId: z.string().nullable(),
});
const scopedContextRecord = contextRecord.extend({ scope: scopeRecord });
const scopedNapkinRecord = napkinRecord.extend({ scope: scopeRecord });
const scopedPapercutRecord = papercutRecord.extend({ scope: scopeRecord });

export const rpcContract = defineRpcContract({
  dashboard: {
    input: z.object({
      projectId: z.string().nullable(),
      threadId: z.string().nullable(),
      scope: scopeRef.nullable(),
    }).strict(),
    output: z.object({
      scopes: z.array(scopeRecord),
      selectedScope: scopeRecord.nullable(),
      currentEnvironmentId: z.string().nullable(),
      context: z.array(scopedContextRecord),
      napkins: z.array(scopedNapkinRecord),
      papercuts: z.array(scopedPapercutRecord),
    }),
  },
  saveContext: {
    input: z.object({
      scope: scopeRef, logicalKey: safeKey, kind: contextKind,
      value: safeText, priority: z.number().int().min(0).max(100),
      topic: contextTopic.default("engineering"),
      provenance: z.string().min(1).max(120).optional(),
      consentRef: z.string().min(1).max(240).optional(),
    }).strict(),
    output: contextRecord,
  },
  saveNapkin: {
    input: z.object({
      scope: scopeRef, logicalKey: safeKey, category: napkinCategory,
      situation: safeText, action: safeText,
      priority: z.number().int().min(0).max(100),
    }).strict(),
    output: napkinRecord,
  },
  savePapercut: {
    input: z.object({
      scope: scopeRef, fingerprint: safeKey, summary: safeText, severity,
      prevention: safeText, acceptanceCondition: safeText,
    }).strict(),
    output: papercutRecord,
  },
  markHit: {
    input: z.object({ id: z.string().uuid() }).strict(),
    output: napkinRecord,
  },
  updatePapercut: {
    input: z.object({ id: z.string().uuid(), lifecycle }).strict(),
    output: papercutRecord,
  },
  remove: {
    input: z.object({ type: itemType, id: z.string().uuid() }).strict(),
    output: z.object({ removed: z.boolean() }),
  },
});

type ScopeType = z.infer<typeof scopeType>;
type ScopeRef = z.infer<typeof scopeRef>;
type ToolContext = { threadId: string; projectId: string; signal: AbortSignal };
type Db = ReturnType<BbPluginApi["storage"]["database"]>;

type ContextRow = {
  id: string; logical_key: string; kind: "fact" | "preference"; value: string;
  priority: number; updated_at: number; topic: z.infer<typeof contextTopic>;
  source_thread_id: string | null; consent_ref: string | null;
};
type NapkinRow = {
  id: string; logical_key: string; category: z.infer<typeof napkinCategory>;
  priority: number; recurrence: number; hit_count: number; situation: string;
  action: string; updated_at: number; source_thread_id: string | null;
};
type PapercutRow = {
  id: string; fingerprint: string; summary: string; severity: z.infer<typeof severity>;
  prevention: string; acceptance_condition: string; lifecycle: z.infer<typeof lifecycle>;
  recurrence: number; updated_at: number; source_thread_id: string | null;
};
type ScopeRow = {
  scope_type: ScopeType; scope_id: string; label: string; parent_scope_id: string | null;
};

export default async function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [SCHEMA, RETIRED_IMPORT_SCHEMA, TOPIC_PROVENANCE_SCHEMA]);

  const settings = bb.settings.define({
    contextCharacterCap: {
      type: "select", label: "Active context character cap",
      options: ["1000", "2000", "4000", "6000"], default: "4000",
    },
    napkinsPerCategory: {
      type: "select", label: "Napkins per category",
      options: ["1", "3", "5"], default: "3",
    },
    designCopyReserve: {
      type: "select", label: "Design/copy context reserve (characters)",
      options: ["200", "400", "600"], default: "400",
    },
  });
  let currentSettings = await settings.get();
  settings.onChange((next) => { currentSettings = next; });

  rememberScope(db, { type: "global", id: "global" }, "Everywhere", null);

  const changed = () => bb.realtime.publish("changed", { at: Date.now() });
  const store = createStore(db, changed);

  bb.rpc.register(rpcContract, {
    dashboard: async ({ projectId, threadId, scope }) => {
      const thread = threadId ? await bb.sdk.threads.get({ threadId }) : null;
      const currentProjectId = projectId ?? thread?.projectId ?? null;
      const project = currentProjectId
        ? await bb.sdk.projects.get({ projectId: currentProjectId })
        : null;
      const projectScope = project ? projectScopeRef(project) : null;
      if (projectScope) rememberScope(db, projectScope, project!.name, null);
      if (thread?.environmentId) {
        rememberScope(
          db,
          { type: "environment", id: thread.environmentId },
          "This worktree",
          projectScope?.id ?? null,
        );
      }
      const scopes = listScopes(db, projectScope?.id ?? null);
      const selected = scope && scopes.some((item) => item.type === scope.type && item.id === scope.id)
        ? scope
        : projectScope;
      const selectedScope = selected
        ? scopes.find((item) => item.type === selected.type && item.id === selected.id) ?? null
        : null;
      const visibleScopes = selectedScope ? [selectedScope] : scopes;
      return {
        scopes,
        selectedScope,
        currentEnvironmentId: thread?.environmentId ?? null,
        context: visibleScopes
          .flatMap((visibleScope) => store.listContext(visibleScope).map((record) => ({ ...record, scope: visibleScope })))
          .sort((left, right) => right.priority - left.priority || right.updatedAt - left.updatedAt),
        napkins: visibleScopes
          .flatMap((visibleScope) => store.listNapkins(visibleScope).map((record) => ({ ...record, scope: visibleScope })))
          .sort((left, right) => right.priority - left.priority || right.recurrence - left.recurrence || right.hitCount - left.hitCount || right.updatedAt - left.updatedAt),
        papercuts: visibleScopes
          .flatMap((visibleScope) => store.listPapercuts(visibleScope).map((record) => ({ ...record, scope: visibleScope })))
          .sort((left, right) => SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity] || right.updatedAt - left.updatedAt),
      };
    },
    saveContext: ({ provenance, consentRef, ...input }) => store.saveContext({
      ...input,
      sourceThreadId: provenance ?? null,
      consentRef: consentRef ?? null,
    }),
    saveNapkin: (input) => store.saveNapkin({ ...input, sourceThreadId: null }),
    savePapercut: (input) => store.savePapercut({ ...input, sourceThreadId: null }),
    markHit: ({ id }) => store.markHit(id),
    updatePapercut: ({ id, lifecycle }) => store.updatePapercut(id, lifecycle),
    remove: ({ type, id }) => ({ removed: store.remove(type, id) }),
  });

  const targetScope = async (target: ScopeType, ctx: ToolContext): Promise<ScopeRef> => {
    if (target === "global") return { type: "global", id: "global" };
    if (target === "project") {
      return projectScopeRef(await bb.sdk.projects.get({ projectId: ctx.projectId, signal: ctx.signal }));
    }
    const thread = await bb.sdk.threads.get({ threadId: ctx.threadId, signal: ctx.signal });
    if (!thread.environmentId) throw new Error("This thread has no environment scope");
    return { type: "environment", id: thread.environmentId };
  };

  const activeScopesForContext = async (ctx: ToolContext): Promise<ScopeRef[]> => {
    const scopes: ScopeRef[] = [{ type: "global", id: "global" }];
    if (ctx.projectId) {
      scopes.push(projectScopeRef(await bb.sdk.projects.get({ projectId: ctx.projectId, signal: ctx.signal })));
    }
    if (ctx.threadId) {
      const thread = await bb.sdk.threads.get({ threadId: ctx.threadId, signal: ctx.signal }).catch(() => null);
      if (thread?.environmentId) scopes.push({ type: "environment", id: thread.environmentId });
    }
    return scopes;
  };

  bb.agents.registerTool({
    name: "clasi_search",
    description: "Search stored Context, Napkins, and Papercuts (including UUIDs) for the current project, environment, or global scope.",
    presentation: {
      label: {
        pending: "Searching Clasi memory",
        completed: "Searched Clasi memory",
      },
      icon: { glyph: "Search" },
    },
    parameters: z.object({
      query: z.string().max(200).optional(),
      type: z.enum(["all", "context", "napkin", "papercut"]).default("all"),
      scope: z.enum(["all", "global", "project", "environment"]).default("all"),
      lifecycle: z.enum(["open", "resolved", "dismissed", "all"]).default("open"),
      limit: z.number().int().min(1).max(25).default(10),
    }).strict(),
    async execute(input, ctx) {
      const allScopes = await activeScopesForContext(ctx);
      const targetScopes = input.scope === "all"
        ? allScopes
        : allScopes.filter((s) => s.type === input.scope);
      const results = searchStore(db, targetScopes, input);
      return JSON.stringify({
        query: input.query ?? "",
        scopesSearched: targetScopes.map((s) => s.type),
        count: results.length,
        results,
      });
    },
  });
  bb.agents.registerTool({
    name: "clasi_remember_context",
    description: "Remember one durable generalized fact or preference at global, project, or environment scope. Prefer importance (low|normal|high|critical).",
    instructions: PRIVACY_INSTRUCTIONS,
    presentation: {
      label: {
        pending: "Remembering context",
        completed: "Remembered context",
      },
      icon: { glyph: "Brain" },
    },
    parameters: z.object({
      scope: scopeType, logicalKey: safeKey, kind: contextKind, value: agentSafeText,
      importance: importanceLevel.optional(),
      priority: z.number().int().min(0).max(100).optional(),
      topic: contextTopic.default("engineering"),
    }).strict(),
    async execute(input, ctx) {
      const scope = await targetScope(input.scope, ctx);
      const priority = resolveAgentPriority(input.importance, input.priority);
      const record = store.saveContext({
        scope,
        logicalKey: input.logicalKey,
        kind: input.kind,
        value: input.value,
        priority,
        topic: input.topic,
        sourceThreadId: ctx.threadId,
        consentRef: null,
      });
      return JSON.stringify({ status: "saved", record });
    },
  });
  bb.agents.registerTool({
    name: "clasi_remember_napkin",
    description: "Create or reinforce a short reusable working lesson. Prefer project scope unless cross-repo, and use importance (low|normal|high|critical).",
    instructions: PRIVACY_INSTRUCTIONS,
    presentation: {
      label: {
        pending: "Saving working lesson",
        completed: "Saved working lesson",
      },
      icon: { glyph: "FileText" },
    },
    parameters: z.object({
      scope: scopeType, logicalKey: safeKey, category: napkinCategory,
      situation: agentSafeText, action: agentSafeText,
      importance: importanceLevel.optional(),
      priority: z.number().int().min(0).max(100).optional(),
    }).strict(),
    async execute(input, ctx) {
      const scope = await targetScope(input.scope, ctx);
      const priority = resolveAgentPriority(input.importance, input.priority);
      const existingInScope = store.listNapkins(scope);
      const similarExisting = findSimilarNapkins(
        existingInScope,
        `${input.logicalKey} ${input.situation} ${input.action}`,
        input.logicalKey,
      );
      const record = store.saveNapkin({
        scope,
        logicalKey: input.logicalKey,
        category: input.category,
        situation: input.situation,
        action: input.action,
        priority,
        sourceThreadId: ctx.threadId,
      });
      return JSON.stringify({
        status: "saved",
        record,
        ...(similarExisting.length ? {
          similarExisting,
          hint: "Similar lessons already exist in this scope. Reuse an existing logicalKey next time to reinforce instead of duplicating.",
        } : {}),
      });
    },
  });
  bb.agents.registerTool({
    name: "clasi_mark_napkin_hit",
    description: "Record that an injected napkin from a previous session materially helped the current task.",
    presentation: {
      label: {
        pending: "Recording lesson use",
        completed: "Recorded lesson use",
      },
      icon: { glyph: "CircleCheck" },
      suppress: true,
    },
    parameters: z.object({ id: z.string().uuid() }).strict(),
    execute({ id }, ctx) {
      const existing = getNapkin(db, id);
      if (existing.sourceThreadId && existing.sourceThreadId === ctx.threadId) {
        return JSON.stringify({
          status: "ignored",
          reason: "Napkin was created in this same thread; hits only count cross-session reuse.",
          record: existing,
        });
      }
      return JSON.stringify({ status: "updated", record: store.markHit(id) });
    },
  });
  bb.agents.registerTool({
    name: "clasi_capture_papercut",
    description: "Capture or reinforce unresolved, fixable workflow friction without interrupting the task.",
    instructions: PRIVACY_INSTRUCTIONS,
    presentation: {
      label: {
        pending: "Capturing workflow papercut",
        completed: "Captured workflow papercut",
      },
      icon: { glyph: "Bug" },
    },
    parameters: z.object({
      scope: scopeType, fingerprint: safeKey, summary: agentSafeText, severity,
      prevention: agentSafeText, acceptanceCondition: agentSafeText,
    }).strict(),
    async execute(input, ctx) {
      const scope = await targetScope(input.scope, ctx);
      const existingOpen = store.listPapercuts(scope).filter((p) => p.lifecycle === "open");
      const similarExisting = findSimilarPapercuts(
        existingOpen,
        `${input.fingerprint} ${input.summary} ${input.prevention}`,
        input.fingerprint,
      );
      const record = store.savePapercut({
        ...input,
        scope,
        sourceThreadId: ctx.threadId,
      });
      return JSON.stringify({
        status: "saved",
        record,
        ...(similarExisting.length ? {
          similarExisting,
          hint: "Similar open papercuts already exist in this scope. Reuse an existing fingerprint to reinforce instead of duplicating.",
        } : {}),
      });
    },
  });
  bb.agents.registerTool({
    name: "clasi_update_papercut",
    description: "Resolve, dismiss, or reopen a known papercut. Use clasi_search(type='papercut') to find its UUID.",
    presentation: {
      label: {
        pending: "Updating workflow papercut",
        completed: "Updated workflow papercut",
      },
      icon: { glyph: "CircleCheck" },
    },
    parameters: z.object({ id: z.string().uuid(), lifecycle }).strict(),
    execute({ id, lifecycle }) {
      return JSON.stringify({ status: "updated", record: store.updatePapercut(id, lifecycle) });
    },
  });

  bb.agents.configure((context) => {
    const projectScope = context.project ? projectScopeRef(context.project) : null;
    if (projectScope && context.project) {
      rememberScope(db, projectScope, context.project.name, null);
    }
    const scopes: ScopeRef[] = [
      { type: "global", id: "global" },
      ...(projectScope ? [projectScope] : []),
    ];
    if (context.environment) {
      const environmentScope: ScopeRef = { type: "environment", id: context.environment.id };
      rememberScope(
        db,
        environmentScope,
        context.environment.name ?? context.environment.branchName ?? context.environment.id,
        projectScope?.id ?? null,
      );
      scopes.push(environmentScope);
    }
    return {
      tools: [
        "clasi_search",
        "clasi_remember_context",
        "clasi_remember_napkin",
        "clasi_mark_napkin_hit",
        "clasi_capture_papercut",
        "clasi_update_papercut",
      ],
      skills: ["clasi"],
      instructions: buildActiveView(
        db,
        scopes,
        Number(currentSettings.contextCharacterCap),
        Number(currentSettings.napkinsPerCategory),
        Number(currentSettings.designCopyReserve),
        context.thread.title,
      ),
    };
  });

  bb.cli.register({
    name: "clasi",
    summary: "Inspect and manage scoped Context, Napkins, and Papercuts",
    commands: [
      { name: "status", summary: "Show record counts", usage: "bb clasi status" },
      { name: "list", summary: "List one scope", usage: "bb clasi list [global|project:<id>|environment:<id>]" },
      { name: "remove", summary: "Delete a record", usage: "bb clasi remove <context|napkin|papercut> <uuid> --confirm" },
      { name: "prune", summary: "Remove stale unused napkins", usage: "bb clasi prune [--days 60] [--confirm]" },
    ],
    async run(argv, ctx) {
      const command = argv[0] ?? "status";
      if (command === "status") return { exitCode: 0, stdout: `${JSON.stringify(store.status(), null, 2)}\n` };
      if (command === "list") {
        const scope = await cliScope(argv[1] ?? "global", ctx.projectId, ctx.threadId, bb);
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({
            scope,
            context: store.listContext(scope),
            napkins: store.listNapkins(scope),
            papercuts: store.listPapercuts(scope),
          }, null, 2)}\n`,
        };
      }
      if (command === "remove") {
        const parsedType = itemType.safeParse(argv[1]);
        const id = z.string().uuid().safeParse(argv[2]);
        if (!parsedType.success || !id.success || !argv.includes("--confirm")) {
          return { exitCode: 2, stderr: "usage: bb clasi remove <context|napkin|papercut> <uuid> --confirm\n" };
        }
        return { exitCode: 0, stdout: `${JSON.stringify({ removed: store.remove(parsedType.data, id.data) })}\n` };
      }
      if (command === "prune") {
        const daysIndex = argv.indexOf("--days");
        const days = daysIndex >= 0 ? Number(argv[daysIndex + 1]) : 60;
        if (!Number.isFinite(days) || days < 1) {
          return { exitCode: 2, stderr: "usage: bb clasi prune [--days <positive-number>] [--confirm]\n" };
        }
        const cutoff = Date.now() - Math.floor(days * 86_400_000);
        const confirmed = argv.includes("--confirm");
        const staleCount = (db.prepare(`
          SELECT count(*) AS count FROM napkins
          WHERE hit_count = 0 AND recurrence = 1 AND updated_at < ?
        `).get(cutoff) as { count: number }).count;
        if (!confirmed) {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify({ dryRun: true, days, staleNapkins: staleCount, hint: "Re-run with --confirm to delete stale unused napkins." }, null, 2)}\n`,
          };
        }
        const deleted = db.prepare(`
          DELETE FROM napkins WHERE hit_count = 0 AND recurrence = 1 AND updated_at < ?
        `).run(cutoff).changes;
        if (deleted > 0) changed();
        return { exitCode: 0, stdout: `${JSON.stringify({ dryRun: false, days, deleted }, null, 2)}\n` };
      }
      return { exitCode: 2, stderr: "usage: bb clasi <status|list|remove|prune>\n" };
    },
  });

  bb.log.info("loaded scoped Context, Napkins, and Papercuts");
}

function createStore(db: Db, changed: () => void) {
  const listContext = (scope: ScopeRef) => db.prepare(`
    SELECT id, logical_key, kind, value, priority, updated_at, topic, source_thread_id, consent_ref
    FROM contexts WHERE scope_type = ? AND scope_id = ?
    ORDER BY priority DESC, updated_at DESC
  `).all(scope.type, scope.id).map((row) => mapContext(row as ContextRow));
  const listNapkins = (scope: ScopeRef) => db.prepare(`
    SELECT id, logical_key, category, priority, recurrence, hit_count, situation, action, updated_at, source_thread_id
    FROM napkins WHERE scope_type = ? AND scope_id = ?
    ORDER BY priority DESC, recurrence DESC, hit_count DESC, updated_at DESC
  `).all(scope.type, scope.id).map((row) => mapNapkin(row as NapkinRow));
  const listPapercuts = (scope: ScopeRef) => db.prepare(`
    SELECT id, fingerprint, summary, severity, prevention, acceptance_condition, lifecycle, recurrence, updated_at, source_thread_id
    FROM papercuts WHERE scope_type = ? AND scope_id = ?
    ORDER BY CASE severity WHEN 'blocker' THEN 3 WHEN 'major' THEN 2 ELSE 1 END DESC, updated_at DESC
  `).all(scope.type, scope.id).map((row) => mapPapercut(row as PapercutRow));

  return {
    listContext,
    listNapkins,
    listPapercuts,
    saveContext(input: {
      scope: ScopeRef; logicalKey: string; kind: "fact" | "preference";
      value: string; priority: number; topic: z.infer<typeof contextTopic>;
      sourceThreadId: string | null; consentRef: string | null;
    }) {
      const now = Date.now();
      const existing = db.prepare(`SELECT id FROM contexts WHERE scope_type = ? AND scope_id = ? AND logical_key = ?`)
        .get(input.scope.type, input.scope.id, input.logicalKey) as { id: string } | undefined;
      const id = existing?.id ?? randomUUID();
      db.prepare(`
        INSERT INTO contexts (id, scope_type, scope_id, logical_key, kind, value, priority, topic, source_thread_id, consent_ref, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope_type, scope_id, logical_key) DO UPDATE SET
          kind = excluded.kind, value = excluded.value, priority = excluded.priority,
          topic = excluded.topic, source_thread_id = excluded.source_thread_id,
          consent_ref = excluded.consent_ref, updated_at = excluded.updated_at
      `).run(
        id, input.scope.type, input.scope.id, input.logicalKey, input.kind, input.value,
        input.priority, input.topic, input.sourceThreadId, input.consentRef, now, now,
      );
      changed();
      return mapContext(db.prepare(`
        SELECT id, logical_key, kind, value, priority, updated_at, topic, source_thread_id, consent_ref
        FROM contexts WHERE id = ?
      `).get(id) as ContextRow);
    },
    saveNapkin(input: {
      scope: ScopeRef; logicalKey: string; category: z.infer<typeof napkinCategory>;
      situation: string; action: string; priority: number; sourceThreadId: string | null;
    }) {
      const now = Date.now();
      const existing = db.prepare(`SELECT id FROM napkins WHERE scope_type = ? AND scope_id = ? AND logical_key = ?`)
        .get(input.scope.type, input.scope.id, input.logicalKey) as { id: string } | undefined;
      const id = existing?.id ?? randomUUID();
      db.prepare(`
        INSERT INTO napkins (id, scope_type, scope_id, logical_key, category, priority, recurrence, hit_count, situation, action, source_thread_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?)
        ON CONFLICT(scope_type, scope_id, logical_key) DO UPDATE SET
          category = excluded.category, priority = excluded.priority,
          recurrence = napkins.recurrence + 1, situation = excluded.situation,
          action = excluded.action, source_thread_id = excluded.source_thread_id,
          updated_at = excluded.updated_at
      `).run(id, input.scope.type, input.scope.id, input.logicalKey, input.category, input.priority, input.situation, input.action, input.sourceThreadId, now, now);
      changed();
      return getNapkin(db, id);
    },
    savePapercut(input: {
      scope: ScopeRef; fingerprint: string; summary: string; severity: z.infer<typeof severity>;
      prevention: string; acceptanceCondition: string; sourceThreadId: string | null;
    }) {
      const now = Date.now();
      const existing = db.prepare(`
        SELECT id FROM papercuts
        WHERE scope_type = ? AND scope_id = ? AND fingerprint = ? AND lifecycle = 'open'
      `).get(input.scope.type, input.scope.id, input.fingerprint) as { id: string } | undefined;
      if (existing) {
        db.prepare(`
          UPDATE papercuts SET recurrence = recurrence + 1, summary = ?, severity = ?,
            prevention = ?, acceptance_condition = ?, source_thread_id = ?, updated_at = ? WHERE id = ?
        `).run(input.summary, input.severity, input.prevention, input.acceptanceCondition, input.sourceThreadId, now, existing.id);
        changed();
        return getPapercut(db, existing.id);
      }
      const id = randomUUID();
      db.prepare(`
        INSERT INTO papercuts
          (id, scope_type, scope_id, fingerprint, summary, severity, prevention, acceptance_condition, lifecycle, recurrence, source_thread_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, ?)
      `).run(id, input.scope.type, input.scope.id, input.fingerprint, input.summary, input.severity, input.prevention, input.acceptanceCondition, input.sourceThreadId, now, now);
      changed();
      return getPapercut(db, id);
    },
    markHit(id: string) {
      const result = db.prepare(`UPDATE napkins SET hit_count = hit_count + 1, updated_at = ? WHERE id = ?`).run(Date.now(), id);
      if (result.changes === 0) throw new Error("Napkin not found");
      changed();
      return getNapkin(db, id);
    },
    updatePapercut(id: string, next: z.infer<typeof lifecycle>) {
      const result = db.prepare(`UPDATE papercuts SET lifecycle = ?, updated_at = ? WHERE id = ?`).run(next, Date.now(), id);
      if (result.changes === 0) throw new Error("Papercut not found");
      changed();
      return getPapercut(db, id);
    },
    remove(type: z.infer<typeof itemType>, id: string) {
      const table = type === "context" ? "contexts" : type === "napkin" ? "napkins" : "papercuts";
      const removed = db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id).changes > 0;
      if (removed) changed();
      return removed;
    },
    status() {
      const count = (table: string) => (db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number }).count;
      return { context: count("contexts"), napkins: count("napkins"), papercuts: count("papercuts") };
    },
  };
}

export function buildActiveView(
  db: Db,
  scopes: ScopeRef[],
  cap = 4000,
  perCategory = 3,
  designCopyReserve = 400,
  threadTitle: string | null = null,
): string {
  const placeholders = scopes.map(() => "(?, ?)").join(", ");
  const args = scopes.flatMap((scope) => [scope.type, scope.id]);
  const precedence = new Map(scopes.map((scope, index) => [`${scope.type}:${scope.id}`, index]));
  const scopeRank = (row: { scope_type: ScopeType; scope_id: string }) =>
    precedence.get(`${row.scope_type}:${row.scope_id}`) ?? -1;

  // Audit columns (source_thread_id, consent_ref) are intentionally never selected here:
  // provenance and consent metadata must never reach injected instructions.
  const contextRows = db.prepare(`
    SELECT scope_type, scope_id, id, logical_key, kind, value, priority, topic, updated_at
    FROM contexts WHERE (scope_type, scope_id) IN (${placeholders})
  `).all(...args) as Array<ContextRow & { scope_type: ScopeType; scope_id: string }>;
  const napkinRows = db.prepare(`
    SELECT scope_type, scope_id, id, logical_key, category, priority, recurrence, hit_count, situation, action, updated_at
    FROM napkins WHERE (scope_type, scope_id) IN (${placeholders})
  `).all(...args) as Array<NapkinRow & { scope_type: ScopeType; scope_id: string }>;
  const papercutRows = db.prepare(`
    SELECT severity FROM papercuts WHERE lifecycle = 'open' AND (scope_type, scope_id) IN (${placeholders})
  `).all(...args) as Array<{ severity: z.infer<typeof severity> }>;

  const chooseSpecific = <T extends { scope_type: ScopeType; scope_id: string; logical_key: string }>(rows: T[]) => {
    const selected = new Map<string, T>();
    for (const row of rows.sort((a, b) => scopeRank(a) - scopeRank(b))) {
      selected.set(row.logical_key, row);
    }
    return [...selected.values()];
  };
  const allContexts = chooseSpecific(contextRows);
  const allNapkins = chooseSpecific(napkinRows);
  const contexts = allContexts.filter((row) => !DESIGN_COPY_TOPICS.has(row.topic));
  const designCopyContexts = allContexts
    .filter((row) => DESIGN_COPY_TOPICS.has(row.topic))
    .sort((a, b) => scopeRank(b) - scopeRank(a) || b.priority - a.priority || b.updated_at - a.updated_at);
  const napkins = allNapkins.filter((row) => !DESIGN_COPY_CATEGORIES.has(row.category));
  const designCopyNapkins = allNapkins.filter((row) => DESIGN_COPY_CATEGORIES.has(row.category));
  const hasDesignCopy = designCopyContexts.length > 0 || designCopyNapkins.length > 0;
  const effectiveCap = hasDesignCopy ? Math.max(0, cap - designCopyReserve) : cap;
  const counts = { minor: 0, major: 0, blocker: 0 };
  for (const row of papercutRows) counts[row.severity] += 1;

  const sections = [
    "# Clasi active context",
    "Current user instructions and repository state remain authoritative.",
    `Open papercuts: ${counts.blocker} blocker, ${counts.major} major, ${counts.minor} minor. Use clasi_search to look up past lessons or open papercut UUIDs.`,
    "Before completing non-trivial work, evaluate whether a generalized fact, preference, reusable lesson, or recurring fixable friction emerged. If yes, use the matching Clasi tool once; otherwise retain nothing.",
  ];
  const header = `${sections.join("\n")}\n`;
  const bodyBudget = Math.max(0, effectiveCap - header.length);

  // Split Context into project/environment vs global so global rules can never starve project rules.
  const scopedContextLines = contexts
    .filter((row) => row.scope_type !== "global")
    .sort((a, b) => scopeRank(b) - scopeRank(a) || b.priority - a.priority || b.updated_at - a.updated_at)
    .map((row) => `- [${row.scope_type}] ${row.logical_key}: ${row.value}`);
  const globalContextLines = contexts
    .filter((row) => row.scope_type === "global")
    .sort((a, b) => b.priority - a.priority || b.updated_at - a.updated_at)
    .map((row) => `- [${row.scope_type}] ${row.logical_key}: ${row.value}`);

  // Build Napkin lines: task-matched lessons first (when threadTitle is available),
  // then category sections sorted by scope specificity -> priority -> hits -> recurrence.
  const napkinLines: string[] = [];
  const usedNapkinIds = new Set<string>();
  const titleTokens = threadTitle ? tokenize(threadTitle) : new Set<string>();
  if (titleTokens.size > 0 && napkins.length > 0) {
    const matched = napkins
      .map((row) => ({
        row,
        score: scoreQueryMatch(titleTokens, `${row.logical_key} ${row.category} ${row.situation} ${row.action}`),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) =>
        b.score - a.score
        || scopeRank(b.row) - scopeRank(a.row)
        || b.row.priority - a.row.priority
        || b.row.hit_count - a.row.hit_count
        || b.row.recurrence - a.row.recurrence
        || b.row.updated_at - a.row.updated_at)
      .slice(0, Math.max(perCategory, 4));
    if (matched.length > 0) {
      napkinLines.push("\n## Napkin: Relevant to this thread");
      for (const { row } of matched) {
        usedNapkinIds.add(row.id);
        napkinLines.push(`- [${row.id}] (${row.scope_type}) When ${row.situation}; do ${row.action}`);
      }
    }
  }
  const sortNapkins = <T extends NapkinRow & { scope_type: ScopeType; scope_id: string }>(rows: T[]) =>
    rows.sort((a, b) =>
      scopeRank(b) - scopeRank(a)
      || b.priority - a.priority
      || b.hit_count - a.hit_count
      || b.recurrence - a.recurrence
      || b.updated_at - a.updated_at);
  const remainingNapkins = napkins.filter((row) => !usedNapkinIds.has(row.id));
  for (const category of napkinCategory.options) {
    if (DESIGN_COPY_CATEGORIES.has(category)) continue;
    const selected = sortNapkins(remainingNapkins.filter((row) => row.category === category)).slice(0, perCategory);
    if (!selected.length) continue;
    napkinLines.push(`\n## Napkin: ${category}`);
    for (const row of selected) {
      napkinLines.push(`- [${row.id}] When ${row.situation}; do ${row.action}`);
    }
  }

  // Allocate bodyBudget across 3 dedicated boxes (Project Context 30%, Global Context 30%, Napkins 40%)
  // with rollover so unused space in one box flows to the others.
  const boxes = [
    { key: "projectCtx", weight: 0.30, header: "\n## Project context", lines: scopedContextLines },
    { key: "globalCtx", weight: 0.30, header: "\n## Context", lines: globalContextLines },
    { key: "napkins", weight: 0.40, header: "", lines: napkinLines },
  ];
  const activeBoxes = boxes.filter((box) => box.lines.length > 0);
  const totalWeight = activeBoxes.reduce((sum, box) => sum + box.weight, 0);
  const renderedByKey = new Map<string, string>();
  let remainingBudget = bodyBudget;

  // First pass: give each active box its reserved share.
  const shares = new Map<string, number>();
  for (const box of activeBoxes) {
    shares.set(box.key, Math.floor((bodyBudget * box.weight) / totalWeight));
  }
  const takenLines = new Map<string, string[]>();
  const remainingLines = new Map<string, string[]>();
  for (const box of activeBoxes) {
    const share = shares.get(box.key) ?? 0;
    const { taken, rest, used } = takeLinesWithinBudget(box.header, box.lines, share);
    takenLines.set(box.key, taken);
    remainingLines.set(box.key, rest);
    remainingBudget -= used;
  }

  // Second pass: roll unused budget into Project Context -> Napkins -> Global Context.
  for (const key of ["projectCtx", "napkins", "globalCtx"]) {
    if (remainingBudget <= 0) break;
    const rest = remainingLines.get(key);
    if (!rest || rest.length === 0) continue;
    const box = boxes.find((b) => b.key === key)!;
    const alreadyHasHeader = (takenLines.get(key)?.length ?? 0) > 0;
    const { taken, used } = takeLinesWithinBudget(alreadyHasHeader ? "" : box.header, rest, remainingBudget);
    if (taken.length > 0) {
      takenLines.set(key, [...(takenLines.get(key) ?? []), ...taken]);
      remainingBudget -= used;
    }
  }

  for (const box of activeBoxes) {
    const taken = takenLines.get(box.key) ?? [];
    if (taken.length === 0) continue;
    const prefix = box.header ? `${box.header}\n` : "";
    renderedByKey.set(box.key, `${prefix}${taken.join("\n")}\n`);
  }

  let result = header;
  for (const key of ["projectCtx", "globalCtx", "napkins"]) {
    const chunk = renderedByKey.get(key);
    if (chunk) result += chunk;
  }

  if (hasDesignCopy) {
    const designCopyContextLines: string[] = [];
    for (const topic of ["design", "copy"] as const) {
      const rows = designCopyContexts.filter((row) => row.topic === topic);
      if (!rows.length) continue;
      designCopyContextLines.push(`\n## ${topic === "design" ? "Design" : "Copy"} context`);
      for (const row of rows) designCopyContextLines.push(`- [${row.scope_type}] ${row.logical_key}: ${row.value}`);
    }
    const designCopyNapkinLines: string[] = [];
    for (const cat of ["Design", "Copy"] as const) {
      const selected = sortNapkins(designCopyNapkins.filter((row) => row.category === cat)).slice(0, perCategory);
      if (!selected.length) continue;
      designCopyNapkinLines.push(`\n## Napkin: ${cat}`);
      for (const row of selected) designCopyNapkinLines.push(`- [${row.id}] When ${row.situation}; do ${row.action}`);
    }
    const dcLines = [...designCopyContextLines, ...designCopyNapkinLines];
    let remaining = designCopyReserve;
    for (const line of dcLines) {
      if (line.length + 1 > remaining) break;
      result += `${line}\n`;
      remaining -= line.length + 1;
    }
  }
  return result;
}

function takeLinesWithinBudget(header: string, lines: string[], budget: number) {
  const taken: string[] = [];
  let used = 0;
  const headerCost = header ? header.length + 1 : 0;
  let index = 0;
  for (; index < lines.length; index += 1) {
    const line = lines[index]!;
    const cost = (taken.length === 0 ? headerCost : 0) + line.length + 1;
    if (used + cost > budget) break;
    used += cost;
    taken.push(line);
  }
  return { taken, rest: lines.slice(index), used };
}

function resolveAgentPriority(
  importance?: z.infer<typeof importanceLevel>,
  priority?: number,
): number {
  if (importance) return IMPORTANCE_PRIORITY[importance];
  if (priority === undefined) return 50;
  // Normalize common 1-10 scale mistakes to 10-100 on agent tool calls.
  if (priority >= 1 && priority <= 10) return priority * 10;
  return priority;
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "when", "then", "into",
  "only", "your", "have", "must", "does", "will", "should", "instead", "without",
  "using", "check", "make", "sure", "before", "after", "about", "there", "their",
  "what", "which", "where", "while", "task", "work",
]);

function tokenize(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  const tokens = new Set<string>();
  for (const word of matches) {
    if (!STOPWORDS.has(word)) tokens.add(word);
  }
  return tokens;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function scoreQueryMatch(queryTokens: Set<string>, text: string): number {
  if (queryTokens.size === 0) return 0;
  const textTokens = tokenize(text);
  let hits = 0;
  for (const token of queryTokens) {
    if (textTokens.has(token)) hits += 1;
  }
  return hits;
}

function findSimilarNapkins(
  rows: Array<{ id: string; logicalKey: string; situation: string; action: string }>,
  candidateText: string,
  excludeKey: string,
) {
  const candidateTokens = tokenize(candidateText);
  return rows
    .filter((row) => row.logicalKey !== excludeKey)
    .map((row) => ({
      id: row.id,
      logicalKey: row.logicalKey,
      situation: row.situation,
      similarity: Math.round(jaccard(candidateTokens, tokenize(`${row.logicalKey} ${row.situation} ${row.action}`)) * 100) / 100,
    }))
    .filter((item) => item.similarity >= 0.35)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);
}

function findSimilarPapercuts(
  rows: Array<{ id: string; fingerprint: string; summary: string; prevention: string }>,
  candidateText: string,
  excludeFingerprint: string,
) {
  const candidateTokens = tokenize(candidateText);
  return rows
    .filter((row) => row.fingerprint !== excludeFingerprint)
    .map((row) => ({
      id: row.id,
      fingerprint: row.fingerprint,
      summary: row.summary,
      similarity: Math.round(jaccard(candidateTokens, tokenize(`${row.fingerprint} ${row.summary} ${row.prevention}`)) * 100) / 100,
    }))
    .filter((item) => item.similarity >= 0.35)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);
}

function searchStore(
  db: Db,
  scopes: ScopeRef[],
  input: {
    query?: string;
    type: "all" | "context" | "napkin" | "papercut";
    lifecycle: "open" | "resolved" | "dismissed" | "all";
    limit: number;
  },
) {
  if (scopes.length === 0) return [];
  const placeholders = scopes.map(() => "(?, ?)").join(", ");
  const args = scopes.flatMap((scope) => [scope.type, scope.id]);
  const precedence = new Map(scopes.map((scope, index) => [`${scope.type}:${scope.id}`, index]));
  const queryText = (input.query ?? "").trim().toLowerCase();
  const queryTokens = queryText ? tokenize(queryText) : new Set<string>();
  const matches: Array<{ score: number; scopeRank: number; tieBreak: number; record: Record<string, unknown> }> = [];

  if (input.type === "all" || input.type === "context") {
    const rows = db.prepare(`
      SELECT scope_type, scope_id, id, logical_key, kind, value, priority, topic, updated_at
      FROM contexts WHERE (scope_type, scope_id) IN (${placeholders})
    `).all(...args) as Array<ContextRow & { scope_type: ScopeType; scope_id: string }>;
    for (const row of rows) {
      const hay = `${row.logical_key} ${row.topic} ${row.value}`;
      const score = queryText
        ? scoreQueryMatch(queryTokens, hay) + (hay.toLowerCase().includes(queryText) ? 2 : 0)
        : 1;
      if (queryText && score === 0) continue;
      matches.push({
        score,
        scopeRank: precedence.get(`${row.scope_type}:${row.scope_id}`) ?? 0,
        tieBreak: row.priority * 1000 + Math.floor(row.updated_at / 1_000_000),
        record: {
          type: "context",
          id: row.id,
          scope: row.scope_type,
          logicalKey: row.logical_key,
          kind: row.kind,
          topic: row.topic,
          priority: row.priority,
          value: row.value,
        },
      });
    }
  }

  if (input.type === "all" || input.type === "napkin") {
    const rows = db.prepare(`
      SELECT scope_type, scope_id, id, logical_key, category, priority, recurrence, hit_count, situation, action, updated_at
      FROM napkins WHERE (scope_type, scope_id) IN (${placeholders})
    `).all(...args) as Array<NapkinRow & { scope_type: ScopeType; scope_id: string }>;
    for (const row of rows) {
      const hay = `${row.logical_key} ${row.category} ${row.situation} ${row.action}`;
      const score = queryText
        ? scoreQueryMatch(queryTokens, hay) + (hay.toLowerCase().includes(queryText) ? 2 : 0)
        : 1;
      if (queryText && score === 0) continue;
      matches.push({
        score,
        scopeRank: precedence.get(`${row.scope_type}:${row.scope_id}`) ?? 0,
        tieBreak: row.priority * 1000 + row.hit_count * 200 + row.recurrence * 100,
        record: {
          type: "napkin",
          id: row.id,
          scope: row.scope_type,
          logicalKey: row.logical_key,
          category: row.category,
          priority: row.priority,
          recurrence: row.recurrence,
          hitCount: row.hit_count,
          situation: row.situation,
          action: row.action,
        },
      });
    }
  }

  if (input.type === "all" || input.type === "papercut") {
    const lifecycleFilter = input.lifecycle === "all" ? "" : "AND lifecycle = ?";
    const pcArgs = input.lifecycle === "all" ? args : [...args, input.lifecycle];
    const rows = db.prepare(`
      SELECT scope_type, scope_id, id, fingerprint, summary, severity, prevention, acceptance_condition, lifecycle, recurrence, updated_at
      FROM papercuts WHERE (scope_type, scope_id) IN (${placeholders}) ${lifecycleFilter}
    `).all(...pcArgs) as Array<PapercutRow & { scope_type: ScopeType; scope_id: string }>;
    for (const row of rows) {
      const hay = `${row.fingerprint} ${row.summary} ${row.prevention} ${row.acceptance_condition}`;
      const score = queryText
        ? scoreQueryMatch(queryTokens, hay) + (hay.toLowerCase().includes(queryText) ? 2 : 0)
        : 1;
      if (queryText && score === 0) continue;
      matches.push({
        score,
        scopeRank: precedence.get(`${row.scope_type}:${row.scope_id}`) ?? 0,
        tieBreak: SEVERITY_RANK[row.severity] * 10_000 + row.recurrence * 100,
        record: {
          type: "papercut",
          id: row.id,
          scope: row.scope_type,
          fingerprint: row.fingerprint,
          severity: row.severity,
          lifecycle: row.lifecycle,
          recurrence: row.recurrence,
          summary: row.summary,
          prevention: row.prevention,
          acceptanceCondition: row.acceptance_condition,
        },
      });
    }
  }

  return matches
    .sort((a, b) => b.score - a.score || b.scopeRank - a.scopeRank || b.tieBreak - a.tieBreak)
    .slice(0, input.limit)
    .map((item) => item.record);
}

function rememberScope(db: Db, scope: ScopeRef, label: string, parentId: string | null) {
  db.prepare(`
    INSERT INTO scopes (scope_type, scope_id, label, parent_scope_id, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(scope_type, scope_id) DO UPDATE SET
      label = excluded.label, parent_scope_id = excluded.parent_scope_id, updated_at = excluded.updated_at
  `).run(scope.type, scope.id, label, parentId, Date.now());
}

function ensureScope(db: Db, scope: ScopeRef, label: string, parentId: string | null) {
  db.prepare(`
    INSERT OR IGNORE INTO scopes (scope_type, scope_id, label, parent_scope_id, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(scope.type, scope.id, label, parentId, Date.now());
}

function listScopes(db: Db, projectId: string | null) {
  const rows = db.prepare(`
    SELECT scope_type, scope_id, label, parent_scope_id FROM scopes
    WHERE ? IS NULL OR scope_type = 'global' OR scope_id = ? OR parent_scope_id = ?
    ORDER BY CASE scope_type WHEN 'global' THEN 0 WHEN 'project' THEN 1 ELSE 2 END, label
  `).all(projectId, projectId, projectId) as ScopeRow[];
  return rows.map((row) => ({
    type: row.scope_type, id: row.scope_id, label: row.label, parentId: row.parent_scope_id,
  }));
}

function mapContext(row: ContextRow) {
  return {
    id: row.id, logicalKey: row.logical_key, kind: row.kind, value: row.value,
    priority: row.priority, updatedAt: row.updated_at, topic: row.topic,
    sourceThreadId: row.source_thread_id, consentRef: row.consent_ref,
    unconsented: DESIGN_COPY_TOPICS.has(row.topic) && !row.consent_ref,
  };
}
function mapNapkin(row: NapkinRow) {
  return {
    id: row.id, logicalKey: row.logical_key, category: row.category, priority: row.priority,
    recurrence: row.recurrence, hitCount: row.hit_count, situation: row.situation,
    action: row.action, updatedAt: row.updated_at, sourceThreadId: row.source_thread_id,
  };
}
function mapPapercut(row: PapercutRow) {
  return {
    id: row.id, fingerprint: row.fingerprint, summary: row.summary, severity: row.severity,
    prevention: row.prevention, acceptanceCondition: row.acceptance_condition,
    lifecycle: row.lifecycle, recurrence: row.recurrence, updatedAt: row.updated_at,
    sourceThreadId: row.source_thread_id,
  };
}

function getNapkin(db: Db, id: string) {
  const row = db.prepare(`
    SELECT id, logical_key, category, priority, recurrence, hit_count, situation, action, updated_at, source_thread_id
    FROM napkins WHERE id = ?
  `).get(id) as NapkinRow | undefined;
  if (!row) throw new Error("Napkin not found");
  return mapNapkin(row);
}
function getPapercut(db: Db, id: string) {
  const row = db.prepare(`
    SELECT id, fingerprint, summary, severity, prevention, acceptance_condition, lifecycle, recurrence, updated_at, source_thread_id
    FROM papercuts WHERE id = ?
  `).get(id) as PapercutRow | undefined;
  if (!row) throw new Error("Papercut not found");
  return mapPapercut(row);
}

async function cliScope(
  token: string,
  projectId: string | undefined,
  threadId: string | undefined,
  bb: BbPluginApi,
): Promise<ScopeRef> {
  if (token === "global") return { type: "global", id: "global" };
  if (token === "project" && projectId) {
    return projectScopeRef(await bb.sdk.projects.get({ projectId }));
  }
  if (token === "environment" && threadId) {
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.environmentId) return { type: "environment", id: thread.environmentId };
  }
  const match = /^(project|environment):(.+)$/.exec(token);
  if (match?.[1] === "project") {
    return projectScopeRef(await bb.sdk.projects.get({ projectId: match[2]! }));
  }
  if (match) return { type: "environment", id: match[2]! };
  throw new Error("Use global, project:<id>, or environment:<id>");
}

function projectScopeRef(project: { id: string; gitRemoteUrl: string | null }): ScopeRef {
  if (!project.gitRemoteUrl) return { type: "project", id: project.id };
  const canonical = canonicalGitRemote(project.gitRemoteUrl);
  const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 32);
  return { type: "project", id: `repo_${digest}` };
}

function canonicalGitRemote(remote: string): string {
  const trimmed = remote.trim().replace(/\.git\/?$/i, "");
  const scp = trimmed.includes("://") ? null : /^([^@]+@)?([^:]+):(.+)$/.exec(trimmed);
  const normalized = scp ? `ssh://${scp[1] ?? ""}${scp[2]}/${scp[3]}` : trimmed;
  try {
    const url = new URL(normalized);
    const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    return `${url.hostname.toLowerCase()}${url.port ? `:${url.port}` : ""}/${path}`;
  } catch {
    return normalized;
  }
}

function isSafeText(value: string) {
  if (/\r|\n/.test(value)) return false;
  if (/(?:^|\s)(?:\/[^\s/]+\/[^\s]+|[A-Za-z]:\\[^\s]+)/.test(value)) return false;
  return !/(?:BEGIN [A-Z ]*PRIVATE KEY|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16})\b|(?:password|token|secret)\s*[:=]\s*\S+)/i.test(value);
}

const PRIVACY_INSTRUCTIONS = "Store only generalized derived guidance. Never send raw prompts, messages, terminal output, source excerpts, paths, secrets, PII, or customer data.";

const SCHEMA = `
  CREATE TABLE scopes (
    scope_type TEXT NOT NULL CHECK(scope_type IN ('global', 'project', 'environment')),
    scope_id TEXT NOT NULL,
    label TEXT NOT NULL,
    parent_scope_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(scope_type, scope_id)
  );
  CREATE TABLE contexts (
    id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL,
    logical_key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('fact', 'preference')),
    value TEXT NOT NULL, priority INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(scope_type, scope_id, logical_key)
  );
  CREATE TABLE napkins (
    id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL,
    logical_key TEXT NOT NULL, category TEXT NOT NULL, priority INTEGER NOT NULL,
    recurrence INTEGER NOT NULL, hit_count INTEGER NOT NULL, situation TEXT NOT NULL,
    action TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(scope_type, scope_id, logical_key)
  );
  CREATE TABLE papercuts (
    id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL, summary TEXT NOT NULL,

    severity TEXT NOT NULL CHECK(severity IN ('minor', 'major', 'blocker')),
    prevention TEXT NOT NULL, acceptance_condition TEXT NOT NULL,
    lifecycle TEXT NOT NULL CHECK(lifecycle IN ('open', 'resolved', 'dismissed')),
    recurrence INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX papercuts_scope ON papercuts(scope_type, scope_id, lifecycle);
`;
// Historical slot: BB verifies migration SQL hashes. No importer uses this table.
const RETIRED_IMPORT_SCHEMA = `
  CREATE TABLE legacy_napkin_imports (
    project_scope_id TEXT PRIMARY KEY,
    source_hash TEXT NOT NULL,
    imported_count INTEGER NOT NULL,
    skipped_count INTEGER NOT NULL,
    imported_at INTEGER NOT NULL
  );
`;
// Append-only migration: topic dimension on contexts plus audit-only provenance
// columns. Existing context rows read back as topic 'engineering'.
const TOPIC_PROVENANCE_SCHEMA = `
  ALTER TABLE contexts ADD COLUMN topic TEXT NOT NULL DEFAULT 'engineering';
  ALTER TABLE contexts ADD COLUMN source_thread_id TEXT;
  ALTER TABLE contexts ADD COLUMN consent_ref TEXT;
  ALTER TABLE napkins ADD COLUMN source_thread_id TEXT;
  ALTER TABLE papercuts ADD COLUMN source_thread_id TEXT;
`;
