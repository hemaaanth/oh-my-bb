// Query tools for spec fences: Query("file", {path}), Query("commits", {}), and so on.
// The tool list agents see lives in app/spec/tools.ts; keep the two in step.
import path from "node:path";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ExperimentalLiveFileTarget } from "@get-bb/plugin-sdk/app";
import { FileSourceError, containedPath, relativePath, storageRoot, workspaceRoot } from "../files.js";
import { REALTIME_CHANNEL } from "../../contract.js";
import { parseFile } from "./data-parse.js";
import { SpecError } from "./errors.js";
import { createLiveStore, type KvScope } from "./live-store.js";

/** `roots` limits Query("file") to these roots; by default it reads the workspace, thread storage, and /tmp. */
export type ToolCall = { threadId?: string; tool: string; args: Record<string, unknown>; roots?: readonly ReadRoot[] };
type Sdk = BbPluginApi["sdk"];

/** Query("file") reads at most this much. Pages keep data small; the host's own cap is far larger. */
export const FILE_MAX_BYTES = 2 * 1024 * 1024;
const PATCH_MAX_CHARS = 200_000;

const gitWorkspaceStatusSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("available"),
    workspace: z.object({
      branch: z.object({
        currentBranch: z.string().nullable(),
        defaultBranch: z.string(),
      }),
      mergeBase: z.object({
        mergeBaseBranch: z.string(),
        aheadCount: z.number(),
        behindCount: z.number(),
        commits: z.array(z.object({
          sha: z.string(),
          shortSha: z.string(),
          subject: z.string(),
          authorName: z.string(),
          authoredAt: z.number(),
        })),
      }).nullable(),
    }),
  }),
  z.object({ outcome: z.literal("not_applicable"), message: z.string() }),
  z.object({ outcome: z.literal("unavailable"), failure: z.object({ message: z.string() }) }),
]);

const gitFilesSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("available"),
    files: z.array(z.object({
      path: z.string(),
      previousPath: z.string().nullable(),
      changeKind: z.string(),
      additions: z.number(),
      deletions: z.number(),
      binary: z.boolean(),
    })),
    initialPatches: z.array(z.object({
      path: z.string(),
      patch: z.string(),
    })),
    truncated: z.boolean(),
  }),
  z.object({ outcome: z.literal("not_applicable"), message: z.string() }),
  z.object({ outcome: z.literal("unavailable"), failure: z.object({ message: z.string() }) }),
]);

const githubPullRequestsSchema = z.record(
  z.string(),
  z.discriminatedUnion("outcome", [
    z.object({
      outcome: z.literal("available"),
      pullRequest: z.object({
        number: z.number(),
        title: z.string(),
        url: z.string(),
        state: z.string(),
        baseRefName: z.string(),
        headRefName: z.string(),
        updatedAt: z.string(),
        checks: z.object({
          state: z.string(),
          passedCount: z.number(),
          failedCount: z.number(),
          pendingCount: z.number(),
          totalCount: z.number(),
        }).optional(),
        review: z.object({ state: z.string() }).optional(),
        mergeability: z.object({ state: z.string() }).optional(),
        attention: z.string().optional(),
      }),
    }),
    z.object({ outcome: z.literal("absent") }),
    z.object({ outcome: z.literal("unavailable"), message: z.string() }),
  ]),
);

const gatewayStatusSchema = z.object({
  accepting: z.boolean(),
  enabledAccountCount: z.number(),
  inFlight: z.number(),
  capacityCooldowns: z.array(z.object({
    provider: z.string(),
    model: z.string(),
    failures: z.number().optional(),
    retryAt: z.number().optional(),
  }).loose()).optional(),
  routing: z.object({ claude: z.boolean(), codex: z.boolean() }).loose().nullable().optional(),
  accounts: z.array(z.object({
    id: z.string(),
    provider: z.string(),
    label: z.string().nullable().optional(),
    enabled: z.boolean().optional(),
    priority: z.number().nullable().optional(),
    status: z.string().nullable().optional(),
    state: z.string().nullable().optional(),
  }).loose()),
}).loose();

const tasksListSchema = z.object({
  tasks: z.array(z.object({
    id: z.string(),
    identifier: z.string(),
    title: z.string(),
    status: z.string(),
    projectId: z.string().nullable(),
    threadId: z.string().nullable(),
    owner: z.object({ name: z.string() }).loose().nullable().optional(),
    mergePending: z.boolean().optional(),
  }).loose()),
  total: z.number(),
  hasMore: z.boolean(),
}).loose();

