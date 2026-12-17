import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "./server";
import type { Task } from "./task-layout.js";

export type TaskPatch = Partial<Pick<Task, "title" | "status" | "projectId" | "effectiveProjectId" | "refs" | "position" | "threadIds">>;
export type NewTaskPriority = "urgent" | "high";
export type TaskImageAttachment = { name: string; dataUrl: string };
export type TasksRpc = ReturnType<typeof useRpc<typeof rpcContract>>;

const boardKey = "task-workspaces:board:v1";
const hiddenProjectsKey = "task-workspaces:hidden-projects:v1";
const linkedThreadsKey = "task-workspaces:linked-threads:v1";

type Board = {
  tasks: Task[] | null;
  patches: Array<{ key: number; patch: Record<string, TaskPatch> }>;
  drafts: Task[];
  hiddenProjects: string[];
  hiding: Array<{ key: number; projectId: string; hidden: boolean }>;
  linkedThreadIds: string[] | null;
  shown: Task[];
  shownHidden: ReadonlySet<string>;
};

let board = showBoard({
  tasks: savedBoard(boardKey), patches: [], drafts: [], hiddenProjects: savedBoard(hiddenProjectsKey) ?? [], hiding: [], linkedThreadIds: savedBoard(linkedThreadsKey),
});
const boardListeners = new Set<() => void>();
let nextPatchKey = 0;

export function savedBoard<T>(key: string) {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    return Array.isArray(saved) ? saved as T[] : null;
  } catch { return null; }
}

export function save(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* A full store only costs the next cold start. */ }
}

function showBoard(next: Omit<Board, "shown" | "shownHidden">): Board {
  const tasks = next.tasks ?? [];
  const patched = next.patches.length
    ? tasks.map((task) => next.patches.reduce((shown, entry) => entry.patch[task.id] ? { ...shown, ...entry.patch[task.id] } : shown, task))
    : tasks;
  const shownHidden = new Set(next.hiddenProjects);
  for (const entry of next.hiding) {
    if (entry.hidden) shownHidden.add(entry.projectId);
    else shownHidden.delete(entry.projectId);
  }
  return { ...next, shown: next.drafts.length ? [...patched, ...next.drafts] : patched, shownHidden };
}

function setBoard(change: Partial<Omit<Board, "shown" | "shownHidden">>) {
  board = showBoard({ ...board, ...change });
  for (const listener of boardListeners) listener();
}

export function setBoardTasks(tasks: Task[], hiddenProjects = board.hiddenProjects, linkedThreadIds = board.linkedThreadIds) {
  setBoard({ tasks, hiddenProjects, linkedThreadIds });
  save(boardKey, tasks);
  save(hiddenProjectsKey, hiddenProjects);
  if (linkedThreadIds) save(linkedThreadsKey, linkedThreadIds);
}

let fetching: Promise<void> | null = null;
let fetchAgain: Promise<void> | null = null;
function refreshBoard(rpc: TasksRpc): Promise<void> {
  if (fetchAgain) return fetchAgain;
  if (fetching) return fetchAgain = fetching.catch(() => undefined).then(() => { fetchAgain = null; return refreshBoard(rpc); });
  return fetching = rpc.call("boardTasks").then((result) => setBoardTasks(result.tasks, result.hiddenProjectIds, result.linkedThreadIds)).finally(() => { fetching = null; });
}

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
function refreshSoon(rpc: TasksRpc) {
  refreshTimer ??= setTimeout(() => {
    refreshTimer = null;
    void refreshBoard(rpc).catch(boardFailed);
  }, 30);
}

function boardFailed() {
  if (!board.tasks) setBoard({ tasks: [] });
}

let mutations = Promise.resolve();
function queueMutation(rpc: TasksRpc, call: () => Promise<unknown>, settle: () => void) {
  mutations = mutations
    .then(call)
    .then(() => refreshBoard(rpc))
    .catch((error) => { toast.error(<span data-bb-demo-sensitive>{error instanceof Error ? error.message : String(error)}</span>); })
    .finally(settle);
}

