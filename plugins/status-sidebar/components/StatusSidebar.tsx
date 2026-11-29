import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type FormEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import {
  UrlLink,
  useBbNavigate,
  useRealtime,
  useSdk,
  useRpc,
  useSidebarThreadDraftIds,
  experimental_useSidebarThreads as useSidebarThreads,
  type PluginSidebarThread,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import { Icon, type IconName } from "./ui/icon";
import { Input } from "./ui/input";
import { ThreadRow } from "./ThreadRow";
import { SidebarRow } from "./SidebarRow";
import { SectionContextMenu, type SectionMenuAction } from "./SectionMenu";
import { useSnoozedThreads } from "../hooks/useSnoozedThreads";
import { useSandboxStatuses } from "../hooks/useSandboxStatuses";
import { useChannels } from "../hooks/useChannels";
import { useAgents } from "../hooks/useAgents";
import { useShortcutSlots } from "../hooks/useShortcutSlots";
import { useIntegrations } from "../hooks/useIntegrations";
import type { rpcContract } from "../server";
import {
  GENERAL_THREAD_ORDER_SCOPE,
  STATUS_ALL_THREAD_ORDER_SCOPE,
  useWorkspaceThreadOrders,
} from "../hooks/useWorkspaceThreadOrders";
import { useWorkspaces } from "../hooks/useWorkspaces";
import {
  PROJECT_WORKSPACE_DRAG_TYPE,
  THREAD_WORKSPACE_DRAG_TYPE,
  WORKSPACE_REORDER_DRAG_TYPE,
  type AgentSidebarSnapshot,
  type ChannelSummary,
  type SandboxThreadStatus,
  type SettledThreadSafety,
  type SidebarWorkspace,
  type ThreadTaskRun,
} from "../shared";
import {
  followSelectedBucket,
  focusGroup,
  resolveThreadPresentation,
  type ThreadPresentation,
  hasUnseenFailure,
  sortFocusThreads,
  isCleanupCandidate,
  attentionWakeIds,
  bucketForThread,
  dropPlacementForEvent,
  matchesSearch,
  mostNeedyStatus,
  moveThreadIds,
  statusForThread,
  threadTitle,
  type DropPlacement,
  type SidebarBucket,
  type ThreadStatusBucket,
} from "../lib/sidebar-model";
import { cn } from "../lib/utils";
import {
  persistViewOptions,
  readViewOptions,
  RECENT_HOURS,
  type GroupDimension,
  type SidebarViewOptions,
} from "../lib/sidebar-view";
import {
  buildSidebarTree,
  countTreeThreads,
  mergeManualOrder,
  sortThreadsBy,
  type SidebarGroupKey,
  type SidebarTreeNode,
} from "../lib/sidebar-tree";
import { CANONICAL_TONE_ORDER, STATUS_DESIGN, TONE_PALETTE } from "../lib/status-colors";
import {
  ThreadRowActionsContext,
  useStableCallback,
  type ThreadRowActions,
} from "../lib/thread-row-actions";

const AUTO_COLLAPSE_KEYS = new Set(["focus:current", "focus:library", "focus:settled"]);
const AUTO_COLLAPSE_MS = 20_000;
const isThreadChildrenKey = (key: string) => key.startsWith("thread-children:");
const isAutoCollapseKey = (key: string) =>
  AUTO_COLLAPSE_KEYS.has(key) || isThreadChildrenKey(key);
const defaultCollapsed = (key: string) =>
  isThreadChildrenKey(key) ||
  ["status:active", "status:snoozed", "status:archived", "focus:current", "focus:library", "focus:settled"].includes(key);

const COLLAPSE_STORAGE_KEY = "status-sidebar:hierarchy-collapse:v1";
const AGENT_PROFILES_CHANNELS_ROUTE = "/plugins/agent-profiles/channels";

function channelPanelHref(subPath: string) {
  return `${AGENT_PROFILES_CHANNELS_ROUTE}/${encodeURIComponent(subPath)}`;
}

function channelIdForPathname(pathname: string): string | null {
  const prefix = `${AGENT_PROFILES_CHANNELS_ROUTE}/`;
  if (!pathname.startsWith(prefix)) return null;
  const segment = pathname.slice(prefix.length).split("/")[0];
  if (!segment || segment === "new") return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function useActiveChannelId() {
  const [pathname, setPathname] = useState(() => window.location.pathname);
  useEffect(() => {
    const syncPathname = () => setPathname(window.location.pathname);
    const navigation = (
      window as Window & { navigation?: EventTarget }
    ).navigation;
    window.addEventListener("popstate", syncPathname);
    navigation?.addEventListener("navigatesuccess", syncPathname);
    return () => {
      window.removeEventListener("popstate", syncPathname);
      navigation?.removeEventListener("navigatesuccess", syncPathname);
    };
  }, []);
  return channelIdForPathname(pathname);
}

const statusSections: readonly { bucket: SidebarBucket; label: string }[] = [
  { bucket: "pinned", label: "Pinned" },
  { bucket: "unread", label: "Unread" },
  { bucket: "drafting", label: "Drafting" },
  { bucket: "needs-input", label: "Needs input" },
  { bucket: "recent", label: "Recent" },
  { bucket: "idle", label: "Idle" },
  { bucket: "active", label: "Working" },
  { bucket: "archived", label: "Archived" },
];

const statusSectionIcon: Record<SidebarBucket, IconName> = {
  pinned: "Pin",
  unread: "CircleCheck",
  active: "CircleDashed",
  "needs-input": "CircleQuestion",
  drafting: "Edit",
  recent: "Clock",
  idle: "Circle",
  archived: "Archive",
};

function readCollapsed(): Record<string, boolean> {
  try {
    const parsed = JSON.parse(
      window.localStorage.getItem(COLLAPSE_STORAGE_KEY) ?? "{}",
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
      ),
    );
  } catch {
    return {};
  }
}

function useCollapsedHierarchy() {
  const [collapsed, setCollapsed] =
    useState<Record<string, boolean>>(() => {
      const saved = readCollapsed();
      // Auto-collapse focus bands and sub-agent drawers always start collapsed.
      for (const key of Object.keys(saved)) {
        if (isAutoCollapseKey(key)) delete saved[key];
      }
      return saved;
    });
  const setKey = (key: string, value: boolean) => {
    setCollapsed((current) => {
      if ((current[key] ?? defaultCollapsed(key)) === value) return current;
      const next = { ...current, [key]: value };
      if (!isAutoCollapseKey(key)) {
        try {
          window.localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // Ignore storage quota errors.
        }
      }
      return next;
    });
  };
  const toggle = (key: string) => {
    setCollapsed((current) => {
      const next = { ...current };
      next[key] = !(current[key] ?? defaultCollapsed(key));
      if (!isAutoCollapseKey(key)) {
        try {
          window.localStorage.setItem(
            COLLAPSE_STORAGE_KEY,
            JSON.stringify(next),
          );
        } catch {
          // Keep the in-memory interaction working when browser storage is full
          // or unavailable; persistence is a convenience, not a prerequisite.
        }
      }
      return next;
    });
  };
  return { collapsed, toggle, setKey };
}

function useStickyAttention() {
  const rpc = useRpc<typeof rpcContract>();
  const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    let alive = true;
    const load = () => {
      void rpc.call("listStickyAttention", null).then(
        (res) => {
          if (alive) setIds(new Set(res.threadIds));
        },
        () => undefined,
      );
    };
    load();
    return () => {
      alive = false;
    };
  }, [rpc]);
  useRealtime("sticky-attention-changed", () => {
    void rpc.call("listStickyAttention", null).then(
      (res) => setIds(new Set(res.threadIds)),
      () => undefined,
    );
  });
  const keep = useStableCallback((threadId: string) => {
    setIds((current) => {
      if (current.has(threadId)) return current;
      const next = new Set(current);
      next.add(threadId);
      return next;
    });
    void rpc.call("markStickyAttention", { threadId }).catch(() => undefined);
  });
  const dismiss = useStableCallback((threadId: string, taskId: string | null) => {
    setIds((current) => {
      if (!current.has(threadId)) return current;
      const next = new Set(current);
      next.delete(threadId);
      return next;
    });
    void rpc.call("dismissAttention", { threadId, taskId }).catch(() => undefined);
  });
  return { ids, keep, dismiss };
}

function useThreadTaskRuns(enabled: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const [runs, setRuns] = useState<ReadonlyMap<string, ThreadTaskRun>>(() => new Map());
  useEffect(() => {
    if (!enabled) {
      setRuns(new Map());
      return;
    }
    let alive = true;
    const load = (fresh = false) => {
      void rpc.call("listThreadTaskRuns", fresh ? { fresh: true } : null).then(
        (res) => {
          if (!alive) return;
          setRuns(new Map(res.runs.map((run) => [run.threadId, run])));
        },
        () => undefined,
      );
    };
    load(false);
    const interval = window.setInterval(() => load(true), 30_000);
    return () => {
      alive = false;
      window.clearInterval(interval);
    };
  }, [enabled, rpc]);
  useRealtime("tasks-changed", () => {
    if (!enabled) return;
    void rpc.call("listThreadTaskRuns", { fresh: true }).then(
      (res) => setRuns(new Map(res.runs.map((run) => [run.threadId, run]))),
      () => undefined,
    );
  });
  return runs;
}