const journalListSchema = z.object({
  entries: z.array(z.object({
    threadId: z.string(),
    projectName: z.string(),
    title: z.string(),
    summary: z.string(),
    category: z.string(),
    outcome: z.string().nullable().optional(),
    workStatus: z.string().nullable().optional(),
    activeMs: z.number().nullable().optional(),
    turnCount: z.number().nullable().optional(),
    occurredAt: z.number().optional(),
    lastActivityAt: z.number().optional(),
  }).loose()),
  total: z.number(),
}).loose();

const traceSpanSchema = z.object({
  id: z.string(),
  kind: z.string(),
  name: z.string(),
  durationMs: z.number().nullable(),
  status: z.string(),
  error: z.string().nullable(),
  start: z.number(),
  end: z.number().nullable(),
  children: z.array(z.unknown()).default([]),
}).loose();

const traceResultSchema = z.object({
  tree: traceSpanSchema,
  summary: z.object({
    elapsedMs: z.number(),
    activeMs: z.number(),
    counts: z.record(z.string(), z.number()),
    timeMs: z.record(z.string(), z.number()),
    slowest: z.array(z.unknown()).optional(),
    errors: z.array(z.unknown()).optional(),
  }).loose(),
  eventCount: z.number(),
}).loose();

type SafeTraceSpan = { id: string; kind: string; name: string; durationMs: number | null; status: string; error: string | null; start: number; end: number | null };

function flattenTraceSpans(rawNode: unknown, out: SafeTraceSpan[] = [], max = 50): SafeTraceSpan[] {
  if (!rawNode || typeof rawNode !== "object" || out.length >= max) return out;
  const node = rawNode as Record<string, unknown>;
  if (typeof node.id === "string" && typeof node.kind === "string" && typeof node.name === "string") {
    out.push({
      id: node.id,
      kind: node.kind,
      name: node.name,
      durationMs: typeof node.durationMs === "number" ? node.durationMs : null,
      status: typeof node.status === "string" ? node.status : "unknown",
      error: typeof node.error === "string" ? node.error : null,
      start: typeof node.start === "number" ? node.start : 0,
      end: typeof node.end === "number" ? node.end : null,
    });
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      if (out.length >= max) break;
      flattenTraceSpans(child, out, max);
    }
  }
  return out;
}

async function kvTarget(bb: BbPluginApi, threadId: string, rawScope: unknown): Promise<{ scope: KvScope; scopeId: string }> {
  if (rawScope === undefined || rawScope === "thread") return { scope: "thread", scopeId: threadId };
  if (rawScope === "project") {
    const thread = await bb.sdk.threads.get({ threadId });
    return { scope: "project", scopeId: thread.projectId };
  }
  throw new SpecError('KV scope must be "thread" or "project".');
}

