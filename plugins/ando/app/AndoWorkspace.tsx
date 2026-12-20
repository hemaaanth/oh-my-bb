import { useEffect, useMemo, useState } from "react";
import {
  experimental_Icon as BbIcon,
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_useSidebarThreads as useSidebarThreads,
  Markdown,
  ThreadChat,
  useBbNavigate,
  useSdk,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  ANDO_PANEL_PATH,
  type AndoApprovalItem,
  type AndoOutboxDraft,
  type SandboxProviderOption,
} from "../contract.js";
import {
  formatConversationLabel,
  realtimeDotClass,
  useAndoWorkspaceData,
} from "./useAndoData.js";
import { AndoWorkroomsView } from "./AndoWorkrooms.js";

function parseSubPath(subPath?: string): {
  section: "queue" | "outbox" | "workrooms" | "run" | "activity" | "setup";
  targetId: string | null;
} {
  const raw = (subPath ?? "").replace(/^\/+/, "");
  if (!raw) return { section: "queue", targetId: null };
  const [head, ...rest] = raw.split("/");
  const target = rest.length > 0 ? decodeURIComponent(rest.join("/")) : null;
  if (head === "queue") return { section: "queue", targetId: target };
  if (head === "outbox") return { section: "outbox", targetId: target };
  if (head === "workrooms") return { section: "workrooms", targetId: target };
  if (head === "run" && target) return { section: "run", targetId: target };
  if (head === "activity") return { section: "activity", targetId: target };
  if (head === "setup") return { section: "setup", targetId: null };
  return { section: "queue", targetId: null };
}

function rowButtonClass(active: boolean, height: "h-8" | "h-7" = "h-8"): string {
  return `flex ${height} w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
    active
      ? "bg-state-active font-medium text-foreground"
      : "text-foreground hover:bg-state-hover"
  }`;
}

function secondaryRowClass(active: boolean): string {
  return `flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
    active
      ? "bg-state-active text-foreground"
      : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
  }`;
}

export function AndoHeaderTitle({ subPath }: { subPath?: string }) {
  const parsed = parseSubPath(subPath);
  const { links } = useAndoWorkspaceData();

  let subLabel: string | null = null;
  if (parsed.section === "outbox") subLabel = "Drafts";
  else if (parsed.section === "workrooms") subLabel = "Workrooms";
  else if (parsed.section === "activity") subLabel = "Activity";
  else if (parsed.section === "setup") subLabel = "Setup guide";
  else if (parsed.section === "run" && parsed.targetId) {
    const link = links.find((l) => l.bbThreadId === parsed.targetId);
    subLabel = formatConversationLabel(link?.conversationName, "Ando run");
  }

  return (
    <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
      <BbIcon name="ando/ando" className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="shrink-0">Ando</span>
      {subLabel ? (
        <>
          <span className="text-muted-foreground/60" aria-hidden>/</span>
          <span className="truncate font-normal text-muted-foreground">{subLabel}</span>
        </>
      ) : null}
    </div>
  );
}

export function AndoHeaderActions({ subPath }: { subPath?: string }) {
  const navigate = useBbNavigate();
  const parsed = parseSubPath(subPath);
  const { rpc } = useAndoWorkspaceData();

  if (parsed.section === "run" && parsed.targetId) {
    const threadId = parsed.targetId;
    return (
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={async () => {
            await rpc.call("promoteThread", { bbThreadId: threadId });
            navigate.toThread(threadId);
          }}
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs text-foreground transition-colors hover:bg-state-hover"
        >
          <BbIcon name="ArrowUpRight" className="size-3.5 text-muted-foreground" aria-hidden />
          <span>Promote to sidebar</span>
        </button>
        <button
          type="button"
          onClick={() => navigate.toThread(threadId)}
          className="inline-flex h-7 items-center rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
        >
          Full view
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => navigate.experimental_toSettings()}
      className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
    >
      <BbIcon name="Settings" className="size-3.5" aria-hidden />
      <span>Settings</span>
    </button>
  );
}