function threadChildrenCollapseKey(threadId: string) {
  return `thread-children:${threadId}`;
}

function hasDescendantThread(
  rootId: string,
  targetId: string | null,
  childrenByParent: ReadonlyMap<string, readonly PluginSidebarThread[]>,
): boolean {
  if (!targetId) return false;
  const pending = [...(childrenByParent.get(rootId) ?? [])];
  const seen = new Set<string>([rootId]);
  while (pending.length > 0) {
    const child = pending.shift()!;
    if (child.id === targetId) return true;
    if (seen.has(child.id)) continue;
    seen.add(child.id);
    pending.push(...(childrenByParent.get(child.id) ?? []));
  }
  return false;
}

function nodeContainsThread(
  node: SidebarTreeNode,
  targetId: string | null,
  childrenByParent: ReadonlyMap<string, readonly PluginSidebarThread[]>,
): boolean {
  if (!targetId) return false;
  if (node.threads.some((t) => t.id === targetId || hasDescendantThread(t.id, targetId, childrenByParent))) {
    return true;
  }
  if (node.children) {
    return node.children.some((child) => nodeContainsThread(child, targetId, childrenByParent));
  }
  return false;
}

function CollapsibleBody({
  open,
  className,
  children,
}: {
  open: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [rendered, setRendered] = useState(open);
  useEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    const timer = window.setTimeout(() => setRendered(false), 160);
    return () => window.clearTimeout(timer);
  }, [open]);
  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-150 ease-out",
        open ? "grid-rows-[1fr] opacity-100" : "pointer-events-none grid-rows-[0fr] opacity-0",
        className,
      )}
      aria-hidden={!open || undefined}
    >
      <div className="min-h-0 overflow-hidden">{rendered ? children : null}</div>
    </div>
  );
}


function ThreadStatusSummary({
  threads,
  statusByThreadId,
  presentationByThreadId,
}: {
  threads: readonly PluginSidebarThread[];
  statusByThreadId: ReadonlyMap<string, ThreadStatusBucket>;
  presentationByThreadId?: ReadonlyMap<string, ThreadPresentation>;
}) {
  if (presentationByThreadId) {
    const segments = CANONICAL_TONE_ORDER.flatMap((tone) => {
      const count = threads.filter((thread) => presentationByThreadId.get(thread.id)?.tone === tone).length;
      if (count === 0) return [];
      const palette = TONE_PALETTE[tone];
      return [{ key: tone, count, label: palette.label, className: palette.pillClass }];
    });
    if (segments.length === 0) return null;
    return (
      <span
        aria-label={segments.map((s) => `${s.count} ${s.label}`).join(", ")}
        className="inline-flex h-4 overflow-hidden rounded-full"
      >
        {segments.map((segment) => (
          <span
            key={segment.key}
            data-tone={segment.key}
            className={cn(
              "inline-flex min-w-4 items-center justify-center px-1 text-[10px] font-medium leading-none tabular-nums",
              segment.className,
            )}
          >
            {segment.count}
          </span>
        ))}
      </span>
    );
  }
  const segments = STATUS_DESIGN.flatMap((design) => {
    const count = threads.filter(
      (thread) => statusByThreadId.get(thread.id) === design.status,
    ).length;
    return count > 0 ? [{ ...design, count }] : [];
  });
  if (segments.length === 0) return null;
  return (
    <span
      aria-label={segments
        .map((segment) => `${segment.count} ${segment.label}`)
        .join(", ")}
      className="inline-flex h-4 overflow-hidden rounded-full"
    >
      {segments.map((segment) => (
        <span
          key={segment.status}
          data-status-count={segment.status}
          className={cn(
            "inline-flex min-w-4 items-center justify-center border-e border-sidebar-border/50 px-1 text-[9px] font-medium tabular-nums last:border-e-0",
            segment.className,
          )}
          style={segment.style}
        >
          {segment.count}
        </span>
      ))}
    </span>
  );
}