const TOOLS: Record<string, (bb: BbPluginApi, threadId: string, args: Record<string, unknown>, roots?: readonly ReadRoot[]) => Promise<unknown>> = {
  file: (bb, threadId, args, roots) => readFile(bb.sdk, threadId, args.path, roots),
  asset: (bb, threadId, args, roots) => readAsset(bb.sdk, threadId, args.path, roots),
  read_text: (bb, threadId, args, roots) => readText(bb.sdk, threadId, args.path, roots),
  file_target: (bb, threadId, args) => fileTarget(bb.sdk, threadId, args.path),
  changes: (bb, threadId) => changes(bb.sdk, threadId),
  commits: async (bb, threadId, args) => {
    const sdk = bb.sdk;
    const env = await environmentOf(sdk, threadId);
    const status = await sdk.plugins.callRpc({
      pluginId: "bb--git",
      method: "workspaceStatus",
      input: { environmentId: env.id },
      outputSchema: gitWorkspaceStatusSchema,
    });
    if (status.outcome !== "available") throw new SpecError(status.outcome === "not_applicable" ? status.message : status.failure.message);
    const { branch, mergeBase } = status.workspace;
    const commits = (mergeBase?.commits ?? []).slice(0, limitOf(args.limit, 20, 100)).map((commit) => ({ sha: commit.sha, shortSha: commit.shortSha, subject: commit.subject, author: commit.authorName, date: iso(commit.authoredAt) }));
    return { branch: branch.currentBranch ?? env.branchName ?? "", base: mergeBase?.mergeBaseBranch ?? branch.defaultBranch ?? "", ahead: mergeBase?.aheadCount ?? 0, behind: mergeBase?.behindCount ?? 0, commits };
  },
  pull_request: async (bb, threadId) => {
    const sdk = bb.sdk;
    const env = await environmentOf(sdk, threadId);
    const rows = await sdk.plugins.callRpc({
      pluginId: "bb--github-pr-status",
      method: "pullRequests",
      input: { keys: [env.id] },
      outputSchema: githubPullRequestsSchema,
    });
    const result = rows[env.id];
    if (!result || result.outcome === "absent") return { pullRequest: null, message: "This branch has no pull request." };
    if (result.outcome !== "available") throw new SpecError(result.message);
    const pr = result.pullRequest;
    return { pullRequest: {
      number: pr.number, title: pr.title, url: pr.url, state: pr.state, base: pr.baseRefName, head: pr.headRefName, updatedAt: pr.updatedAt,
      checks: { state: pr.checks?.state ?? null, passed: pr.checks?.passedCount ?? 0, failed: pr.checks?.failedCount ?? 0, pending: pr.checks?.pendingCount ?? 0, total: pr.checks?.totalCount ?? 0 },
      review: pr.review?.state ?? null, mergeable: pr.mergeability?.state ?? null, attention: pr.attention ?? null,
    }, message: "" };
  },
  threads: async (bb, threadId, args) => {
    const sdk = bb.sdk;
    const { projectId } = await sdk.threads.get({ threadId });
    const rows = await sdk.threads.list({ projectId, limit: limitOf(args.limit, 20, 100) });
    return { threads: rows.map((thread) => ({ id: thread.id, title: thread.title || thread.titleFallback || "Untitled", status: thread.status, updatedAt: iso(thread.updatedAt), branch: thread.environmentBranchName ?? null, environment: thread.environmentName ?? null, waiting: Boolean(thread.hasPendingInteraction), current: thread.id === threadId })) };
  },
  environments: async (bb, threadId) => {
    const sdk = bb.sdk;
    const thread = await sdk.threads.get({ threadId, include: "environment" });
    const current = "environment" in thread ? thread.environment?.id : undefined;
    const rows = await sdk.environments.list({ projectId: thread.projectId, limit: 100 });
    return { environments: rows.filter((env) => env.status !== "destroyed").map((env) => ({ id: env.id, name: env.name, branch: env.branchName ?? null, base: env.mergeBaseBranch ?? env.baseBranch ?? env.defaultBranch ?? null, status: env.status, path: env.path ?? null, worktree: Boolean(env.isWorktree), updatedAt: iso(env.updatedAt), current: env.id === current })) };
  },
  kv_get: async (bb, threadId, args) => {
    const { scope, scopeId } = await kvTarget(bb, threadId, args.scope);
    return createLiveStore(bb.storage.database()).kvGet(scope, scopeId, args.key);
  },
  kv_list: async (bb, threadId, args) => {
    const { scope, scopeId } = await kvTarget(bb, threadId, args.scope);
    return createLiveStore(bb.storage.database()).kvList(scope, scopeId, typeof args.prefix === "string" ? args.prefix : undefined, typeof args.limit === "number" ? args.limit : undefined);
  },
  kv_set: async (bb, threadId, args) => {
    const { scope, scopeId } = await kvTarget(bb, threadId, args.scope);
    const saved = createLiveStore(bb.storage.database()).kvSet(scope, scopeId, args.key, args.value);
    bb.realtime?.publish(REALTIME_CHANNEL, { kind: "kv", scope, scopeId, key: saved.key });
    return saved;
  },
  kv_delete: async (bb, threadId, args) => {
    const { scope, scopeId } = await kvTarget(bb, threadId, args.scope);
    const deleted = createLiveStore(bb.storage.database()).kvDelete(scope, scopeId, args.key);
    if (deleted.deleted) bb.realtime?.publish(REALTIME_CHANNEL, { kind: "kv", scope, scopeId, key: deleted.key });
    return deleted;
  },
  hosts: async (bb) => {
    const rows = await bb.sdk.hosts.list();
    return {
      hosts: rows.map((h) => ({
        id: h.id,
        name: h.name,
        status: h.status,
        type: h.type,
        kind: h.kind ?? h.detectedKind ?? null,
        os: h.os?.name ?? h.os?.family ?? null,
        phase: h.lifecycle?.phase ?? null,
        machineProviderId: h.machineProviderId ?? null,
        ephemeral: h.type === "ephemeral",
        lastSeenAt: h.lastSeenAt ? iso(h.lastSeenAt) : null,
      })),
    };
  },
  tasks: async (bb, threadId, args) => {
    try {
      const { projectId } = await bb.sdk.threads.get({ threadId });
      const res = await bb.sdk.plugins.callRpc({
        pluginId: "task-workspaces",
        method: "read.list",
        input: {
          projectId: args.allProjects === true ? null : projectId,
          status: typeof args.status === "string" && args.status ? args.status : null,
          priority: typeof args.priority === "string" && args.priority ? args.priority : null,
          provider: typeof args.provider === "string" && args.provider ? args.provider : null,
          owner: typeof args.owner === "string" && args.owner ? args.owner : null,
          query: typeof args.query === "string" ? args.query : "",
          limit: limitOf(args.limit, 25, 100),
          offset: 0,
        },
        outputSchema: tasksListSchema,
      });
      return {
        available: true,
        message: "",
        total: res.total,
        hasMore: res.hasMore,
        tasks: res.tasks.map((t) => ({
          id: t.id,
          identifier: t.identifier,
          title: t.title,
          status: t.status,
          owner: t.owner?.name ?? null,
          projectId: t.projectId,
          threadId: t.threadId,
          mergePending: Boolean(t.mergePending),
        })),
      };
    } catch {
      return { available: false, message: "Tasks plugin is not available.", total: 0, hasMore: false, tasks: [] };
    }
  },
  journal: async (bb, threadId, args) => {
    try {
      const { projectId } = await bb.sdk.threads.get({ threadId });
      const res = await bb.sdk.plugins.callRpc({
        pluginId: "journal",
        method: "read.list",
        input: {
          from: typeof args.from === "string" && args.from ? args.from : null,
          to: typeof args.to === "string" && args.to ? args.to : null,
          lifecycle: Boolean(args.lifecycle),
          category: typeof args.category === "string" && args.category ? args.category : null,
          projectId: args.allProjects === true ? null : projectId,
          includeChildren: false,
          limit: limitOf(args.limit, 25, 100),
          offset: 0,
        },
        outputSchema: journalListSchema,
      });
      return {
        available: true,
        message: "",
        total: res.total,
        entries: res.entries.map((e) => ({
          threadId: e.threadId,
          projectName: e.projectName,
          title: e.title,
          summary: e.summary,
          category: e.category,
          outcome: e.outcome ?? null,
          workStatus: e.workStatus ?? null,
          activeMs: typeof e.activeMs === "number" ? e.activeMs : null,
          turnCount: typeof e.turnCount === "number" ? e.turnCount : null,
          occurredAt: typeof e.occurredAt === "number"
            ? iso(e.occurredAt)
            : typeof e.lastActivityAt === "number"
              ? iso(e.lastActivityAt)
              : null,
        })),
      };
    } catch {
      return { available: false, message: "Journal plugin is not available.", total: 0, entries: [] };
    }
  },
  trace: async (bb, threadId, args) => {
    const targetThreadId = typeof args.threadId === "string" && args.threadId.trim() ? args.threadId.trim() : threadId;
    try {
      const res = await bb.sdk.plugins.callRpc({
        pluginId: "traces",
        method: "traces_thread",
        input: {
          threadId: targetThreadId,
          includeChildren: Boolean(args.includeChildren),
          reveal: false,
        },
        outputSchema: traceResultSchema,
      });
      return {
        available: true,
        message: "",
        eventCount: res.eventCount,
        summary: {
          elapsedMs: res.summary.elapsedMs,
          activeMs: res.summary.activeMs,
          counts: res.summary.counts,
          timeMs: res.summary.timeMs,
        },
        spans: flattenTraceSpans(res.tree, [], 50),
      };
    } catch {
      return { available: false, message: "Traces plugin is not available.", eventCount: 0, summary: null, spans: [] };
    }
  },
  gateway: async (bb) => {
    try {
      const res = await bb.sdk.plugins.callRpc({
        pluginId: "model-gateway",
        method: "status.get",
        input: null,
        outputSchema: gatewayStatusSchema,
      });
      return {
        available: true,
        message: "",
        accepting: res.accepting,
        enabledAccountCount: res.enabledAccountCount,
        inFlight: res.inFlight,
        routing: res.routing ?? null,
        capacityCooldowns: (res.capacityCooldowns ?? []).map((c) => ({
          provider: c.provider,
          model: c.model,
          failures: c.failures ?? 0,
          retryAt: c.retryAt ?? null,
        })),
        accounts: res.accounts.map((a) => ({
          id: a.id,
          provider: a.provider,
          label: a.label ?? null,
          enabled: Boolean(a.enabled),
          priority: typeof a.priority === "number" ? a.priority : null,
          status: typeof a.status === "string" ? a.status : (typeof a.error === "string" && a.error ? "error" : a.enabled ? (typeof a.fiveHourStatus === "string" && a.fiveHourStatus ? a.fiveHourStatus : "ready") : "disabled"),
        })),
      };
    } catch {
      return { available: false, message: "Model Gateway plugin is not available.", accepting: false, enabledAccountCount: 0, inFlight: 0, routing: null, capacityCooldowns: [], accounts: [] };
    }
  },
};