export function mutateBoard(rpc: TasksRpc, patch: Record<string, TaskPatch>, call: () => Promise<unknown>) {
  const key = ++nextPatchKey;
  setBoard({ patches: [...board.patches, { key, patch }] });
  queueMutation(rpc, call, () => setBoard({ patches: board.patches.filter((entry) => entry.key !== key) }));
}

export function hideBoardProject(rpc: TasksRpc, projectId: string, hidden: boolean) {
  const key = ++nextPatchKey;
  setBoard({ hiding: [...board.hiding, { key, projectId, hidden }] });
  queueMutation(rpc, () => rpc.call("setProjectHidden", { projectId, hidden }),
    () => setBoard({ hiding: board.hiding.filter((entry) => entry.key !== key) }));
}

export const isDraft = (task: Task) => task.id.startsWith("draft:");

export function createBoardTask(
  rpc: TasksRpc,
  projectId: string,
  destinationId: string,
  title: string,
  options?: { threadId?: string; priority?: NewTaskPriority; description?: string; images?: TaskImageAttachment[] },
): Promise<(Task & { description?: string }) | null> {
  const { threadId, priority, description, images } = options ?? {};
  const draft: Task = {
    id: `draft:${++nextPatchKey}`, identifier: "", title, status: "todo", projectId, effectiveProjectId: projectId,
    threadIds: threadId ? [threadId] : [], owner: { isMe: true }, position: null, refs: priority ? [{ priority, url: null }] : [],
  };
  const withoutDraft = () => board.drafts.filter((item) => item !== draft);
  setBoard({ drafts: [...board.drafts, draft] });
  return rpc.call("createProjectTask", {
    projectId,
    destinationId,
    title,
    ...(description?.trim() ? { description: description.trim() } : {}),
    ...(images?.length ? { images } : {}),
    ...(threadId ? { threadId } : {}),
    ...(priority ? { priority } : {}),
  }).then((created) => {
    setBoard({ drafts: withoutDraft() });
    setBoardTasks([...(board.tasks ?? []).filter((task) => task.id !== created.id), created]);
    return created;
  }, (error) => {
    setBoard({ drafts: withoutDraft() });
    toast.error(<span data-bb-demo-sensitive>{error instanceof Error ? error.message : String(error)}</span>);
    return null;
  });
}

export function useTasks(reportErrors = false) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const shown = useSyncExternalStore(
    useCallback((listener: () => void) => { boardListeners.add(listener); return () => { boardListeners.delete(listener); }; }, []),
    () => board,
  );
  useEffect(() => {
    if (connection !== "connected") return;
    if (!reportErrors) { refreshSoon(rpc); return; }
    void refreshBoard(rpc).catch((error) => {
      boardFailed();
      toast.error(<span data-bb-demo-sensitive>{error instanceof Error ? error.message : String(error)}</span>);
    });
  }, [connection, rpc, reportErrors]);
  useRealtime("tasks-changed", useCallback(() => {
    if (connection === "connected") refreshSoon(rpc);
  }, [connection, rpc]));
  const mutate = useCallback((patch: Record<string, TaskPatch>, call: () => Promise<unknown>) => mutateBoard(rpc, patch, call), [rpc]);
  const rename = useCallback((task: Task, title: string) =>
    mutateBoard(rpc, { [task.id]: { title } }, () => rpc.call("renameTask", { taskId: task.id, title })), [rpc]);
  const hideProject = useCallback((projectId: string, hidden: boolean) => hideBoardProject(rpc, projectId, hidden), [rpc]);
  return { rpc, tasks: shown.shown, loading: shown.tasks === null, mutate, rename, hiddenProjects: shown.shownHidden, hideProject, linkedThreadIds: shown.linkedThreadIds };
}