export function StatusSidebar({
  activeThreadId,
  onNavigate,
  searchQuery,
}: PluginThreadListProps) {
  const { status, threads: sidebarThreads, projects, experimental_archived: archive } = useSidebarThreads({ experimental_lifecycles: ["active", "archived"] });
  const { data: integrationPreferences } = useIntegrations();
  const botsEnabled = integrationPreferences?.values.agentsIntegration === true;
  const tasksEnabled = integrationPreferences?.values.tasksIntegration === true;
  const channelSnapshot = useChannels();
  const agentSnapshot = useAgents();
  const channels = botsEnabled ? channelSnapshot : null;
  const agents = botsEnabled ? agentSnapshot : null;
  const threads = useMemo(
    () => sidebarThreads.filter((thread) => !agents?.excludedThreadIds.includes(thread.id)),
    [sidebarThreads, agents],
  );
  const rpc = useRpc<typeof rpcContract>();
  const [activeTab, setActiveTab] = useState<"code" | "bots">("code");
  const [agentError, setAgentError] = useState<string | null>(null);
  const [openingAgentId, setOpeningAgentId] = useState<string | null>(null);
  const visibleTab = botsEnabled ? activeTab : "code";
  const activeChannelId = useActiveChannelId();
  const navigate = useBbNavigate();
  useEffect(() => {
    if (activeChannelId || (activeThreadId && agents?.agents.some((agent) => agent.dmThreadId === activeThreadId))) {
      setActiveTab("bots");
    } else if (activeThreadId && !agents?.excludedThreadIds.includes(activeThreadId)) {
      setActiveTab("code");
    }
  }, [activeChannelId, activeThreadId, agents]);
  const openAgent = useStableCallback(async (profileId: string) => {
    if (openingAgentId) return;
    setAgentError(null);
    // A known DM opens at once, like a thread row. The server round trip still runs behind it to
    // unarchive or repair the DM, and moves there only if it answers with a different thread.
    const knownThreadId = agents?.agents.find((agent) => agent.id === profileId)?.dmThreadId ?? null;
    if (knownThreadId) {
      setActiveTab("bots");
      openThread(knownThreadId, false);
    } else {
      setOpeningAgentId(profileId);
    }
    try {
      const { threadId } = await rpc.call("openAgent", { profileId });
      if (threadId === knownThreadId) return;
      setActiveTab("bots");
      openThread(threadId, false);
    } catch (cause) {
      setAgentError(cause instanceof Error ? cause.message : "Could not open agent DM.");
    } finally {
      setOpeningAgentId(null);
    }
  });
  const sdk = useSdk();
  const snoozed = useSnoozedThreads();
  const workspaceState = useWorkspaces();
  const draftThreadIds = useSidebarThreadDraftIds();
  const workspaceIds = useMemo(
    () => workspaceState.workspaces.map((workspace) => workspace.id),
    [workspaceState.workspaces],
  );
  const threadOrders = useWorkspaceThreadOrders(workspaceIds);
  const collapseState = useCollapsedHierarchy();
  const taskRunsByThreadId = useThreadTaskRuns(tasksEnabled);
  const stickyAttention = useStickyAttention();
  const [settledSafetyByThreadId, setSettledSafetyByThreadId] = useState<ReadonlyMap<string, SettledThreadSafety>>(() => new Map());
  const [settledArchiving, setSettledArchiving] = useState(false);
  // The host renders the opened thread in the same task as the navigation,
  // which can take hundreds of milliseconds. Highlight the clicked row first,
  // let the browser paint it, then navigate, so the click answers at once.
  const [openingThreadId, setOpeningThreadId] = useState<string | null>(null);
  const selectedThreadId = openingThreadId ?? activeThreadId;
  useLayoutEffect(() => {
    setOpeningThreadId(null);
  }, [activeThreadId]);
  useEffect(() => {
    if (!openingThreadId) return;
    // A navigation that never lands must not leave the highlight behind.
    const timer = window.setTimeout(() => setOpeningThreadId(null), 3_000);
    return () => window.clearTimeout(timer);
  }, [openingThreadId]);
  const openThread = useStableCallback((threadId: string, split: boolean) => {
    const clicked = threads.find((t) => t.id === threadId);
    if (
      clicked &&
      clicked.isUnread &&
      !clicked.parentThreadId &&
      !clicked.lifecycleOwnerThreadId &&
      !taskRunsByThreadId.has(threadId)
    ) {
      // Peeking at an unread chat keeps it in Needs you until replied, snoozed, or dismissed.
      stickyAttention.keep(threadId);
    }
    if (split || threadId === activeThreadId) {
      navigate.toThread(threadId, { split });
      onNavigate();
      return;
    }
    flushSync(() => setOpeningThreadId(threadId));
    requestAnimationFrame(() => {
      window.setTimeout(() => {
        navigate.toThread(threadId, { split: false });
        onNavigate();
      }, 0);
    });
  });
  const renameThread = useStableCallback(async (threadId: string, title: string) => {
    await sdk.threads.update({ threadId, title });
  });
  const setThreadSnoozed = useStableCallback((threadId: string, untilAt: number | null) => {
    void snoozed.setSnoozed(threadId, untilAt);
  });
  const toggleThreadChildren = useStableCallback((threadId: string) =>
    collapseState.toggle(threadChildrenCollapseKey(threadId)),
  );
  const rowActions = useMemo<ThreadRowActions>(
    () => ({
      open: openThread,
      rename: renameThread,
      setSnoozed: setThreadSnoozed,
      dismissAttention: stickyAttention.dismiss,
      toggleChildren: toggleThreadChildren,
      tasksEnabled,
    }),
    [
      openThread,
      renameThread,
      setThreadSnoozed,
      stickyAttention.dismiss,
      toggleThreadChildren,
      tasksEnabled,
    ],
  );
  const [view, setView] = useState(readViewOptions);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);
  const changeView = useStableCallback((next: SidebarViewOptions) => {
    setView(next);
    persistViewOptions(next);
  });
  useEffect(() => {
    if (integrationPreferences?.values.projectsIntegration === false && (view.group === "workspace" || view.subgroup === "workspace")) {
      changeView({ ...view, group: "status", subgroup: null });
    }
  }, [integrationPreferences?.values.projectsIntegration, view]);
  const [draggedHeader, setDraggedHeader] = useState<DraggedHeader | null>(null);
  const [deletingWorkspace, setDeletingWorkspace] = useState<SidebarWorkspace | null>(null);
  const [workspaceEditor, setWorkspaceEditor] = useState<
    | { kind: "create" }
    | { kind: "rename"; workspace: SidebarWorkspace }
    | null
  >(null);

  const projectNameById = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const explicitProjectIds = useMemo(
    () =>
      new Set(
        projects
          .filter((project) => !project.isPersonal)
          .map((project) => project.id),
      ),
    [projects],
  );
  const standaloneThreadIds = useMemo(
    () =>
      new Set(
        threads
          .filter((thread) => !explicitProjectIds.has(thread.projectId))
          .map((thread) => thread.id),
      ),
    [explicitProjectIds, threads],
  );

  const standaloneWorkspaceByThreadId = useMemo(() => {
    const threadById = new Map(threads.map((thread) => [thread.id, thread]));
    const resolved = new Map<string, string | null>();
    const resolve = (threadId: string, seen: Set<string>): string | null => {
      if (resolved.has(threadId)) return resolved.get(threadId) ?? null;
      const explicit = workspaceState.threadWorkspaceById.get(threadId);
      if (explicit) {
        resolved.set(threadId, explicit);
        return explicit;
      }
      if (seen.has(threadId)) return null;
      seen.add(threadId);
      const parentId = threadById.get(threadId)?.parentThreadId;
      const inherited =
        parentId && standaloneThreadIds.has(parentId)
          ? resolve(parentId, seen)
          : null;
      resolved.set(threadId, inherited);
      return inherited;
    };
    for (const threadId of standaloneThreadIds) resolve(threadId, new Set());
    return resolved;
  }, [standaloneThreadIds, threads, workspaceState.threadWorkspaceById]);

  const sandboxCandidates = useMemo(
    () =>
      threads.map((thread) => ({
        threadId: thread.id,
        hostId: thread.host?.id ?? null,
      })),
    [threads],
  );
  const sandboxStatuses = useSandboxStatuses(
    sandboxCandidates,
    // Host state is re-read fresh on every poll, so this key only needs to
    // capture which threads/hosts are relevant, not per-turn activity
    // (updatedAt, indicator) — those changed on every message and re-fired
    // the poll continuously. Sorted, since activity also reorders `threads`.
    threads
      .map((thread) => `${thread.id}:${thread.host?.id ?? ""}:${thread.isArchived}`)
      .sort()
      .join("\0"),
  );
  const wakeIds = useMemo(() => attentionWakeIds(threads), [threads]);
  const snoozedUntilById = useMemo(() => new Map(
    [...snoozed.untilByThreadId].filter(([id]) => !wakeIds.has(id)),
  ), [snoozed.untilByThreadId, wakeIds]);
  const wakeAttempts = useRef(new Map<string, number>());
  // Persist the wake so resolving a question cannot hide the thread again.
  useEffect(() => {
    for (const id of wakeIds) {
      if (snoozed.untilByThreadId.has(id) && wakeAttempts.current.get(id) !== snoozed.untilByThreadId.get(id)) {
        wakeAttempts.current.set(id, snoozed.untilByThreadId.get(id)!);
        void snoozed.setSnoozed(id, null);
      }
    }
  }, [wakeIds, snoozed.untilByThreadId, snoozed.setSnoozed]);

  const childrenByParent = useMemo(() => {
    const present = new Set(threads.map((thread) => thread.id));
    const map = new Map<string, PluginSidebarThread[]>();
    for (const thread of threads) {
      const parentId = thread.parentThreadId;
      if (!parentId || !present.has(parentId) || thread.isArchived || snoozedUntilById.has(thread.id)) continue;
      const siblings = map.get(parentId);
      if (siblings) siblings.push(thread);
      else map.set(parentId, [thread]);
    }
    return map;
  }, [threads, snoozedUntilById]);
  const childIds = useMemo(
    () =>
      new Set(
        [...childrenByParent.values()].flatMap((children) =>
          children.map((thread) => thread.id),
        ),
      ),
    [childrenByParent],
  );
  const topThreads = useMemo(
    () => threads.filter((thread) => !childIds.has(thread.id)),
    [childIds, threads],
  );

  const selectedStatusRef = useRef<{
    threadId: string;
    status: ThreadStatusBucket;
  } | null>(null);
  const selectedThread = threads.find((thread) => thread.id === activeThreadId);
  if (!selectedThread || activeThreadId === null) {
    selectedStatusRef.current = null;
  } else {
    const naturalStatus = statusForThread(selectedThread, draftThreadIds.has(selectedThread.id), view.recentHours, now);
    const previous = selectedStatusRef.current;
    selectedStatusRef.current = {
      threadId: activeThreadId,
      status:
        previous?.threadId === activeThreadId && !(selectedThread.activity.backgroundCommands > 0 && selectedThread.status === "idle")
          ? followSelectedBucket(previous.status, naturalStatus)
          : naturalStatus,
    };
  }

  const statusByThreadId = useMemo(
    () =>
      new Map(
        threads.map((thread) => {
          const naturalStatus = view.group === "focus" && hasUnseenFailure(thread) ? "needs-input" : statusForThread(
            view.group === "focus" ? { ...thread, updatedAt: thread.latestAttentionAt } : thread,
            draftThreadIds.has(thread.id),
            view.recentHours,
            now,
          );
          const retainSelected =
            thread.id === activeThreadId &&
            !thread.isPinned &&
            !snoozedUntilById.has(thread.id);
          return [
            thread.id,
            view.group !== "focus" && retainSelected && selectedStatusRef.current?.threadId === thread.id
              ? selectedStatusRef.current.status
              : naturalStatus,
          ] as const;
        }),
      ),
    [activeThreadId, draftThreadIds, snoozedUntilById, searchQuery, threads, view.recentHours, view.group, now],
  );
  const effectiveStatusByThreadId = useMemo(() => {
    const gather = (
      id: string,
      statuses: ThreadStatusBucket[],
      seen: Set<string>,
    ) => {
      if (seen.has(id)) return;
      seen.add(id);
      for (const child of childrenByParent.get(id) ?? []) {
        statuses.push(statusByThreadId.get(child.id) ?? "idle");
        gather(child.id, statuses, seen);
      }
    };
    const result = new Map<string, ThreadStatusBucket>();
    for (const thread of threads) {
      const statuses: ThreadStatusBucket[] = [
        statusByThreadId.get(thread.id) ?? "idle",
      ];
      gather(thread.id, statuses, new Set());
      const attention = view.group === "focus" ? statuses.find((status) => status === "needs-input") ?? statuses.find((status) => status === "unread") : undefined;
      result.set(thread.id, attention ?? mostNeedyStatus(statuses));
    }
    return result;
  }, [childrenByParent, statusByThreadId, threads, view.group]);

  const threadMatches = (
    thread: PluginSidebarThread,
    projectName: string,
  ) => {
    if (!searchQuery.trim()) return true;
    if (matchesSearch(thread, searchQuery, projectName)) return true;
    const pending = [...(childrenByParent.get(thread.id) ?? [])];
    while (pending.length > 0) {
      const child = pending.shift()!;
      if (matchesSearch(child, searchQuery, projectName)) return true;
      pending.push(...(childrenByParent.get(child.id) ?? []));
    }
    return false;
  };
  const searching = Boolean(searchQuery.trim());
  // One manual order covers every thread, so a drag keeps its place when the
  // grouping changes. Orders saved per workspace by older versions seed it.
  const manualIndex = useMemo(() => {
    const saved = threadOrders.indexByWorkspace.get(STATUS_ALL_THREAD_ORDER_SCOPE);
    if (saved?.size) return saved;
    const merged = new Map<string, number>();
    for (const scope of [...workspaceIds, GENERAL_THREAD_ORDER_SCOPE]) {
      for (const threadId of threadOrders.indexByWorkspace.get(scope)?.keys() ?? []) {
        if (!merged.has(threadId)) merged.set(threadId, merged.size);
      }
    }
    return merged;
  }, [threadOrders.indexByWorkspace, workspaceIds]);
  const sortForView = (candidates: readonly PluginSidebarThread[]) => {
    if (view.group !== "focus" || view.sort === "manual") return sortThreadsBy(view.sort, candidates, effectiveStatusByThreadId, manualIndex);
    return sortFocusThreads(candidates, effectiveStatusByThreadId);
  };

  const projectIdsByWorkspace = useMemo(() => {
    const unassigned = projects
      .filter(
        (project) =>
          !project.isPersonal &&
          !workspaceState.projectWorkspaceById.has(project.id),
      )
      .map((project) => project.id);
    return new Map(
      workspaceState.workspaces.map((workspace) => {
        const listed = workspace.projectIds.filter((projectId) => {
          const assigned = workspaceState.projectWorkspaceById.get(projectId);
          return !assigned || assigned === workspace.id;
        });
        const projectIds = workspace.isDefault
          ? [...listed, ...unassigned.filter((id) => !listed.includes(id))]
          : listed;
        return [workspace.id, projectIds] as const;
      }),
    );
  }, [projects, workspaceState.projectWorkspaceById, workspaceState.workspaces]);
  const projectRank = useMemo(() => {
    const rank = new Map<string, number>();
    for (const projectIds of projectIdsByWorkspace.values()) {
      for (const projectId of projectIds) {
        if (!rank.has(projectId)) rank.set(projectId, rank.size);
      }
    }
    return rank;
  }, [projectIdsByWorkspace]);
  const workspaceById = new Map(
    workspaceState.workspaces.map((workspace, index) => [
      workspace.id,
      { workspace, index },
    ]),
  );
  const workspaceIdForThread = (thread: PluginSidebarThread): string | null =>
    standaloneThreadIds.has(thread.id)
      ? (standaloneWorkspaceByThreadId.get(thread.id) ?? null)
      : (workspaceState.projectWorkspaceById.get(thread.projectId) ??
        workspaceState.defaultWorkspaceId);
  const workspaceIdForProject = (projectId: string) =>
    workspaceState.projectWorkspaceById.get(projectId) ??
    workspaceState.defaultWorkspaceId;

  const presentationByThreadId = useMemo(() => {
    const map = new Map<string, ThreadPresentation>();
    for (const thread of threads) {
      const children = childrenByParent.get(thread.id) ?? [];
      const hasActiveChild = children.some((child) => {
        const cs = effectiveStatusByThreadId.get(child.id) ?? statusByThreadId.get(child.id);
        return cs === "active" || cs === "needs-input";
      });
      map.set(
        thread.id,
        resolveThreadPresentation(thread, effectiveStatusByThreadId.get(thread.id) ?? "idle", {
          taskRun: taskRunsByThreadId.get(thread.id) ?? null,
          hasActiveChild,
          stickyAttention: stickyAttention.ids.has(thread.id),
          now,
        }),
      );
    }
    return map;
  }, [threads, childrenByParent, effectiveStatusByThreadId, statusByThreadId, taskRunsByThreadId, stickyAttention.ids, now]);

  const describe = (
    dimension: GroupDimension,
    thread: PluginSidebarThread,
  ): SidebarGroupKey => {
    if (dimension === "focus") {
      const p = presentationByThreadId.get(thread.id);
      return p
        ? { key: p.band, label: p.bandLabel, rank: p.bandRank }
        : focusGroup(thread, effectiveStatusByThreadId.get(thread.id) ?? "idle", { now });
    }
    if (dimension === "status") {
      const bucket = bucketForThread(
        thread,
        effectiveStatusByThreadId.get(thread.id),
      );
      const rank = statusSections.findIndex((section) => section.bucket === bucket);
      return { key: bucket, label: statusSections[rank]!.label, rank };
    }
    if (dimension === "workspace") {
      const workspaceId = workspaceIdForThread(thread);
      const entry = workspaceId ? workspaceById.get(workspaceId) : undefined;
      return entry
        ? { key: entry.workspace.id, label: entry.workspace.name, rank: entry.index }
        : { key: GENERAL_KEY, label: "General", rank: Number.MAX_SAFE_INTEGER };
    }
    if (standaloneThreadIds.has(thread.id)) {
      return { key: NO_PROJECT_KEY, label: "No project", rank: Number.MAX_SAFE_INTEGER };
    }
    return {
      key: thread.projectId,
      label: projectNameById.get(thread.projectId) ?? "Unknown project",
      rank: projectRank.get(thread.projectId) ?? Number.MAX_SAFE_INTEGER - 1,
    };
  };

  const tree = buildSidebarTree({
    threads: topThreads.filter((thread) =>
      !thread.isArchived && (searching || !snoozedUntilById.has(thread.id)) && threadMatches(
        thread,
        standaloneThreadIds.has(thread.id)
          ? ""
          : (projectNameById.get(thread.projectId) ?? ""),
      ),
    ),
    options: view,
    describe,
    sort: sortForView,
    // Empty workspaces stay visible as drop targets for projects and threads.
    keepEmpty:
      view.group === "workspace" && !searching
        ? workspaceState.workspaces.map((workspace, index) => ({
            key: workspace.id,
            label: workspace.name,
            rank: index,
          }))
        : [],
  });

  const snoozedThreads = topThreads.filter((thread) =>
    !thread.isArchived && snoozedUntilById.has(thread.id),
  );
  const snoozedTree = buildSidebarTree({
    threads: snoozedThreads,
    options: { ...view, group: "status", subgroup: null },
    describe: () => ({ key: "snoozed", label: "Snoozed", rank: 0 }),
    sort: (items) => [...items].sort((left, right) =>
      (snoozedUntilById.get(left.id) ?? 0) - (snoozedUntilById.get(right.id) ?? 0)),
  });
  const matchingArchivedThreads = topThreads.filter((thread) =>
    thread.isArchived && (thread.archivedAt ?? 0) >= now - view.archivedDays * 86_400_000 &&
    threadMatches(thread, standaloneThreadIds.has(thread.id) ? "" : (projectNameById.get(thread.projectId) ?? ""))
  ).sort((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0));
  const archivedThreads = matchingArchivedThreads.slice(0, 50);
  const archivedTree = buildSidebarTree({
    threads: archivedThreads,
    options: { ...view, group: "status", subgroup: null }, describe,
    sort: (items) => [...items].sort((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0)),
    keepEmpty: [{ key: "archived", label: "Archived", rank: statusSections.length - 1 }],
  });
  const isCollapsed = (key: string) =>
    !searching && (collapseState.collapsed[key] ?? defaultCollapsed(key));
  const visibleThreads: PluginSidebarThread[] = [];
  const collectVisible = (nodes: readonly SidebarTreeNode[]) => {
    for (const node of nodes) {
      if (isCollapsed(node.collapseKey)) continue;
      if (node.children) collectVisible(node.children);
      else visibleThreads.push(...node.threads);
    }
  };
  collectVisible(tree);
  collectVisible(snoozedTree);
  collectVisible(archivedTree);
  useShortcutSlots(
    visibleThreads.slice(0, 10).map((thread) => ({
      threadId: thread.id,
      title: threadTitle(thread),
      status:
        effectiveStatusByThreadId.get(thread.id) ??
        statusByThreadId.get(thread.id) ??
        "idle",
    })),
  );

  const settledNode = tree.find((node) => node.collapseKey === "focus:settled");
  const settledExpanded = Boolean(settledNode && !isCollapsed("focus:settled"));
  const settledInspectKey = settledNode ? settledNode.threads.map((t) => t.id).join(",") : "";
  useEffect(() => {
    if (!settledExpanded || !settledNode || settledNode.threads.length === 0) return;
    let alive = true;
    void rpc.call("inspectSettledSafety", {
      threads: settledNode.threads.map((t) => ({
        threadId: t.id,
        environmentPath: t.environment?.path ?? null,
        isWorktree: Boolean(t.environment?.isWorktree),
      })),
    }).then((res) => {
      if (!alive) return;
      setSettledSafetyByThreadId(new Map(res.results.map((r) => [r.threadId, r])));
    }, () => undefined);
    return () => { alive = false; };
  }, [rpc, settledExpanded, settledInspectKey]);

  if (
    status === "loading" ||
    snoozed.status === "loading" ||
    workspaceState.status === "loading"
  ) {
    return null;
  }
  if (
    status === "error" ||
    snoozed.status === "error" ||
    workspaceState.status === "error"
  ) {
    return (
      <p
        role="status"
        className="px-3 py-8 text-center text-xs text-muted-foreground"
      >
        Could not load threads.
      </p>
    );
  }

  const threadChildCollapseProps = {
    isThreadChildrenCollapsed: (threadId: string) =>
      Boolean(isCollapsed(threadChildrenCollapseKey(threadId))),
    onAutoCollapseThreadChildren: (threadId: string) =>
      collapseState.setKey(threadChildrenCollapseKey(threadId), true),
  };
  const reorderEnabled = view.sort === "manual" && !searching;
  const persistManualOrder = (groupIds: readonly string[]) => {
    const allIds = sortThreadsBy(
      "manual",
      topThreads,
      effectiveStatusByThreadId,
      manualIndex,
    ).map((thread) => thread.id);
    void threadOrders.setOrder(
      STATUS_ALL_THREAD_ORDER_SCOPE,
      mergeManualOrder(allIds, groupIds),
    );
  };

  const workspaceOrder = workspaceState.workspaces.map((workspace) => workspace.id);
  const headerDrag: HeaderDragApi = {
    enabled: !searching && integrationPreferences?.values.projectsIntegration === true,
    dragged: draggedHeader,
    start: setDraggedHeader,
    end: () => setDraggedHeader(null),
    reorder: (kind, sourceId, targetId, placement) => {
      setDraggedHeader(null);
      if (kind === "workspace") {
        return workspaceState.reorderWorkspaces(
          moveThreadIds(workspaceOrder, sourceId, targetId, placement),
        );
      }
      const targetWorkspaceId = workspaceIdForProject(targetId);
      if (workspaceIdForProject(sourceId) !== targetWorkspaceId) {
        return workspaceState.assignProject(sourceId, targetWorkspaceId);
      }
      return workspaceState.reorderProjects(
        targetWorkspaceId,
        moveThreadIds(
          projectIdsByWorkspace.get(targetWorkspaceId) ?? [],
          sourceId,
          targetId,
          placement,
        ),
      );
    },
    assignProject: workspaceState.assignProject,
    assignThread: workspaceState.assignThread,
    clearThread: workspaceState.clearThreadWorkspace,
  };

  const targetForNode = (node: SidebarTreeNode): SectionTarget => {
    if (node.dimension === "status" || node.dimension === "focus") return { kind: "status" };
    if (node.dimension === "workspace") {
      const workspace = workspaceById.get(node.key)?.workspace;
      return workspace ? { kind: "workspace", workspace } : { kind: "general" };
    }
    return node.key === NO_PROJECT_KEY
      ? { kind: "no-project" }
      : { kind: "project", projectId: node.key };
  };
  const actionsForTarget = (target: SectionTarget, node: SidebarTreeNode): SectionMenuAction[] => {
    if (target.kind === "status" && node.key === "archived") return [7, 30].map((days) => ({
      key: `archive-${days}`, label: `Archived: past ${days} days`, icon: "Archive" as const,
      onSelect: () => changeView({ ...view, archivedDays: days as 7 | 30 }),
    }));
    if (target.kind === "status" && node.key === "recent") return RECENT_HOURS.map((hours) => ({
      key: `recent-${hours}`, label: `Recent: past ${hours} ${hours === 1 ? "hour" : "hours"}`, icon: "Clock" as const,
      onSelect: () => changeView({ ...view, recentHours: hours }),
    }));
    if (target.kind === "project") {
      return [
        {
          key: "new-thread",
          label: "New thread",
          icon: "MessageSquarePlus",
          onSelect: () =>
            navigate.toCompose({ projectId: target.projectId, focusPrompt: true }),
        },
      ];
    }
    return [];
  };
  const showProjectName =
    view.group !== "project" && view.subgroup !== "project";

  const archiveSafeSettled = async (threadIds: string[]) => {
    if (settledArchiving || threadIds.length === 0) return;
    setSettledArchiving(true);
    try {
      await rpc.call("archiveSafeThreads", { threadIds });
    } finally {
      setSettledArchiving(false);
    }
  };

  const renderNode = (node: SidebarTreeNode, depth: 0 | 1): ReactNode => {
    const target = targetForNode(node);
    const collapsed = Boolean(isCollapsed(node.collapseKey));
    const isSettled = node.collapseKey === "focus:settled";
    const safeSettledIds = isSettled
      ? node.threads.filter((t) => settledSafetyByThreadId.get(t.id)?.safe === true).map((t) => t.id)
      : [];
    const unsafeSettledCount = isSettled
      ? node.threads.filter((t) => settledSafetyByThreadId.get(t.id)?.safe === false).length
      : 0;
    return (
      <GroupSection
        key={node.collapseKey}
        node={node}
        depth={depth}
        target={target}
        icon={iconForNode(node, target)}
        statusByThreadId={statusByThreadId}
        effectiveStatusByThreadId={effectiveStatusByThreadId}
        presentationByThreadId={view.group === "focus" ? presentationByThreadId : undefined}
        collapsed={collapsed}
        autoCollapse={AUTO_COLLAPSE_KEYS.has(node.collapseKey)}
        hasActiveThread={nodeContainsThread(node, selectedThreadId, childrenByParent)}
        onAutoCollapse={() => collapseState.setKey(node.collapseKey, true)}
        onToggle={() => collapseState.toggle(node.collapseKey)}
        headerDrag={headerDrag}
        actions={actionsForTarget(target, node)}
        view={view}
        onViewChange={changeView}
        projectsEnabled={integrationPreferences?.values.projectsIntegration === true}
        archiveHasMore={matchingArchivedThreads.length > 50 || Boolean(archive?.hasNextPage)}
      >
        {node.children ? (
          node.children.map((child) => renderNode(child, 1))
        ) : (
          <>
            {isSettled && safeSettledIds.length > 0 ? (
              <div data-settled-cleanup-bar="" className="mx-2 mb-1 mt-0.5 flex items-center justify-between gap-2 rounded-md border border-border/60 bg-sidebar-accent/40 px-2 py-1 text-[10px] text-muted-foreground">
                <span className="truncate">
                  {safeSettledIds.length} safe to archive{unsafeSettledCount > 0 ? ` · ${unsafeSettledCount} protected` : ""}
                </span>
                <button
                  type="button"
                  disabled={settledArchiving}
                  onClick={() => void archiveSafeSettled(safeSettledIds)}
                  className="shrink-0 rounded bg-sidebar-accent px-1.5 py-0.5 font-medium text-sidebar-foreground hover:bg-sidebar-accent/80 disabled:opacity-50"
                >
                  {settledArchiving ? "Archiving…" : `Archive ${safeSettledIds.length}`}
                </button>
              </div>
            ) : null}
            <ThreadGroups
              focusView={view.group === "focus"}
              twoLineFocusRow={view.group === "focus" && (node.key === "attention" || node.key === "current")}
              now={now}
              threads={node.threads}
              activeThreadId={selectedThreadId}
              statusByThreadId={statusByThreadId}
              effectiveStatusByThreadId={effectiveStatusByThreadId}
              childrenByParent={childrenByParent}
              {...threadChildCollapseProps}
              projectNameById={projectNameById}
              standaloneThreadIds={standaloneThreadIds}
              snoozedUntilById={snoozedUntilById}
              sandboxStatuses={sandboxStatuses}
              taskRunsByThreadId={taskRunsByThreadId}
              presentationByThreadId={view.group === "focus" ? presentationByThreadId : undefined}
              settledSafetyByThreadId={isSettled ? settledSafetyByThreadId : undefined}
              showProjectName={showProjectName}
              reorderEnabled={reorderEnabled}
              workspaceMoveEnabled={!searching && integrationPreferences?.values.projectsIntegration === true}
              onReorder={persistManualOrder}
            />
          </>
        )}
      </GroupSection>
    );
  };

  return (
    <ThreadRowActionsContext.Provider value={rowActions}>
    <div
      className="min-h-0 min-w-0 flex-1 overflow-y-auto px-1.5 pb-3 [scrollbar-gutter:stable]"
    >
      {workspaceState.error ? <p role="alert" className="px-2 py-2 text-xs text-destructive-text">{workspaceState.error} <UrlLink href="/settings/plugins/status-sidebar" className="underline" onClick={onNavigate}>Open settings</UrlLink></p> : null}
      <div id="sidebar-code-panel">
        {tree.map((node) => renderNode(node, 0))}
        {snoozedTree.map((node) => renderNode(node, 0))}
        {archivedTree.map((node) => renderNode(node, 0))}
        {archive?.status === "error" ? <p role="status" className="px-3 py-2 text-xs text-muted-foreground">Could not load archived threads.</p> : null}
        {countTreeThreads(tree) === 0 && snoozedThreads.length === 0 && archivedThreads.length === 0 ? (
          <p role="status" className="px-3 py-8 text-center text-xs text-muted-foreground">
            {searching ? "No threads found" : "No threads yet"}
          </p>
        ) : null}
      </div>
    </div>
    </ThreadRowActionsContext.Provider>
  );
}