export async function runTool(bb: BbPluginApi, call: ToolCall): Promise<unknown> {
  const run = Object.hasOwn(TOOLS, call.tool) ? TOOLS[call.tool] : undefined;
  if (!run) throw new SpecError(`Unknown tool "${call.tool}". Tools: ${Object.keys(TOOLS).join(", ")}.`);
  if (!call.threadId) throw new SpecError(`Query("${call.tool}") needs a thread, and this fence has none.`);
  try {
    return await run(bb, call.threadId, call.args ?? {}, call.roots);
  } catch (error) {
    if (error instanceof FileSourceError) throw new SpecError(error.message);
    throw error;
  }
}

const iso = (ms: number) => Number.isFinite(ms) ? new Date(ms).toISOString() : "";

function limitOf(raw: unknown, fallback: number, max: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(1, Math.min(max, Math.floor(raw))) : fallback;
}

async function environmentOf(sdk: Sdk, threadId: string) {
  const thread = await sdk.threads.get({ threadId, include: "environment" });
  const env = "environment" in thread ? thread.environment : null;
  if (!env) throw new SpecError("This thread has no environment.");
  return env;
}

async function changes(sdk: Sdk, threadId: string) {
  const env = await environmentOf(sdk, threadId);
  const result = await sdk.plugins.callRpc({
    pluginId: "bb--git",
    method: "files",
    input: { environmentId: env.id, target: { type: "uncommitted" }, ignoreWhitespace: false },
    outputSchema: gitFilesSchema,
  });
  if (result.outcome !== "available") throw new SpecError(result.outcome === "not_applicable" ? result.message : result.failure.message);
  const patches = new Map(result.initialPatches.map((patch) => [patch.path, patch.patch]));
  let budget = PATCH_MAX_CHARS;
  const files = result.files.map((file) => {
    const patch = patches.get(file.path) ?? "";
    const keep = patch.length <= budget;
    if (keep) budget -= patch.length;
    return { path: file.path, previousPath: file.previousPath ?? null, status: file.changeKind, additions: file.additions ?? 0, deletions: file.deletions ?? 0, binary: Boolean(file.binary), patch: keep ? patch : "" };
  });
  return { files, additions: files.reduce((sum, file) => sum + file.additions, 0), deletions: files.reduce((sum, file) => sum + file.deletions, 0), truncated: Boolean(result.truncated) };
}

