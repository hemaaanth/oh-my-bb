// Query tools agents may call from a fence: `data = Query("file", {path: "out/report.json"}, {rows: []})`.
// server/spec/data.ts answers them. Keep both in step: a tool listed here must be handled there.
import type { ToolSpec } from "@openuidev/react-lang";

const str = { type: "string" };
const num = { type: "number" };
const bool = { type: "boolean" };
const obj = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties) });
const list = (items: Record<string, unknown>) => ({ type: "array", items });
const limit = { type: "object", properties: { limit: { type: "number", description: "How many to return. Default 20, at most 100." } } };

export const specTools: ToolSpec[] = [
  {
    name: "file",
    description: "Reads a file from this thread's workspace, its thread storage, or /tmp. A relative path is in the workspace. .json gives data (and rows if it is a list); .csv, .tsv, .jsonl give rows of objects; anything else gives text. At most 2 MB and 5000 rows.",
    inputSchema: { type: "object", properties: { path: str }, required: ["path"] },
    outputSchema: obj({ path: str, kind: str, rows: list({ type: "object" }), data: {}, text: str }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "changes",
    description: "The uncommitted changes in this thread's environment: one row per file with its unified diff (patch is empty when too large). status is added, modified, deleted, renamed, copied, or type_changed.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: obj({ files: list(obj({ path: str, status: str, additions: num, deletions: num, patch: str })), additions: num, deletions: num }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "commits",
    description: "The commits on this thread's branch that are not on its base branch, newest first.",
    inputSchema: limit,
    outputSchema: obj({ branch: str, base: str, ahead: num, behind: num, commits: list(obj({ sha: str, subject: str, author: str, date: str })) }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "pull_request",
    description: "The pull request of this thread's branch, or pullRequest null with a message. Fields: number, title, url, state, base, head, updatedAt, checks {state, passed, failed, pending, total}, review, mergeable, attention. state is open, draft, merged, or closed; checks.state is passing, failing, pending, or no_checks; review is approved, changes_requested, review_requested, review_required, or none; mergeable is mergeable, conflicts, blocked, or draft.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: obj({ pullRequest: { type: ["object", "null"], properties: { number: num, title: str, url: str, state: str, base: str, head: str, checks: obj({ passed: num, failed: num, pending: num, total: num }), review: str, mergeable: str, attention: str } }, message: str }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "threads",
    description: "Recent threads of this project, newest first. status is active, idle, error, pending, starting, or stopping; waiting means it needs an answer.",
    inputSchema: limit,
    outputSchema: obj({ threads: list(obj({ id: str, title: str, status: str, updatedAt: str, branch: str, waiting: bool })) }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "environments",
    description: "The environments (checkouts and worktrees) of this project. status is ready, creating, provisioning, or error.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: obj({ environments: list(obj({ id: str, name: str, branch: str, base: str, status: str, updatedAt: str })) }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "kv_get",
    description: "Read a saved JSON value by key for this thread or project.",
    inputSchema: { type: "object", properties: { key: str, scope: { type: "string", enum: ["thread", "project"], description: "Scope: thread (default) or project." } }, required: ["key"] },
    outputSchema: obj({ key: str, scope: str, found: bool, value: {}, updatedAt: { type: ["string", "null"] } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "kv_list",
    description: "List saved key-value entries in this thread or project, newest first.",
    inputSchema: { type: "object", properties: { prefix: str, scope: { type: "string", enum: ["thread", "project"], description: "Scope: thread (default) or project." }, limit: num } },
    outputSchema: obj({ scope: str, items: list(obj({ key: str, value: {}, updatedAt: str })), total: num }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "kv_set",
    description: "Save a JSON value (up to 64 KB) under a key for this thread or project. Use via Mutation().",
    inputSchema: { type: "object", properties: { key: str, value: {}, scope: { type: "string", enum: ["thread", "project"], description: "Scope: thread (default) or project." } }, required: ["key", "value"] },
    outputSchema: obj({ ok: bool, key: str, scope: str, updatedAt: str }),
    annotations: { readOnlyHint: false },
  },
  {
    name: "kv_delete",
    description: "Delete a saved key from this thread or project KV store. Use via Mutation().",
    inputSchema: { type: "object", properties: { key: str, scope: { type: "string", enum: ["thread", "project"], description: "Scope: thread (default) or project." } }, required: ["key"] },
    outputSchema: obj({ ok: bool, key: str, scope: str, deleted: bool }),
    annotations: { readOnlyHint: false },
  },
  {
    name: "hosts",
    description: "List enrolled BB machines/hosts with online status, kind, OS, and lifecycle phase (no credentials).",
    inputSchema: { type: "object", properties: {} },
    outputSchema: obj({ hosts: list(obj({ id: str, name: str, status: str, type: str, kind: str, os: str, phase: str, machineProviderId: str, ephemeral: bool, lastSeenAt: str })) }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "tasks",
    description: "List synced tasks from the optional Task Workspaces plugin (filter by status, priority, provider, owner, query, or allProjects).",
    inputSchema: { type: "object", properties: { status: str, priority: str, provider: str, owner: str, query: str, allProjects: bool, limit: { type: "number", description: "How many to return. Default 25, at most 100." } } },
    outputSchema: obj({ available: bool, message: str, total: num, hasMore: bool, tasks: list(obj({ id: str, identifier: str, title: str, status: str, owner: str, projectId: str, threadId: str, mergePending: bool })) }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "journal",
    description: "List work entries from the optional Journal plugin (filter by YYYY-MM-DD from/to, category, lifecycle, allProjects, or limit).",
    inputSchema: { type: "object", properties: { from: str, to: str, category: str, lifecycle: bool, allProjects: bool, limit: { type: "number", description: "How many to return. Default 25, at most 100." } } },
    outputSchema: obj({ available: bool, message: str, total: num, entries: list(obj({ threadId: str, projectName: str, title: str, summary: str, category: str, outcome: str, workStatus: str, activeMs: num, turnCount: num, occurredAt: str })) }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "trace",
    description: "Read redacted timing summary and flattened spans (max 50) for this thread (or threadId) from the optional Traces plugin.",
    inputSchema: { type: "object", properties: { threadId: str, includeChildren: bool } },
    outputSchema: obj({ available: bool, message: str, eventCount: num, summary: {}, spans: list(obj({ id: str, kind: str, name: str, durationMs: num, status: str, error: str, start: num, end: num })) }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "gateway",
    description: "Read non-secret routing summary, cooldowns, and account statuses from the optional Model Gateway plugin.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: obj({ available: bool, message: str, accepting: bool, enabledAccountCount: num, inFlight: num, routing: {}, capacityCooldowns: list({ type: "object" }), accounts: list(obj({ id: str, provider: str, label: str, enabled: bool, priority: num, status: str })) }),
    annotations: { readOnlyHint: true },
  },
];