const GENERAL_KEY = "__general__";
const NO_PROJECT_KEY = "__none__";

type SectionTarget =
  | { kind: "status" }
  | { kind: "general" }
  | { kind: "no-project" }
  | { kind: "workspace"; workspace: SidebarWorkspace }
  | { kind: "project"; projectId: string };

interface DraggedHeader {
  kind: "workspace" | "project";
  id: string;
}

interface HeaderDragApi {
  enabled: boolean;
  dragged: DraggedHeader | null;
  start: (header: DraggedHeader) => void;
  end: () => void;
  reorder: (
    kind: DraggedHeader["kind"],
    sourceId: string,
    targetId: string,
    placement: DropPlacement,
  ) => Promise<void>;
  assignProject: (projectId: string, workspaceId: string) => Promise<void>;
  assignThread: (threadId: string, workspaceId: string) => Promise<void>;
  clearThread: (threadId: string) => Promise<void>;
}

function iconForNode(node: SidebarTreeNode, target: SectionTarget): IconName {
  switch (target.kind) {
    case "status":
      if (node.dimension === "focus") return node.key === "attention" ? "Mail" : node.key === "current" ? "Layers" : "Folder";
      return node.key === "snoozed" ? "Clock" : statusSectionIcon[node.key as SidebarBucket];
    case "workspace":
    case "general":
      return "Layers";
    case "project":
      return "Folder";
    case "no-project":
      return "MessageSquare";
  }
}