/** The roots a file may come from: the workspace, thread storage, and /tmp on the workspace's host. */
export type ReadRoot = { name: string; rootPath: string; hostId: string };

/** Picks the root and checks the path. Relative paths resolve against the first root. Absolute ones take the deepest root that holds them. */
export function locate(roots: readonly ReadRoot[], raw: unknown): { root: ReadRoot; file: string } {
  const given = typeof raw === "string" ? raw.trim() : "";
  if (!given) throw new SpecError('Query("file") needs a path, like {path: "out/report.json"}.');
  if (!path.posix.isAbsolute(given)) return { root: roots[0], file: relativePath(given) };
  const absolute = path.posix.normalize(given);
  const match = roots
    .map((root) => ({ root, relative: path.posix.relative(path.posix.resolve(root.rootPath), absolute) }))
    .filter(({ relative }) => relative && relative !== ".." && !relative.startsWith("../") && !path.posix.isAbsolute(relative))
    .sort((a, b) => b.root.rootPath.length - a.root.rootPath.length)[0];
  if (!match) throw new SpecError(`${given} is outside this thread's ${roots.map((root) => root.name).join(", ")}. Query("file") reads only there.`);
  return { root: match.root, file: relativePath(match.relative) };
}

async function threadRoots(sdk: Sdk, threadId: string): Promise<ReadRoot[]> {
  const [workspace, storage] = await Promise.all([workspaceRoot(sdk, threadId), storageRoot(sdk, threadId)]);
  return [
    ...(workspace ? [{ name: "workspace", rootPath: workspace.rootPath, hostId: workspace.hostId }] : []),
    { name: "thread storage", rootPath: storage.rootPath, hostId: storage.hostId },
    { name: "/tmp", rootPath: "/tmp", hostId: workspace?.hostId ?? storage.hostId },
  ];
}

