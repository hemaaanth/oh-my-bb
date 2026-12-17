import { setTimeout as delay } from "node:timers/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  exactProjectMatch,
  interpretProjectChoice,
  projectChoiceQuestion,
  type JevProjectChoiceAnswer,
  type ProjectRoutingCandidate,
  type ProjectRoutingHint,
} from "./project-router.js";
import {
  createTrace,
  matchSuggestion,
  normalizePrompt,
  routingExamples,
  routingTraceSchema,
  type RecordedSuggestion,
  type RoutingTrace,
} from "./routing-trace.js";
import type { ProjectsStore } from "./store.js";

const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const JEV_TIMEOUT_MS = 15_000;
const JEV_BLOCKED_BACKOFF_MS = 30 * 60_000;
const PROJECT_CATALOG_TTL_MS = 10 * 60 * 1_000;
const MAX_RECENT_SUGGESTIONS = 200;
const MAX_TIMELINE_PAGES = 4;
const ROUTING_TRACES_KEY = "routing-traces";
const EMPTY_SUGGESTION: ProjectSuggestion = {
  suggestion: null,
  alternatives: [],
  noProject: null,
  confidence: 0,
  autoApply: false,
};

const gatewayInferenceOutputSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), text: z.string(), model: z.string() }).passthrough(),
  z.object({ ok: z.literal(false), code: z.string(), message: z.string(), retryAt: z.number().nullable() }).passthrough(),
]);

const taskRoutingHintsSchema = z.object({
  tasks: z.array(z.object({
    projectId: z.string().nullable(),
    identifier: z.string(),
    identifiers: z.array(z.string()),
    refs: z.array(z.object({
      identifier: z.string(),
      url: z.string().nullable(),
      relatedUrls: z.array(z.string()),
      repository: z.string().nullable(),
    }).passthrough()),
  }).passthrough()),
}).passthrough();