function draggedHeaderFor(target: SectionTarget): DraggedHeader | null {
  if (target.kind === "workspace") {
    return { kind: "workspace", id: target.workspace.id };
  }
  if (target.kind === "project") return { kind: "project", id: target.projectId };
  return null;
}

function GroupSection({
  node,
  depth,
  target,
  icon,
  statusByThreadId,
  effectiveStatusByThreadId,
  presentationByThreadId,
  collapsed,
  autoCollapse = false,
  hasActiveThread = false,
  onAutoCollapse,
  onToggle,
  headerDrag,
  actions,
  view,
  onViewChange,
  projectsEnabled,
  archiveHasMore,
  children,
}: {
  node: SidebarTreeNode;
  depth: 0 | 1;
  target: SectionTarget;
  icon: IconName;
  statusByThreadId: ReadonlyMap<string, ThreadStatusBucket>;
  effectiveStatusByThreadId: ReadonlyMap<string, ThreadStatusBucket>;
  presentationByThreadId?: ReadonlyMap<string, ThreadPresentation>;
  collapsed: boolean;
  autoCollapse?: boolean;
  hasActiveThread?: boolean;
  onAutoCollapse?: () => void;
  onToggle: () => void;
  headerDrag: HeaderDragApi;
  actions: readonly SectionMenuAction[];
  view: SidebarViewOptions;
  onViewChange: (next: SidebarViewOptions) => void;
  projectsEnabled: boolean;
  archiveHasMore: boolean;
  children: ReactNode;
}) {
  const [placement, setPlacement] = useState<DropPlacement | null>(null);
  const [dropTarget, setDropTarget] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const own = draggedHeaderFor(target);
  const dragged = headerDrag.dragged;
  const reorderable = Boolean(
    own && dragged && dragged.kind === own.kind && dragged.id !== own.id,
  );
  // Workspace headers take projects and threads; General takes threads back.
  const accepts = (types: readonly string[]) =>
    target.kind === "workspace"
      ? types.includes(PROJECT_WORKSPACE_DRAG_TYPE) ||
        types.includes(THREAD_WORKSPACE_DRAG_TYPE)
      : target.kind === "general" && types.includes(THREAD_WORKSPACE_DRAG_TYPE);
  const run = (action: Promise<void>) => {
    setMutationError(null);
    void action.catch((reason) => {
      setMutationError(reason instanceof Error ? reason.message : String(reason));
    });
  };
  const summary = new Map(
    node.threads.map((thread) => [
      thread.id,
      effectiveStatusByThreadId.get(thread.id) ??
        statusByThreadId.get(thread.id) ??
        "idle",
    ]),
  );
  const cleanupCount = node.threads.filter((thread) => isCleanupCandidate(thread,
    effectiveStatusByThreadId.get(thread.id) ?? statusByThreadId.get(thread.id) ?? "idle", Date.now())).length;
  const isParent = node.children !== null;
  const label = target.kind === "workspace" ? `${node.label} section` : node.label;
  const autoCollapseTimer = useRef<number | null>(null);
  const cancelAutoCollapse = () => {
    if (autoCollapseTimer.current !== null) {
      window.clearTimeout(autoCollapseTimer.current);
      autoCollapseTimer.current = null;
    }
  };
  const scheduleAutoCollapse = () => {
    if (!autoCollapse || collapsed || hasActiveThread || !onAutoCollapse) return;
    cancelAutoCollapse();
    autoCollapseTimer.current = window.setTimeout(() => {
      autoCollapseTimer.current = null;
      onAutoCollapse();
    }, AUTO_COLLAPSE_MS);
  };
  useEffect(() => {
    if (collapsed || hasActiveThread) {
      cancelAutoCollapse();
      return;
    }
    if (autoCollapse) {
      scheduleAutoCollapse();
    }
    return cancelAutoCollapse;
  }, [collapsed, hasActiveThread, autoCollapse]);
  return (
    <section
      aria-label={label}
      data-reorder-project-id={
        target.kind === "project" ? target.projectId : undefined
      }
      onMouseEnter={cancelAutoCollapse}
      onMouseLeave={scheduleAutoCollapse}
      onFocus={cancelAutoCollapse}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          scheduleAutoCollapse();
        }
      }}
      className={isParent ? "mt-2 first:mt-1" : "mt-1 first:mt-0.5"}
    >
      <SectionContextMenu
        label={node.label}
        actions={actions}
        view={view}
        onViewChange={onViewChange}
        projectsEnabled={projectsEnabled}
      >
        <SidebarSectionHeader
          label={node.label}
          icon={<span title={node.dimension === "focus" && node.key === "attention" ? "Factory proof/decisions, pending input, failures, and unread replies" : undefined}><Icon name={icon} className="size-3.5" aria-hidden="true" /></span>}
          summary={node.dimension === "focus" && (node.key === "library" || node.key === "settled") ? (
            <span className="text-[10px] tabular-nums text-muted-foreground" title={node.key === "settled" ? `${node.threads.length} settled threads (idle ≥ 7d or done). Expand to inspect safe-to-archive cleanup.` : `${node.threads.length} recent threads`}>{node.threads.length}</span>
          ) : node.key === "archived" && target.kind === "status" ? (
            <span className="text-[10px] tabular-nums text-muted-foreground">{node.threads.length}{archiveHasMore ? "+" : ""}</span>
          ) : (
            <ThreadStatusSummary
              threads={node.threads}
              statusByThreadId={summary}
              presentationByThreadId={presentationByThreadId}
            />
          )}
          variant={isParent ? "parent" : "section"}
          depth={depth}
          collapsed={collapsed}
          onClick={onToggle}
          draggable={headerDrag.enabled && own !== null}
          onDragStart={(event) => {
            if (!own || !headerDrag.enabled) return;
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData(
              own.kind === "workspace"
                ? WORKSPACE_REORDER_DRAG_TYPE
                : PROJECT_WORKSPACE_DRAG_TYPE,
              own.id,
            );
            headerDrag.start(own);
          }}
          onDragOver={(event) => {
            if (reorderable) {
              event.preventDefault();
              event.stopPropagation();
              setPlacement(dropPlacementForEvent(event));
              return;
            }
            if (!accepts(Array.from(event.dataTransfer.types))) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            setDropTarget(true);
          }}
          onDragLeave={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
              return;
            }
            setPlacement(null);
            setDropTarget(false);
          }}
          onDrop={(event) => {
            if (reorderable && own && dragged) {
              event.preventDefault();
              event.stopPropagation();
              setPlacement(null);
              run(
                headerDrag.reorder(
                  own.kind,
                  dragged.id,
                  own.id,
                  dropPlacementForEvent(event),
                ),
              );
              return;
            }
            if (!accepts(Array.from(event.dataTransfer.types))) return;
            event.preventDefault();
            event.stopPropagation();
            setDropTarget(false);
            const projectId = event.dataTransfer.getData(PROJECT_WORKSPACE_DRAG_TYPE);
            const threadId = event.dataTransfer.getData(THREAD_WORKSPACE_DRAG_TYPE);
            if (target.kind === "workspace") {
              if (projectId) {
                run(headerDrag.assignProject(projectId, target.workspace.id));
              } else if (threadId) {
                run(headerDrag.assignThread(threadId, target.workspace.id));
              }
            } else if (threadId) {
              run(headerDrag.clearThread(threadId));
            }
          }}
          onDragEnd={() => {
            setPlacement(null);
            setDropTarget(false);
            headerDrag.end();
          }}
          className={cn(
            own && headerDrag.enabled && "cursor-grab active:cursor-grabbing",
            own && dragged?.kind === own.kind && dragged.id === own.id && "opacity-45",
            dropTarget && "bg-sidebar-accent ring-1 ring-primary",
            placement === "before" &&
              "before:absolute before:inset-x-1 before:top-0 before:h-0.5 before:bg-primary",
            placement === "after" &&
              "after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:bg-primary",
          )}
        />
      </SectionContextMenu>
      {mutationError ? (
        <p role="alert" className="px-2 pb-1 text-[10px] text-destructive-text">
          {mutationError}
        </p>
      ) : null}
      <CollapsibleBody open={!collapsed} className={isParent ? "ms-2 ps-1" : undefined}>
        {children}
      </CollapsibleBody>
    </section>
  );
}