async function scopedFile(sdk: Sdk, threadId: string, raw: unknown, only?: readonly ReadRoot[]) {
  const roots = only ?? await threadRoots(sdk, threadId);
  const { root, file } = locate(roots, raw);
  const given = typeof raw === "string" ? raw.trim() : "";
  const candidates = !path.posix.isAbsolute(given) && only && only.length > 1 ? only : [root];
  let notFound: SpecError | null = null;
  for (const candidate of candidates) {
    try {
      // rootPath makes the host realpath both sides, so a symlink cannot lead out of the root.
      const result = await sdk.files.read({ path: containedPath(candidate.rootPath, file), rootPath: candidate.rootPath, hostId: candidate.hostId });
      return { root: candidate, file, result };
    } catch (error: unknown) {
      if (typeof error === "object" && error !== null && "status" in error && error.status === 404) {
        notFound ??= new SpecError(`No file at ${file} in the ${candidate.name}.`);
        continue;
      }
      throw error;
    }
  }
  throw notFound ?? new SpecError(`No file at ${file} in the ${root.name}.`);
}

async function readText(sdk: Sdk, threadId: string, raw: unknown, only?: readonly ReadRoot[]): Promise<string> {
  const { file, result } = await scopedFile(sdk, threadId, raw, only);
  if (result.sizeBytes > FILE_MAX_BYTES) throw new SpecError(`${file} is ${Math.ceil(result.sizeBytes / 1024)} KB; text reads at most ${FILE_MAX_BYTES / 1024 / 1024} MB.`);
  if (result.contentEncoding !== "utf8") throw new SpecError(`${file} is not UTF-8 text.`);
  return result.content;
}

async function readFile(sdk: Sdk, threadId: string, raw: unknown, only?: readonly ReadRoot[]) {
  const { file, result } = await scopedFile(sdk, threadId, raw, only);
  if (result.sizeBytes > FILE_MAX_BYTES) throw new SpecError(`${file} is ${Math.ceil(result.sizeBytes / 1024)} KB; Query("file") reads at most ${FILE_MAX_BYTES / 1024 / 1024} MB.`);
  if (result.contentEncoding !== "utf8") throw new SpecError(`${file} is not UTF-8 text.`);
  return parseFile(file, result.content);
}

/** A user-clicked file keeps the same scope and realpath check as Query reads. */
async function fileTarget(sdk: Sdk, threadId: string, raw: unknown): Promise<ExperimentalLiveFileTarget> {
  const { root, file } = await scopedFile(sdk, threadId, raw);
  if (root.name === "thread storage") return { kind: "thread-storage", threadId, path: file };
  if (root.name === "workspace") return { kind: "workspace", environmentId: (await environmentOf(sdk, threadId)).id, path: file };
  return { kind: "host", hostId: root.hostId, path: containedPath(root.rootPath, file) };
}

const ASSET_TYPES: Record<string, string> = {
  ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".hdr": "image/vnd.radiance",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif", ".svg": "image/svg+xml",
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".flac": "audio/flac", ".webm": "audio/webm",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".ogv": "video/ogg",
};

const ASSET_MAX_BYTES = 16 * 1024 * 1024;

async function readAsset(sdk: Sdk, threadId: string, raw: unknown, only?: readonly ReadRoot[]) {
  const { file, result } = await scopedFile(sdk, threadId, raw, only);
  const type = ASSET_TYPES[path.posix.extname(file).toLowerCase()];
  if (!type) throw new SpecError(`${file} is not a supported image, audio, video, model, or environment file.`);
  if (result.sizeBytes > ASSET_MAX_BYTES) throw new SpecError(`${file} is larger than the ${ASSET_MAX_BYTES / 1024 / 1024} MB asset limit.`);
  const body = Buffer.from(result.content, result.contentEncoding === "base64" ? "base64" : "utf8");
  return { dataUrl: `data:${type};base64,${body.toString("base64")}` };
}