export function AndoSidebar({ subPath = "" }: Partial<PluginNavPanelProps>) {
  const navigate = useBbNavigate();
  const { status, queue, outbox, links } = useAndoWorkspaceData();
  const parsed = parseSubPath(subPath);
  const go = (sub: string) => navigate.toPluginPanel(ANDO_PANEL_PATH, { subPath: sub });

  const rtState = status?.realtime.state ?? "stopped";
  const agentLabel = status?.identity
    ? `${status.identity.displayName}${status.identity.workspaceName ? ` · ${status.identity.workspaceName}` : ""}`
    : "Not connected";

  return (
    <aside aria-label="Ando" className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-0.5 border-b border-border p-1.5">
        <button
          type="button"
          aria-current={parsed.section === "queue" ? "page" : undefined}
          onClick={() => go("")}
          className={rowButtonClass(parsed.section === "queue")}
        >
          <BbIcon name="Mail" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate">Inbox</span>
          {queue.length > 0 ? (
            <span className="shrink-0 text-[11px] tabular-nums text-warning">{queue.length}</span>
          ) : null}
        </button>

        <button
          type="button"
          aria-current={parsed.section === "outbox" ? "page" : undefined}
          onClick={() => go("outbox")}
          className={rowButtonClass(parsed.section === "outbox")}
        >
          <BbIcon name="EditFile" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate">Drafts</span>
          {outbox.length > 0 ? (
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
              {outbox.length}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          aria-current={parsed.section === "workrooms" ? "page" : undefined}
          onClick={() => go("workrooms")}
          className={rowButtonClass(parsed.section === "workrooms")}
        >
          <BbIcon name="Layers" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate">Workrooms</span>
          {(status?.counts.needsHumanWorkrooms ?? 0) > 0 ? (
            <span className="shrink-0 text-[11px] tabular-nums text-warning">
              {status?.counts.needsHumanWorkrooms}
            </span>
          ) : (status?.counts.activeWorkrooms ?? 0) > 0 ? (
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
              {status?.counts.activeWorkrooms}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          aria-current={parsed.section === "activity" ? "page" : undefined}
          onClick={() => go("activity")}
          className={rowButtonClass(parsed.section === "activity")}
        >
          <BbIcon name="Clock" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate">Activity</span>
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {links.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">No Ando threads yet.</p>
        ) : (
          <ul className="space-y-0.5">
            {links.map((link) => {
              const active = parsed.section === "run" && parsed.targetId === link.bbThreadId;
              const label = formatConversationLabel(link.conversationName);
              const isAttached = link.linkMode === "attached";
              return (
                <li key={link.scopeKey}>
                  <button
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() =>
                      isAttached
                        ? navigate.toThread(link.bbThreadId)
                        : go(`run/${link.bbThreadId}`)
                    }
                    className={rowButtonClass(active)}
                  >
                    <BbIcon
                      name={isAttached ? "Paperclip" : "MessageSquare"}
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    {isAttached ? (
                      <span className="shrink-0 text-[10px] text-muted-foreground">Linked</span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="shrink-0 space-y-0.5 border-t border-border p-1.5">
        <button
          type="button"
          onClick={() => navigate.experimental_toSettings()}
          className={secondaryRowClass(false)}
          title={`Realtime: ${rtState}`}
        >
          <span
            className={`size-2 shrink-0 rounded-full ${realtimeDotClass(rtState)}`}
            aria-hidden
          />
          <span className="min-w-0 flex-1 truncate">{agentLabel}</span>
          <BbIcon name="Settings" className="size-3.5 shrink-0 opacity-70" aria-hidden />
        </button>

        <button
          type="button"
          aria-current={parsed.section === "setup" ? "page" : undefined}
          onClick={() => go("setup")}
          className={secondaryRowClass(parsed.section === "setup")}
        >
          <BbIcon name="FileText" className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">Setup guide</span>
        </button>
      </div>
    </aside>
  );
}

export function AndoWorkspacePage({ subPath }: PluginNavPanelProps) {
  const parsed = parseSubPath(subPath);
  const data = useAndoWorkspaceData();

  if (parsed.section === "setup") {
    return <AndoSetupGuide />;
  }

  if (parsed.section === "run" && parsed.targetId) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">
          <ThreadChat threadId={parsed.targetId} variant="full" layout="contained" />
        </div>
      </div>
    );
  }

  if (parsed.section === "outbox") {
    return (
      <div className="h-full min-h-0 overflow-y-auto">
        <AndoOutboxView drafts={data.outbox} onRefresh={data.refresh} rpc={data.rpc} />
      </div>
    );
  }

  if (parsed.section === "workrooms") {
    return (
      <div className="h-full min-h-0 overflow-hidden">
        <AndoWorkroomsView
          selectedId={parsed.targetId}
          status={data.status}
          rpc={data.rpc}
          onRefreshStatus={data.refresh}
        />
      </div>
    );
  }

  if (parsed.section === "activity") {
    return (
      <div className="h-full min-h-0 overflow-y-auto">
        <AndoActivityView deliveries={data.deliveries} />
      </div>
    );
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <AndoApprovalQueueView
        status={data.status}
        queue={data.queue}
        selectedId={parsed.targetId}
        error={data.error}
        loading={data.loading}
        onRefresh={data.refresh}
        rpc={data.rpc}
      />
    </div>
  );
}

function AndoActivityView(props: {
  deliveries: ReturnType<typeof useAndoWorkspaceData>["deliveries"];
}) {
  const navigate = useBbNavigate();
  return (
    <div className="mx-auto w-full max-w-[760px] px-4 py-5 space-y-4">
      <p className="text-xs text-muted-foreground">
        Recent inbound Ando events and outbound replies.
      </p>
      {props.deliveries.length === 0 ? (
        <div className="rounded-md border border-border bg-surface-recessed/70 px-4 py-6 text-center text-xs text-muted-foreground">
          No activity recorded yet.
        </div>
      ) : (
        <div className="divide-y divide-border rounded-md border border-border bg-surface-recessed/70">
          {props.deliveries.map((row) => (
            <div
              key={row.id}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <div className="min-w-0 flex items-center gap-2">
                <span className="font-mono text-[10px] uppercase text-muted-foreground">
                  {row.direction === "inbound" ? "IN" : "OUT"}
                </span>
                <span className="font-medium text-foreground">{row.eventType}</span>
                <span className="text-muted-foreground">{row.status}</span>
                {row.detail ? (
                  <span className="truncate text-muted-foreground">· {row.detail}</span>
                ) : null}
              </div>
              {row.bbThreadId ? (
                <button
                  type="button"
                  onClick={() => navigate.toThread(row.bbThreadId!)}
                  className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  {row.bbThreadId}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AndoApprovalQueueView(props: {
  status: ReturnType<typeof useAndoWorkspaceData>["status"];
  queue: AndoApprovalItem[];
  selectedId: string | null;
  error: string | null;
  loading: boolean;
  onRefresh: () => Promise<void>;
  rpc: ReturnType<typeof useAndoWorkspaceData>["rpc"];
}) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const sidebar = useSidebarThreads();
  const selected =
    props.queue.find((item) => item.id === props.selectedId) ?? props.queue[0] ?? null;

  const [addendum, setAddendum] = useState("");
  const [actionMode, setActionMode] = useState<"sandbox" | "composer" | "attach" | "manual">(
    "sandbox",
  );
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [selectedSandboxId, setSelectedSandboxId] = useState<string>("auto");
  const [promote, setPromote] = useState(false);
  const [manualReply, setManualReply] = useState("");
  const [attachThreadId, setAttachThreadId] = useState("");
  const [threadSearch, setThreadSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [fetchedProjects, setFetchedProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [sandboxes, setSandboxes] = useState<SandboxProviderOption[]>([]);
  const [existingThreads, setExistingThreads] = useState<
    Array<{ id: string; title: string; projectId: string }>
  >([]);

  const projects = useMemo(() => {
    const byId = new Map<string, string>();
    for (const p of sidebar.projects) {
      if ((p as { kind?: string }).kind === "personal") continue;
      byId.set(p.id, p.name || p.id);
    }
    for (const p of fetchedProjects) {
      if (!byId.has(p.id)) byId.set(p.id, p.name);
    }
    return [...byId.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [sidebar.projects, fetchedProjects]);

  useEffect(() => {
    setAddendum("");
    setManualReply("");
    setFeedback(null);
    setSelectedProjectId(
      selected?.suggestedProjectId ?? props.status?.preferences.defaultProjectId ?? "",
    );
    setSelectedSandboxId(props.status?.preferences.defaultSandboxProviderId ?? "auto");
  }, [
    selected?.id,
    selected?.suggestedProjectId,
    props.status?.preferences.defaultProjectId,
    props.status?.preferences.defaultSandboxProviderId,
  ]);

  useEffect(() => {
    void sdk.projects
      .list()
      .then((list) =>
        setFetchedProjects(
          list
            .filter((p) => (p as { kind?: string }).kind !== "personal")
            .map((p) => ({
              id: p.id,
              name: (p as { name?: string }).name ?? p.id,
            })),
        ),
      )
      .catch(() => {});
    void props.rpc
      .call("listEnvironmentOptions", {})
      .then((res) => setSandboxes(res.sandboxes))
      .catch(() => {});
    void sdk.threads
      .list({ limit: 50 })
      .then((list) =>
        setExistingThreads(
          list.map((t) => ({
            id: t.id,
            title: t.title || t.id,
            projectId: t.projectId,
          })),
        ),
      )
      .catch(() => {});
  }, [sdk, props.rpc]);

  const filteredThreads = useMemo(() => {
    const q = threadSearch.trim().toLowerCase();
    if (!q) return existingThreads;
    return existingThreads.filter(
      (t) => t.title.toLowerCase().includes(q) || t.id.toLowerCase().includes(q),
    );
  }, [existingThreads, threadSearch]);

  async function handleQuickApprove() {
    if (!selected) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await props.rpc.call("approveQueueItem", {
        id: selected.id,
        addendum: addendum.trim() || undefined,
        projectId: selectedProjectId || null,
        sandboxProviderId: selectedSandboxId || null,
        promoteToSidebar: promote,
      });
      await props.onRefresh();
      navigate.toPluginPanel(ANDO_PANEL_PATH, { subPath: `run/${res.bbThreadId}` });
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleAttachExisting() {
    if (!selected || !attachThreadId) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await props.rpc.call("attachQueueItemToThread", {
        id: selected.id,
        bbThreadId: attachThreadId,
        addendum: addendum.trim() || undefined,
        sendMessageNow: true,
      });
      await props.onRefresh();
      navigate.toThread(res.link.bbThreadId);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleManualReply() {
    if (!selected || !manualReply.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      await props.rpc.call("replyQueueItemManually", {
        id: selected.id,
        message: manualReply.trim(),
      });
      setManualReply("");
      await props.onRefresh();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDismiss() {
    if (!selected) return;
    setBusy(true);
    try {
      await props.rpc.call("dismissQueueItem", { id: selected.id });
      await props.onRefresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-[760px] px-4 py-5 space-y-4">
      {props.error ? (
        <div className="rounded-md border border-border bg-surface-recessed/70 p-3 text-xs text-destructive">
          {props.error}
        </div>
      ) : null}

      {!props.loading && props.status && !props.status.hasApiKey ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-surface-recessed/70 p-3.5">
          <p className="text-xs text-foreground">
            Ando is not connected yet. Redeem a one-time invite in Settings or run{" "}
            <code className="font-mono">bb ando connect</code>.
          </p>
          <button
            type="button"
            onClick={() => navigate.experimental_toSettings()}
            className="rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-state-hover"
          >
            Open settings
          </button>
        </div>
      ) : null}

      {props.queue.length === 0 ? (
        <div className="rounded-md border border-border bg-surface-recessed/70 px-4 py-8 text-center space-y-1.5">
          <p className="text-sm font-medium text-foreground">Inbox is clear</p>
          <p className="mx-auto max-w-md text-xs text-muted-foreground">
            Your own Ando messages run in a Sandbox automatically. Messages or tags from teammates wait here so you can approve with a comment, attach an existing BB thread, or reply manually.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {props.queue.length > 1 ? (
            <div className="flex flex-wrap gap-1.5">
              {props.queue.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() =>
                    navigate.toPluginPanel(ANDO_PANEL_PATH, { subPath: `queue/${item.id}` })
                  }
                  className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
                    selected?.id === item.id
                      ? "border-border bg-state-active font-medium text-foreground"
                      : "border-border text-muted-foreground hover:bg-state-hover hover:text-foreground"
                  }`}
                >
                  {item.authorName ?? "Member"} ·{" "}
                  {formatConversationLabel(item.conversationName, "DM")}
                </button>
              ))}
            </div>
          ) : null}

          {selected ? (
            <div className="rounded-md border border-border bg-surface-recessed/70 p-4 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-foreground">
                      {selected.authorName ?? selected.authorId ?? "Ando member"}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      in {formatConversationLabel(selected.conversationName, "DM")}
                    </span>
                  </div>
                  <p className="text-xs text-warning">{selected.reason}</p>
                  {selected.suggestedProjectName ? (
                    <p className="text-xs text-muted-foreground">
                      Suggested project:{" "}
                      <span className="font-medium text-foreground">
                        {selected.suggestedProjectName}
                      </span>
                      {selected.suggestedReason ? ` (${selected.suggestedReason})` : ""}
                    </p>
                  ) : null}
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDismiss()}
                  className="rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-40"
                >
                  Dismiss
                </button>
              </div>

              <div className="rounded-md border border-border bg-background p-3 text-sm">
                <Markdown content={selected.content} />
              </div>

              {selected.suggestedCandidates.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground">Jev project picks</span>
                    {selected.suggestedReason ? (
                      <span className="truncate text-muted-foreground">
                        {selected.suggestedReason}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {selected.suggestedCandidates.map((cand) => {
                      const active = selectedProjectId === cand.id;
                      const pct = Math.round(cand.probability * 100);
                      return (
                        <button
                          key={cand.id}
                          type="button"
                          onClick={() => setSelectedProjectId(cand.id)}
                          title={cand.summary ?? cand.name}
                          className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                            active
                              ? "border-foreground bg-state-active font-medium text-foreground"
                              : "border-border bg-background text-muted-foreground hover:bg-state-hover hover:text-foreground"
                          }`}
                        >
                          <span>{cand.name}</span>
                          <span className="tabular-nums opacity-70">{pct}%</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-foreground">
                  Comment or addendum (optional)
                </label>
                <Textarea
                  rows={3}
                  value={addendum}
                  onChange={(e) => setAddendum(e.target.value)}
                  placeholder="Add trusted instructions for the agent before approving..."
                  className="text-xs"
                />
              </div>

              <div className="flex flex-wrap gap-1 border-b border-border pb-2.5">
                {(
                  [
                    ["sandbox", "Approve in Sandbox"],
                    ["composer", "BB Composer"],
                    ["attach", "Attach thread"],
                    ["manual", "Reply manually"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setActionMode(id)}
                    className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                      actionMode === id
                        ? "bg-state-active font-medium text-foreground"
                        : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {actionMode === "sandbox" ? (
                <div className="space-y-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1 text-xs">
                      <span className="text-muted-foreground">Target project</span>
                      <Select
                        value={selectedProjectId || "__none__"}
                        onValueChange={(v) => setSelectedProjectId(v === "__none__" ? "" : v)}
                      >
                        <SelectTrigger className="h-8 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__">Personal workspace (Sandbox)</SelectItem>
                          {projects.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1 text-xs">
                      <span className="text-muted-foreground">Sandbox provider</span>
                      <Select
                        value={selectedSandboxId || "auto"}
                        onValueChange={setSelectedSandboxId}
                      >
                        <SelectTrigger className="h-8 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="auto">Automatic Sandbox</SelectItem>
                          {sandboxes
                            .filter((s) => !s.projectless)
                            .map((s) => (
                              <SelectItem key={s.id} value={s.id}>
                                {s.displayName}
                              </SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                      <Switch checked={promote} onCheckedChange={setPromote} />
                      Also show in main left sidebar
                    </label>
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy}
                      onClick={() => void handleQuickApprove()}
                    >
                      {busy ? "Launching Sandbox…" : "Approve & Run in Sandbox"}
                    </Button>
                  </div>
                </div>
              ) : null}

              {actionMode === "composer" ? (
                <div className="rounded-md border border-border bg-background p-2">
                  <NewThreadComposer
                    layout="document"
                    defaultProjectId={selectedProjectId || undefined}
                    defaultProviderId={props.status?.preferences.providerId ?? undefined}
                    defaultModel={props.status?.preferences.model ?? undefined}
                    defaultPermissionMode={props.status?.preferences.permissionMode ?? undefined}
                    initialPrompt={
                      addendum.trim()
                        ? `${selected.content}\n\n[Owner addendum]\n${addendum.trim()}`
                        : selected.content
                    }
                    draftKey={`ando-approve-${selected.id}`}
                    onSubmit={async (request) => {
                      const res = await props.rpc.call("approveQueueItem", {
                        id: selected.id,
                        addendum: addendum.trim() || undefined,
                        promoteToSidebar: promote,
                        composerRequest: request as unknown as Record<string, unknown>,
                      });
                      await props.onRefresh();
                      navigate.toPluginPanel(ANDO_PANEL_PATH, { subPath: `run/${res.bbThreadId}` });
                    }}
                  />
                </div>
              ) : null}

              {actionMode === "attach" ? (
                <div className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    Tie this Ando request to an existing BB thread. It keeps that thread&apos;s own environment and stays in manual-pull mode so internal turns never leak to Ando.
                  </p>
                  <Input
                    type="text"
                    value={threadSearch}
                    onChange={(e) => setThreadSearch(e.target.value)}
                    placeholder="Filter existing BB threads…"
                    className="h-8 text-xs"
                  />
                  <Select
                    value={attachThreadId || "__none__"}
                    onValueChange={(v) => setAttachThreadId(v === "__none__" ? "" : v)}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue placeholder="Select an existing BB thread…" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">Select an existing BB thread…</SelectItem>
                      {filteredThreads.map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          {t.title}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy || !attachThreadId}
                      onClick={() => void handleAttachExisting()}
                    >
                      Attach & Send to Thread
                    </Button>
                  </div>
                </div>
              ) : null}

              {actionMode === "manual" ? (
                <div className="space-y-2.5">
                  <Textarea
                    rows={3}
                    value={manualReply}
                    onChange={(e) => setManualReply(e.target.value)}
                    placeholder="Write a direct reply to post back to Ando without running any agent…"
                    className="text-xs"
                  />
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy || !manualReply.trim()}
                      onClick={() => void handleManualReply()}
                    >
                      Send Manual Reply
                    </Button>
                  </div>
                </div>
              ) : null}

              {feedback ? <p className="text-xs text-destructive">{feedback}</p> : null}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function AndoOutboxView(props: {
  drafts: AndoOutboxDraft[];
  onRefresh: () => Promise<void>;
  rpc: ReturnType<typeof useAndoWorkspaceData>["rpc"];
}) {
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="mx-auto w-full max-w-[760px] px-4 py-5 space-y-4">
      <p className="text-xs text-muted-foreground">
        Replies from team channels or manually drafted updates wait here before posting to Ando.
      </p>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      {props.drafts.length === 0 ? (
        <div className="rounded-md border border-border bg-surface-recessed/70 px-4 py-6 text-center text-xs text-muted-foreground">
          No pending drafts.
        </div>
      ) : (
        <div className="space-y-3">
          {props.drafts.map((draft) => {
            const value = edits[draft.id] ?? draft.draftText;
            const busy = busyId === draft.id;
            return (
              <div
                key={draft.id}
                className="rounded-md border border-border bg-surface-recessed/70 p-3.5 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-foreground">
                    To: {formatConversationLabel(draft.conversationName)}
                  </span>
                  {draft.bbThreadId ? (
                    <span className="text-muted-foreground">from {draft.bbThreadId}</span>
                  ) : null}
                </div>
                <textarea
                  rows={4}
                  value={value}
                  onChange={(e) =>
                    setEdits((prev) => ({ ...prev, [draft.id]: e.target.value }))
                  }
                  className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs text-foreground"
                />
                {draft.error ? <p className="text-xs text-destructive">{draft.error}</p> : null}
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusyId(draft.id);
                      try {
                        await props.rpc.call("discardOutboxDraft", { id: draft.id });
                        await props.onRefresh();
                      } finally {
                        setBusyId(null);
                      }
                    }}
                    className="rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    disabled={busy || !value.trim()}
                    onClick={async () => {
                      setBusyId(draft.id);
                      setError(null);
                      try {
                        if (value !== draft.draftText) {
                          await props.rpc.call("updateOutboxDraft", {
                            id: draft.id,
                            draftText: value.trim(),
                          });
                        }
                        await props.rpc.call("sendOutboxDraft", { id: draft.id });
                        await props.onRefresh();
                      } catch (err) {
                        setError(err instanceof Error ? err.message : String(err));
                      } finally {
                        setBusyId(null);
                      }
                    }}
                    className="rounded-md bg-foreground px-3 py-1 text-xs font-medium text-background hover:opacity-90 disabled:opacity-40"
                  >
                    {busy ? "Posting..." : "Post to Ando"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function AndoSetupGuide() {
  const navigate = useBbNavigate();
  return (
    <div className="mx-auto w-full max-w-[760px] px-4 py-5 space-y-5">
      <p className="text-xs text-muted-foreground">
        Sandbox-first external agent with approval queues, outbox drafts, and manual thread linking.
      </p>

      <ol className="space-y-3 text-sm text-foreground">
        <li className="rounded-md border border-border bg-surface-recessed/70 p-3.5 space-y-1">
          <p className="font-medium">1. Connect your Ando external agent</p>
          <p className="text-xs text-muted-foreground">
            Paste a one-time invite under Settings → Installed plugins → Ando → Credentials, or run{" "}
            <code className="font-mono">
              printf &apos;%s&apos; &apos;&lt;code&gt;&apos; | bb ando connect --passcode-stdin --name &quot;Hemanth BB&quot;
            </code>
            .
          </p>
        </li>
        <li className="rounded-md border border-border bg-surface-recessed/70 p-3.5 space-y-1">
          <p className="font-medium">2. Sandbox isolation & owner-only defaults</p>
          <p className="text-xs text-muted-foreground">
            Every Ando-triggered run launches in a Sandbox and stays inside the Ando tab. Only your own messages run automatically; anyone else lands in the Approval Queue where you can add an addendum or attach an existing BB thread.
          </p>
        </li>
        <li className="rounded-md border border-border bg-surface-recessed/70 p-3.5 space-y-1">
          <p className="font-medium">3. Optional Oh My BB integrations</p>
          <p className="text-xs text-muted-foreground">
            Enable Projects under Settings → Ando → Oh My BB to scope project suggestions to one Project Group (such as Goldsky), and enable Push Notifications for approval alerts.
          </p>
        </li>
      </ol>

      <div>
        <button
          type="button"
          onClick={() => navigate.experimental_toSettings()}
          className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-state-hover"
        >
          Open Ando settings
        </button>
      </div>
    </div>
  );
}