function SidebarSectionHeader({
  label,
  icon,
  summary,
  collapsed,
  action,
  variant = "section",
  depth = 0,
  className,
  ...buttonProps
}: {
  label: string;
  icon: ReactNode;
  summary?: ReactNode;
  collapsed: boolean;
  action?: ReactNode;
  /** A parent holds subgroups and reads as the stronger heading. */
  variant?: "parent" | "section";
  depth?: 0 | 1;
} & Omit<ComponentPropsWithoutRef<"button">, "children" | "type">) {
  return (
    // Sticky inside its own <section>, so the next section's header pushes it
    // off. A subgroup header sticks just below its parent's h-8 header.
    // Opaque so rows scroll under it rather than through it.
    <div
      className={cn(
        "group/section-header sticky bg-sidebar",
        depth === 0 ? "top-0 z-30" : "top-8 z-20",
      )}
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        {...buttonProps}
        className={cn(
          "relative flex w-full items-center gap-1.5 rounded-md px-1.5 text-left text-xs",
          variant === "parent"
            ? "h-8 text-sidebar-foreground hover:bg-sidebar-accent/60"
            : "h-7 text-muted-foreground hover:bg-sidebar-accent/50 hover:text-sidebar-foreground",
          className,
        )}
      >
        <span className={cn("shrink-0", variant === "parent" && "text-muted-foreground")}>
          {icon}
        </span>
        <span
          className={cn(
            "min-w-0 truncate",
            variant === "parent" ? "font-semibold" : "font-medium",
          )}
        >
          {label}
        </span>
        {summary}
        <Icon
          name="ChevronDown"
          className={cn(
            "ms-auto size-3 shrink-0 transition-transform",
            collapsed && "-rotate-90",
          )}
          aria-hidden="true"
        />
      </button>
      {action ? (
        <span className="absolute end-6 top-0">{action}</span>
      ) : null}
    </div>
  );
}