export type ProjectSuggestion = ReturnType<typeof interpretProjectChoice>;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (cause) {
    if (cause instanceof Error && cause.name === "AbortError") throw new Error("Request timed out");
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Suggests a project for a new-thread draft with Jev, and records where the user
 * actually started the thread so Projects can learn from hits and misses.
 */
export function createJevRouting(bb: BbPluginApi, deps: {
  apiKey: () => Promise<string | undefined>;
  loadCatalog: () => Promise<ProjectRoutingCandidate[]>;
  store: Pick<ProjectsStore, "listRoutingTraces" | "saveRoutingTrace" | "importRoutingTraces">;
}) {
  let catalogCache: { expiresAt: number; projects: ProjectRoutingCandidate[] } | null = null;
  let catalogLoad: Promise<ProjectRoutingCandidate[]> | null = null;
  let taskHintsCache: { expiresAt: number; hints: ProjectRoutingHint[] } | null = null;
  let tracesMigrated: Promise<void> | null = null;
  let jevBlockedUntil = 0;
  let warnedJevBlocked = false;
  let warnedGatewayFailure = false;
  const recentSuggestions: RecordedSuggestion[] = [];

  function resetCatalog() {
    catalogCache = null;
  }

  async function catalog(): Promise<ProjectRoutingCandidate[]> {
    if (catalogCache && catalogCache.expiresAt > Date.now()) return catalogCache.projects;
    catalogLoad ??= deps.loadCatalog().then((projects) => {
      catalogCache = { expiresAt: Date.now() + PROJECT_CATALOG_TTL_MS, projects };
      bb.log.info(`Prepared ${projects.length} projects for Jev routing`);
      return projects;
    }).finally(() => { catalogLoad = null; });
    return catalogLoad;
  }

  async function taskHints(): Promise<ProjectRoutingHint[]> {
    if (taskHintsCache && taskHintsCache.expiresAt > Date.now()) return taskHintsCache.hints;
    try {
      const result = await bb.sdk.plugins.callRpc({
        pluginId: "task-workspaces", method: "listTasks", input: null, outputSchema: taskRoutingHintsSchema,
      });
      const byProject = new Map<string, string[]>();
      for (const task of result.tasks) {
        if (!task.projectId) continue;
        const values = [
          task.identifier,
          ...task.identifiers,
          ...task.refs.flatMap((ref) => [ref.identifier, ref.url, ref.repository, ...ref.relatedUrls]),
        ].filter((value): value is string => typeof value === "string" && value.trim().length >= 4);
        byProject.set(task.projectId, [...(byProject.get(task.projectId) ?? []), ...values]);
      }
      const hints = [...byProject].map(([projectId, values]) => ({ projectId, values: [...new Set(values)] }));
      taskHintsCache = { expiresAt: Date.now() + 30_000, hints };
      return hints;
    } catch {
      return [];
    }
  }

  function ensureTracesMigrated(): Promise<void> {
    tracesMigrated ??= (async () => {
      const legacy = await bb.storage.kv.get<{ version?: unknown; traces?: unknown }>(ROUTING_TRACES_KEY);
      if (legacy === undefined) return;
      if (legacy?.version === 1 && Array.isArray(legacy.traces)) {
        const valid = legacy.traces.flatMap((entry) => {
          const parsed = routingTraceSchema.safeParse(entry);
          return parsed.success ? [parsed.data] : [];
        });
        deps.store.importRoutingTraces(valid);
        bb.log.info(`Migrated ${valid.length} Jev routing traces from KV to SQLite`);
      }
      await bb.storage.kv.delete(ROUTING_TRACES_KEY);
    })().catch((cause) => {
      tracesMigrated = null;
      throw cause;
    });
    return tracesMigrated;
  }

  async function readTraces(): Promise<RoutingTrace[]> {
    await ensureTracesMigrated();
    return deps.store.listRoutingTraces();
  }

  async function routeWithGateway(
    prompt: string,
    projects: readonly ProjectRoutingCandidate[],
    noProjectRequests: readonly string[],
  ): Promise<ProjectSuggestion> {
    const options = projects.map((candidate, index) => ({
      option: `p${index}`,
      name: candidate.name,
      repositories: candidate.repositories?.length
        ? candidate.repositories
        : candidate.repository ? [candidate.repository] : [],
      description: candidate.summary.slice(0, 300),
      aliases: (candidate.aliases ?? []).slice(0, 8),
      keywords: (candidate.keywords ?? []).slice(0, 12),
      notFor: [...new Set([...(candidate.notFor ?? []), ...(candidate.learnedNotFor ?? [])])].slice(0, 8),
      learnedFor: (candidate.learnedFor ?? []).slice(0, 8),
      recentRequests: (candidate.recentRequests ?? []).slice(0, 4),
    }));
    const system = [
      "Choose the single BB project (p0..pN) whose workspace an agent needs to work in for this request, or no_project when no listed project fits.",
      "Naming a tool or past project is not enough unless the request needs that project's files, code, data, or tools.",
      "Respect each option's notFor exclusions. Return JSON only matching the schema.",
    ].join(" ");
    const input = JSON.stringify({
      prompt: prompt.slice(0, 4_000),
      options,
      noProjectExamples: noProjectRequests.slice(0, 4),
    }).slice(0, 60_000);
    try {
      const response = await bb.sdk.plugins.callRpc({
        pluginId: "model-gateway",
        method: "inference.complete",
        input: {
          system,
          input,
          schema: {
            name: "project_choice",
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["choice", "confidence", "probability"],
              properties: {
                choice: { type: "string", enum: [...projects.map((_, index) => `p${index}`), "no_project"] },
                confidence: { type: "number", minimum: 0, maximum: 1 },
                probability: { type: "number", minimum: 0, maximum: 1 },
              },
            },
          },
          timeoutMs: JEV_TIMEOUT_MS,
        },
        outputSchema: gatewayInferenceOutputSchema,
      });
      if (!response.ok) {
        if (!warnedGatewayFailure) {
          warnedGatewayFailure = true;
          bb.log.debug(`Model Gateway fallback unavailable for project routing: ${response.message}`);
        }
        return EMPTY_SUGGESTION;
      }
      warnedGatewayFailure = false;
      const parsed = JSON.parse(response.text) as { choice?: unknown; confidence?: unknown; probability?: unknown };
      const choice = typeof parsed.choice === "string" ? parsed.choice : "";
      const probability = typeof parsed.probability === "number" ? parsed.probability : 0;
      const answer: JevProjectChoiceAnswer = {
        choice,
        confidence: typeof parsed.confidence === "number" ? parsed.confidence : probability,
        probabilities: choice ? { [choice]: probability } : {},
      };
      const result = interpretProjectChoice(projects, answer);
      bb.log.info(
        result.suggestion
          ? `Model Gateway routed the new thread to ${result.suggestion.name} (${Math.round(result.suggestion.probability * 100)}%, confidence ${Math.round(result.confidence * 100)}%)`
          : result.noProject
            ? `Model Gateway suggested no project for the new thread (${Math.round(result.noProject.probability * 100)}%, confidence ${Math.round(result.confidence * 100)}%)`
            : `Model Gateway found no project match for the new thread (confidence ${Math.round(result.confidence * 100)}%)`,
      );
      return result;
    } catch (cause) {
      if (!warnedGatewayFailure) {
        warnedGatewayFailure = true;
        bb.log.debug(`Model Gateway fallback unavailable for project routing: ${errorText(cause)}`);
      }
      return EMPTY_SUGGESTION;
    }
  }

  async function routeProject(prompt: string): Promise<ProjectSuggestion> {
    const candidates = await catalog();
    if (!candidates.length) {
      return EMPTY_SUGGESTION;
    }
    const examples = routingExamples(await readTraces());
    const projects = candidates.map((project) => ({ ...project, recentRequests: examples.get(project.id) ?? [] }));
    const exact = exactProjectMatch(prompt, projects, await taskHints());
    if (exact) {
      const suggestion = { ...exact, probability: 1 };
      return { suggestion, alternatives: [suggestion], noProject: null, confidence: 1, autoApply: true };
    }
    const noProjectExamples = examples.get("no_project") ?? [];
    const apiKey = (await deps.apiKey())?.trim();
    if (apiKey && Date.now() >= jevBlockedUntil) {
      let response: Response | null = null;
      let stoppedByStatus = false;
      try {
        for (const retryDelay of [0, 300, 900]) {
          if (retryDelay) await delay(retryDelay);
          response = await fetchWithTimeout(JEV_ENDPOINT, {
            method: "POST",
            headers: {
              authorization: `Bearer ${apiKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: "jev-latest",
              state: prompt,
              questions: { project: projectChoiceQuestion(projects, noProjectExamples) },
            }),
          }, JEV_TIMEOUT_MS);
          if (response.status === 401 || response.status === 402 || response.status === 403) {
            jevBlockedUntil = Date.now() + JEV_BLOCKED_BACKOFF_MS;
            if (!warnedJevBlocked) {
              warnedJevBlocked = true;
              bb.log.warn(`Jev project routing returned HTTP ${response.status}; falling back to Model Gateway for 30 minutes.`);
            }
            stoppedByStatus = true;
            break;
          }
          if (response.status !== 429 && response.status !== 529) break;
        }
        if (response?.ok) {
          warnedJevBlocked = false;
          const body = await response.json() as { answers?: { project?: JevProjectChoiceAnswer } };
          const result = interpretProjectChoice(projects, body.answers?.project);
          bb.log.info(
            result.suggestion
              ? `Jev routed the new thread to ${result.suggestion.name} (${Math.round(result.suggestion.probability * 100)}%, confidence ${Math.round(result.confidence * 100)}%)`
              : result.noProject
                ? `Jev suggested no project for the new thread (${Math.round(result.noProject.probability * 100)}%, confidence ${Math.round(result.confidence * 100)}%)`
                : `Jev found no project match for the new thread (confidence ${Math.round(result.confidence * 100)}%)`,
          );
          return result;
        }
        if (!stoppedByStatus) {
          bb.log.debug(`Jev project routing returned HTTP ${response?.status ?? "unknown"}; trying Model Gateway fallback.`);
        }
      } catch (cause) {
        bb.log.debug(`Jev project routing failed (${errorText(cause)}); trying Model Gateway fallback.`);
      }
    }
    return routeWithGateway(prompt, projects, noProjectExamples);
  }

  async function suggestProject(prompt: string): Promise<ProjectSuggestion> {
    const result = await routeProject(prompt);
    recentSuggestions.unshift({
      prompt: normalizePrompt(prompt),
      at: Date.now(),
      kind: result.suggestion ? "project" : result.noProject ? "no_project" : "none",
      projectId: result.suggestion?.id ?? null,
      probability: result.suggestion?.probability ?? result.noProject?.probability ?? 0,
      confidence: result.confidence,
      autoApply: result.autoApply,
    });
    recentSuggestions.splice(MAX_RECENT_SUGGESTIONS);
    return result;
  }

  async function firstUserMessage(threadId: string): Promise<string | null> {
    let first: { text: string; at: number } | null = null;
    let beforeAnchorId: string | undefined;
    let beforeAnchorSeq: string | undefined;
    for (let pageIndex = 0; pageIndex < MAX_TIMELINE_PAGES; pageIndex += 1) {
      const timeline = await bb.sdk.threads.timeline({
        threadId,
        includeNestedRows: "false",
        segmentLimit: "100",
        ...(beforeAnchorId && beforeAnchorSeq ? { beforeAnchorId, beforeAnchorSeq } : {}),
      });
      for (const row of timeline.rows) {
        if (row.kind !== "conversation" || row.role !== "user" || !row.text.trim()) continue;
        const at = new Date(row.createdAt).getTime();
        if (!first || at < first.at) first = { text: row.text, at };
      }
      const cursor = timeline.timelinePage.olderCursor;
      if (!cursor) break;
      beforeAnchorId = cursor.anchorId;
      beforeAnchorSeq = String(cursor.anchorSeq);
    }
    return first?.text ?? null;
  }

  // A thread started from the new-thread composer, waiting for its first message.
  const pendingRoutedThreads = new Map<string, number>();
  let personalProjectId: string | null = null;

  async function recordRoutingTrace(threadId: string, projectId: string, createdAt: number) {
    const message = await firstUserMessage(threadId);
    if (!message) return false;
    const suggestion = matchSuggestion(message, createdAt, recentSuggestions);
    if (!suggestion) return true;
    personalProjectId ??= (await bb.sdk.projects.list({ includePersonal: true }))
      .find((project) => project.kind === "personal")?.id ?? null;
    const trace = createTrace({
      threadId,
      createdAt,
      message,
      suggestion,
      finalProjectId: projectId === personalProjectId ? null : projectId,
    });
    await ensureTracesMigrated();
    deps.store.saveRoutingTrace(trace);
    bb.log.info(`Recorded a Jev routing ${trace.outcome} for thread ${threadId}`);
    return true;
  }

  // Runs on active and again on idle, in case the first message was not readable yet.
  function captureRoutingTrace(thread: { id: string; projectId: string }, finalAttempt: boolean) {
    const createdAt = pendingRoutedThreads.get(thread.id);
    if (createdAt === undefined) return;
    pendingRoutedThreads.delete(thread.id);
    void recordRoutingTrace(thread.id, thread.projectId, createdAt).then((done) => {
      if (!done && !finalAttempt) pendingRoutedThreads.set(thread.id, createdAt);
    }).catch((cause) => {
      bb.log.warn(`Could not record the Jev routing trace for ${thread.id}: ${errorText(cause)}`);
    });
  }

  bb.events.on("thread.created", ({ thread }) => {
    if (thread.parentThreadId || thread.sourceThreadId || thread.originPluginId || thread.originKind) return;
    const cutoff = Date.now() - 30 * 60_000;
    for (const [threadId, createdAt] of pendingRoutedThreads) if (createdAt < cutoff) pendingRoutedThreads.delete(threadId);
    pendingRoutedThreads.set(thread.id, thread.createdAt);
  });
  bb.events.on("thread.active", ({ thread }) => captureRoutingTrace(thread, false));
  bb.events.on("thread.idle", ({ thread }) => captureRoutingTrace(thread, true));

  return { suggestProject, readTraces, resetCatalog };
}