// Like thread rows, only the clicked row reacts: it highlights while its DM opens, then stays
// highlighted as the active thread. The other rows keep working instead of dimming.
function isSelectedAgent(agent: { id: string; dmThreadId: string | null }, openingAgentId: string | null, activeThreadId: string | null) {
  if (openingAgentId) return agent.id === openingAgentId;
  return Boolean(agent.dmThreadId) && agent.dmThreadId === activeThreadId;
}

function AgentsSection({
  snapshot, activeThreadId, openingAgentId, error, onOpen, collapsed, onToggle,
}: {
  snapshot: AgentSidebarSnapshot;
  activeThreadId: string | null;
  openingAgentId: string | null;
  error: string | null;
  onOpen: (profileId: string) => void;
  collapsed: boolean;
  autoCollapse?: boolean;
  hasActiveThread?: boolean;
  onAutoCollapse?: () => void;
  onToggle: () => void;
}) {
  const count = snapshot.agents.length;
  return (
    <section aria-label="Agents" className="mt-1 first:mt-0.5">
      <SidebarSectionHeader
        label="Agents"
        icon={<Icon name="Bot" className="size-3.5" aria-hidden="true" />}
        summary={
          <span
            aria-label={`${count} ${count === 1 ? "agent" : "agents"}`}
            data-status-count="agents"
            className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-sidebar-foreground/10 px-1 text-[9px] font-medium tabular-nums text-sidebar-foreground"
          >
            {count}
          </span>
        }
        collapsed={collapsed}
        onClick={onToggle}
      />
      {error ? <p role="alert" className="px-2 text-xs text-destructive">{error}</p> : null}
      {!collapsed ? (
        <div data-sidebar-agent-rail="" className="ms-2 mt-px ps-1">
          <ul className="space-y-px">
            {snapshot.agents.map((agent) => (
              <li key={agent.id} className="relative list-none" data-sidebar-agent-id={agent.id}>
                <button type="button" onClick={() => onOpen(agent.id)}
                  aria-label={`Open ${agent.name}`}
                  aria-current={agent.dmThreadId && agent.dmThreadId === activeThreadId ? "page" : undefined}
                  className={cn("flex h-8 w-full items-center gap-1.5 rounded-md px-2 text-start text-sidebar-foreground outline-none hover:bg-sidebar-accent/60 focus-visible:ring-1 focus-visible:ring-ring",
                    isSelectedAgent(agent, openingAgentId, activeThreadId) && "bg-sidebar-accent")}>
                  <span aria-hidden="true" className="w-5 shrink-0 text-center">{agent.avatar}</span>
                  <span className="min-w-0 flex-1 truncate text-xs">{agent.name}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function ChannelsSection({
  channels,
  activeChannelId,
  collapsed,
  autoCollapse = false,
  hasActiveThread = false,
  onAutoCollapse,
  onToggle,
  view,
  onViewChange,
}: {
  channels: readonly ChannelSummary[];
  activeChannelId: string | null;
  collapsed: boolean;
  autoCollapse?: boolean;
  hasActiveThread?: boolean;
  onAutoCollapse?: () => void;
  onToggle: () => void;
  view: SidebarViewOptions;
  onViewChange: (next: SidebarViewOptions) => void;
}) {
  return (
    <section
      aria-label="Channels"
      className="mt-1 first:mt-0.5"
    >
      <SectionContextMenu label="Channels" view={view} onViewChange={onViewChange}>
      <SidebarSectionHeader
        label="Channels"
        icon={
          <Icon
            name="MessageSquare"
            className="size-3.5"
            aria-hidden="true"
          />
        }
        summary={
          <span
            aria-label={`${channels.length} ${channels.length === 1 ? "channel" : "channels"}`}
            data-status-count="channels"
            className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-sidebar-foreground/10 px-1 text-[9px] font-medium tabular-nums text-sidebar-foreground"
          >
            {channels.length}
          </span>
        }
        collapsed={collapsed}
        onClick={onToggle}
        action={
          <a
            href={channelPanelHref("new")}
            aria-label="New channel"
            title="New channel"
            className="grid size-7 place-items-center rounded-md text-muted-foreground opacity-0 outline-none hover:bg-sidebar-accent/60 hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-ring group-hover/section-header:opacity-100"
          >
            <Icon name="Plus" className="size-3.5" aria-hidden="true" />
          </a>
        }
      />
      </SectionContextMenu>
      {!collapsed ? (
        <div
          data-sidebar-channel-rail=""
          className="ms-2 mt-px ps-1"
        >
          <ul className="space-y-px">
            {channels.length === 0 ? (
              <li className="relative list-none">
                <SidebarRow
                  anchorProps={{
                    href: channelPanelHref("new"),
                    "aria-label": "New channel",
                  }}
                >
                  <span className="pointer-events-none relative grid size-5 shrink-0 place-items-center text-muted-foreground">
                    <Icon
                      name="Plus"
                      className="size-3.5"
                      aria-hidden="true"
                    />
                  </span>
                  <span className="pointer-events-none relative min-w-0 flex-1 truncate text-xs text-muted-foreground">
                    New channel
                  </span>
                </SidebarRow>
              </li>
            ) : (
              channels.map((channel) => {
                const selected = channel.id === activeChannelId;
                return (
                  <li
                    key={channel.id}
                    data-sidebar-channel-id={channel.id}
                    className="relative list-none"
                  >
                    <SidebarRow
                      anchorProps={{
                        href: channelPanelHref(channel.id),
                        "aria-label": `Open #${channel.name}`,
                        "aria-current": selected ? "page" : undefined,
                        title: `${channel.memberCount} ${channel.memberCount === 1 ? "member" : "members"}`,
                      }}
                      isSelected={selected}
                    >
                      <span
                        className={cn("pointer-events-none relative min-w-0 flex-1 truncate text-xs text-sidebar-foreground", channel.unread && "font-semibold")}
                        title={channel.name}
                      >
                        {channel.name}
                      </span>
                      <span className="pointer-events-none relative flex max-w-24 shrink-0 items-center gap-1 text-[10px] text-muted-foreground @max-[22rem]/thread-row:hidden">
                        {channel.memberCount}{" "}
                        {channel.memberCount === 1 ? "member" : "members"}
                      </span>
                    </SidebarRow>
                  </li>
                );
              })
            )}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

interface ThreadGroupsProps {
  focusView?: boolean;
  twoLineFocusRow?: boolean;
  now?: number;
  threads: readonly PluginSidebarThread[];
  activeThreadId: string | null;
  statusByThreadId: ReadonlyMap<string, ThreadStatusBucket>;
  effectiveStatusByThreadId: ReadonlyMap<string, ThreadStatusBucket>;
  childrenByParent: ReadonlyMap<string, readonly PluginSidebarThread[]>;
  isThreadChildrenCollapsed: (threadId: string) => boolean;
  onAutoCollapseThreadChildren: (threadId: string) => void;
  projectNameById: ReadonlyMap<string, string>;
  standaloneThreadIds: ReadonlySet<string>;
  snoozedUntilById: ReadonlyMap<string, number>;
  sandboxStatuses: ReadonlyMap<string, SandboxThreadStatus>;
  taskRunsByThreadId?: ReadonlyMap<string, ThreadTaskRun>;
  presentationByThreadId?: ReadonlyMap<string, ThreadPresentation>;
  settledSafetyByThreadId?: ReadonlyMap<string, SettledThreadSafety>;
  onReorder: (threadIds: readonly string[]) => void;
  showProjectName?: boolean;
  reorderEnabled?: boolean;
  /** Lets threads without a project be dragged onto a workspace header. */
  workspaceMoveEnabled?: boolean;
}

function ThreadGroups(props: ThreadGroupsProps) {
  const { threads, onReorder } = props;
  const orderedIds = threads.map((thread) => thread.id);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    threadId: string;
    placement: DropPlacement;
  } | null>(null);
  const reorder = (targetId: string, placement: DropPlacement) => {
    if (!draggedId || draggedId === targetId) return;
    onReorder(moveThreadIds(orderedIds, draggedId, targetId, placement));
  };
  // Stable, so memoized rows are not re-rendered by a new closure each time.
  const onDragStart = useStableCallback((threadId: string) => {
    setDraggedId(threadId);
    setDropTarget(null);
  });
  const onDragOver = useStableCallback(
    (threadId: string, placement: DropPlacement) => {
      const next =
        draggedId && draggedId !== threadId
          ? { threadId, placement }
          : null;
      // dragover fires continuously; only re-render when the target moves.
      setDropTarget((current) =>
        current?.threadId === next?.threadId &&
        current?.placement === next?.placement
          ? current
          : next,
      );
    },
  );
  const onDrop = useStableCallback(
    (threadId: string, placement: DropPlacement) => {
      reorder(threadId, placement);
      setDraggedId(null);
      setDropTarget(null);
    },
  );
  const onDragEnd = useStableCallback(() => {
    setDraggedId(null);
    setDropTarget(null);
  });
  return <ThreadRows {...props} draggedId={draggedId} dropTarget={dropTarget}
    onDragStart={onDragStart} onDragOver={onDragOver} onDrop={onDrop} onDragEnd={onDragEnd} />;
}

function ThreadRows({
  threads,
  focusView = false,
  twoLineFocusRow = false,
  now = Date.now(),
  statusByThreadId,
  effectiveStatusByThreadId,
  activeThreadId,
  childrenByParent,
  isThreadChildrenCollapsed,
  onAutoCollapseThreadChildren,
  projectNameById,
  standaloneThreadIds,
  snoozedUntilById,
  sandboxStatuses,
  taskRunsByThreadId,
  presentationByThreadId,
  settledSafetyByThreadId,
  showProjectName = false,
  reorderEnabled = true,
  workspaceMoveEnabled = true,
  draggedId,
  dropTarget,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: Omit<ThreadGroupsProps, "onReorder"> & {
  draggedId: string | null;
  dropTarget: { threadId: string; placement: DropPlacement } | null;
  onDragStart: (threadId: string) => void;
  onDragOver: (threadId: string, placement: DropPlacement) => void;
  onDrop: (threadId: string, placement: DropPlacement) => void;
  onDragEnd: () => void;
}) {
  return (
    <div className="ms-2 mt-px ps-1">
      <ul className="space-y-px">
        {threads.map((thread) => (
          <Fragment key={thread.id}>
            <ThreadRow
              thread={thread}
              effectiveStatus={effectiveStatusByThreadId.get(thread.id) ?? statusByThreadId.get(thread.id)}
              focusView={focusView}
              twoLineFocusRow={twoLineFocusRow}
              cleanupCandidate={isCleanupCandidate(thread, effectiveStatusByThreadId.get(thread.id) ?? statusByThreadId.get(thread.id) ?? "idle", now)}
              taskRun={taskRunsByThreadId?.get(thread.id)}
              presentation={presentationByThreadId?.get(thread.id)}
              settledSafety={settledSafetyByThreadId?.get(thread.id)}
              projectName={
                projectNameById.get(thread.projectId) ?? "Unknown project"
              }
              showProjectName={showProjectName}
              reorderEnabled={reorderEnabled}
              workspaceMovable={
                workspaceMoveEnabled && standaloneThreadIds.has(thread.id)
              }
              childThreads={childrenByParent.get(thread.id)}
              childrenCollapsed={isThreadChildrenCollapsed(thread.id)}
              childSandboxStatuses={
                childrenByParent.has(thread.id) ? sandboxStatuses : undefined
              }
              isSelected={thread.id === activeThreadId}
              snoozedUntil={snoozedUntilById.get(thread.id) ?? null}
              sandboxStatus={sandboxStatuses.get(thread.id)}
              isDragging={draggedId === thread.id}
              dropPlacement={
                dropTarget?.threadId === thread.id
                  ? dropTarget.placement
                  : null
              }
              onDragStart={onDragStart}
              onDragOver={onDragOver}
              onDrop={onDrop}
              onDragEnd={onDragEnd}
            />
            <SidecarThreads
              focusView={focusView}
              effectiveStatusByThreadId={effectiveStatusByThreadId}
              parentId={thread.id}
              parentProjectId={thread.projectId}
              childrenByParent={childrenByParent}
              isThreadChildrenCollapsed={isThreadChildrenCollapsed}
              onAutoCollapseThreadChildren={onAutoCollapseThreadChildren}
              activeThreadId={activeThreadId}
              projectNameById={projectNameById}
              snoozedUntilById={snoozedUntilById}
              sandboxStatuses={sandboxStatuses}
            />
          </Fragment>
        ))}
      </ul>
    </div>
  );
}

const noop = () => {};

function SidecarThreads({
  focusView,
  effectiveStatusByThreadId,
  parentId,
  parentProjectId,
  childrenByParent,
  isThreadChildrenCollapsed,
  onAutoCollapseThreadChildren,
  activeThreadId,
  projectNameById,
  snoozedUntilById,
  sandboxStatuses,
}: {
  focusView?: boolean;
  effectiveStatusByThreadId: ReadonlyMap<string, ThreadStatusBucket>;
  parentId: string;
  parentProjectId: string;
  childrenByParent: ReadonlyMap<string, readonly PluginSidebarThread[]>;
  isThreadChildrenCollapsed: (threadId: string) => boolean;
  onAutoCollapseThreadChildren: (threadId: string) => void;
  activeThreadId: string | null;
  projectNameById: ReadonlyMap<string, string>;
  snoozedUntilById: ReadonlyMap<string, number>;
  sandboxStatuses: ReadonlyMap<string, SandboxThreadStatus>;
}) {
  const children = childrenByParent.get(parentId) ?? [];
  const collapsed = isThreadChildrenCollapsed(parentId);
  const hasActiveDescendant = hasDescendantThread(parentId, activeThreadId, childrenByParent);
  const autoCollapseTimer = useRef<number | null>(null);
  const cancelAutoCollapse = () => {
    if (autoCollapseTimer.current !== null) {
      window.clearTimeout(autoCollapseTimer.current);
      autoCollapseTimer.current = null;
    }
  };
  const scheduleAutoCollapse = () => {
    if (collapsed || hasActiveDescendant) return;
    cancelAutoCollapse();
    autoCollapseTimer.current = window.setTimeout(() => {
      autoCollapseTimer.current = null;
      onAutoCollapseThreadChildren(parentId);
    }, AUTO_COLLAPSE_MS);
  };
  useEffect(() => {
    if (collapsed || hasActiveDescendant) {
      cancelAutoCollapse();
      return;
    }
    // Start the auto-collapse countdown when opened so an unhovered drawer
    // still collapses back on its own unless actively hovered/focused or active.
    scheduleAutoCollapse();
    return cancelAutoCollapse;
  }, [collapsed, hasActiveDescendant, parentId]);
  if (children.length === 0) return null;
  return (
    <CollapsibleBody open={!collapsed}>
      <ul
        role="group"
        aria-label="Attached agents"
        onMouseEnter={cancelAutoCollapse}
        onMouseLeave={scheduleAutoCollapse}
        onFocus={cancelAutoCollapse}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            scheduleAutoCollapse();
          }
        }}
        className="relative mt-px space-y-px before:absolute before:inset-y-0 before:start-3 before:w-px before:bg-sidebar-border/60 [[aria-label='Attached_agents']_&]:ms-4"
      >
        {children.map((child) => (
          <Fragment key={child.id}>
            <ThreadRow
              thread={child}
              focusView={focusView}
              effectiveStatus={effectiveStatusByThreadId.get(child.id)}
              projectName={
                projectNameById.get(child.projectId) ?? "Unknown project"
              }
              showProjectName={child.projectId !== parentProjectId}
              isSelected={child.id === activeThreadId}
              snoozedUntil={snoozedUntilById.get(child.id) ?? null}
              sandboxStatus={sandboxStatuses.get(child.id)}
              childThreads={childrenByParent.get(child.id)}
              childrenCollapsed={isThreadChildrenCollapsed(child.id)}
              childSandboxStatuses={
                childrenByParent.has(child.id) ? sandboxStatuses : undefined
              }
              isDragging={false}
              dropPlacement={null}
              onDragStart={noop}
              onDragOver={noop}
              onDrop={noop}
              onDragEnd={noop}
              nested
            />
            <SidecarThreads
              focusView={focusView}
              effectiveStatusByThreadId={effectiveStatusByThreadId}
              parentId={child.id}
              parentProjectId={child.projectId}
              childrenByParent={childrenByParent}
              isThreadChildrenCollapsed={isThreadChildrenCollapsed}
              onAutoCollapseThreadChildren={onAutoCollapseThreadChildren}
              activeThreadId={activeThreadId}
              projectNameById={projectNameById}
              snoozedUntilById={snoozedUntilById}
              sandboxStatuses={sandboxStatuses}
            />
          </Fragment>
        ))}
      </ul>
    </CollapsibleBody>
  );
}
