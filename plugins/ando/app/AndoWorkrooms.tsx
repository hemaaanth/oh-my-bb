import { useCallback, useEffect, useMemo, useState } from "react";
import {
  experimental_Icon as BbIcon,
  experimental_useSidebarThreads as useSidebarThreads,
  ThreadChat,
  useBbNavigate,
  useSdk,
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
  type AndoStatusResponse,
  type AndoWorkroomDetail,
  type AndoWorkroomSummary,
  type SandboxProviderOption,
  type WorkroomJoinMode,
  type WorkroomStatus,
} from "../contract.js";
import type { useAndoWorkspaceData } from "./useAndoData.js";

function statusTone(status: WorkroomStatus): { label: string; className: string } {
  switch (status) {
    case "needs_human":
      return { label: "Needs you", className: "bg-warning/15 text-warning" };
    case "hop_limit_exceeded":
      return { label: "Hop limit", className: "bg-warning/15 text-warning" };
    case "budget_exceeded":
      return { label: "Budget cap", className: "bg-warning/15 text-warning" };
    case "settled":
      return { label: "Settled", className: "bg-muted text-muted-foreground" };
    case "interrupted":
      return { label: "Interrupted", className: "bg-destructive/15 text-destructive" };
    case "left":
      return { label: "Left", className: "bg-muted text-muted-foreground" };
    default:
      return { label: "Active", className: "bg-success/15 text-success" };
  }
}

export function AndoWorkroomsView(props: {
  selectedId: string | null;
  status: AndoStatusResponse | null;
  rpc: ReturnType<typeof useAndoWorkspaceData>["rpc"];
  onRefreshStatus: () => Promise<void>;
}) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const sidebar = useSidebarThreads();

  const [workrooms, setWorkrooms] = useState<AndoWorkroomSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [pasteRef, setPasteRef] = useState("");
  const [activeRef, setActiveRef] = useState<string | null>(props.selectedId);
  const [detail, setDetail] = useState<AndoWorkroomDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [viewTab, setViewTab] = useState<"overview" | "thread">("overview");
  const [joinMode, setJoinMode] = useState<WorkroomJoinMode>("factory");
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [selectedSandboxId, setSelectedSandboxId] = useState<string>("auto");
  const [agentLabel, setAgentLabel] = useState("hemanth-bb");
  const [addendum, setAddendum] = useState("");
  const [promote, setPromote] = useState(false);
  const [wakeAttached, setWakeAttached] = useState(false);
  const [attachThreadId, setAttachThreadId] = useState("");
  const [threadSearch, setThreadSearch] = useState("");
  const [steerInput, setSteerInput] = useState("");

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

  const loadList = useCallback(async () => {
    setListLoading(true);
    try {
      const res = await props.rpc.call("listWorkrooms", {});
      setWorkrooms(res.workrooms);
      setListError(res.error);
      if (!activeRef && res.workrooms.length > 0) {
        setActiveRef(res.workrooms[0]!.workroomId);
      }
    } catch (err) {
      setListError(err instanceof Error ? err.message : String(err));
    } finally {
      setListLoading(false);
    }
  }, [props.rpc, activeRef]);

  const loadDetail = useCallback(
    async (ref: string | null) => {
      if (!ref) {
        setDetail(null);
        setDetailError(null);
        return;
      }
      setDetailLoading(true);
      setDetailError(null);
      try {
        const res = await props.rpc.call("getWorkroomDetail", { workroomIdOrUrl: ref });
        setDetail(res.detail);
        setSelectedProjectId(
          res.detail.suggestedProjectId ?? props.status?.preferences.defaultProjectId ?? "",
        );
        setSelectedSandboxId(props.status?.preferences.defaultSandboxProviderId ?? "auto");
        if (res.detail.link) {
          setAgentLabel(res.detail.link.agentLabel);
        }
      } catch (err) {
        setDetail(null);
        setDetailError(err instanceof Error ? err.message : String(err));
      } finally {
        setDetailLoading(false);
      }
    },
    [props.rpc, props.status?.preferences.defaultProjectId, props.status?.preferences.defaultSandboxProviderId],
  );

  useEffect(() => {
    if (props.selectedId && props.selectedId !== activeRef) {
      setActiveRef(props.selectedId);
    }
  }, [props.selectedId]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    void loadDetail(activeRef);
  }, [activeRef, loadDetail]);

  useEffect(() => {
    void sdk.projects
      .list()
      .then((list) =>
        setFetchedProjects(
          list
            .filter((p) => (p as { kind?: string }).kind !== "personal")
            .map((p) => ({ id: p.id, name: (p as { name?: string }).name ?? p.id })),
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
          list.map((t) => ({ id: t.id, title: t.title || t.id, projectId: t.projectId })),
        ),
      )
      .catch(() => {});
  }, [sdk, props.rpc]);

  const filteredThreads = useMemo(() => {
    const q = threadSearch.trim().toLowerCase();
    if (!q) return existingThreads.slice(0, 25);
    return existingThreads
      .filter((t) => t.title.toLowerCase().includes(q) || t.id.toLowerCase().includes(q))
      .slice(0, 25);
  }, [existingThreads, threadSearch]);

  async function handleInspectLink(e: React.FormEvent) {
    e.preventDefault();
    const ref = pasteRef.trim();
    if (!ref) return;
    setFeedback(null);
    setActiveRef(ref);
    setViewTab("overview");
    await loadDetail(ref);
  }

  async function handleJoin() {
    if (!detail) return;
    setBusy(true);
    setFeedback(null);
    try {
      await props.rpc.call("joinWorkroom", {
        workroomIdOrUrl: detail.workroomId,
        joinMode,
        projectId: selectedProjectId || null,
        sandboxProviderId: selectedSandboxId || "auto",
        attachThreadId: joinMode === "attached" ? attachThreadId || null : null,
        agentLabel: agentLabel.trim() || "hemanth-bb",
        addendum: addendum.trim() || undefined,
        promoteToSidebar: promote,
        wakeOnEvents: joinMode === "attached" ? wakeAttached : true,
      });
      setAddendum("");
      await Promise.all([loadList(), loadDetail(detail.workroomId), props.onRefreshStatus()]);
      setViewTab("thread");
      setFeedback("Joined workroom and linked BB thread.");
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleHumanControl(action: "approve" | "resume" | "steer") {
    if (!detail) return;
    setBusy(true);
    setFeedback(null);
    try {
      await props.rpc.call("workroomHumanControl", {
        workroomId: detail.workroomId,
        action,
        message: steerInput.trim() || undefined,
      });
      setSteerInput("");
      await Promise.all([loadList(), loadDetail(detail.workroomId), props.onRefreshStatus()]);
      setFeedback(`Sent ${action} to workroom.`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncNow() {
    if (!detail?.link) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await props.rpc.call("syncWorkroomNow", { workroomId: detail.workroomId });
      await Promise.all([loadList(), loadDetail(detail.workroomId), props.onRefreshStatus()]);
      setFeedback(
        res.newEvents > 0
          ? `Synced ${res.newEvents} new event(s)${res.woke ? " and woke thread" : ""}.`
          : "Already up to date.",
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleLeave() {
    if (!detail) return;
    setBusy(true);
    setFeedback(null);
    try {
      await props.rpc.call("leaveWorkroom", { workroomId: detail.workroomId });
      await Promise.all([loadList(), loadDetail(detail.workroomId), props.onRefreshStatus()]);
      setFeedback("Left workroom and stopped watcher.");
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const isJoinedActive = Boolean(detail?.link && detail.link.status !== "left");
  const needsHuman =
    detail?.status === "needs_human" ||
    detail?.status === "hop_limit_exceeded" ||
    detail?.status === "budget_exceeded";

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Top Join-by-link bar (join-only, never creates rooms) */}
      <form
        onSubmit={(e) => void handleInspectLink(e)}
        className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card/40 px-4 py-2.5"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <BbIcon name="Layers" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <Input
            type="text"
            value={pasteRef}
            onChange={(e) => setPasteRef(e.target.value)}
            placeholder="Paste an Ando workroom link or ID to inspect and join…"
            className="h-8 text-xs"
          />
        </div>
        <Button type="submit" size="sm" variant="outline" disabled={!pasteRef.trim() || detailLoading}>
          Inspect room
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={listLoading}
          onClick={() => void loadList()}
        >
          Refresh
        </Button>
      </form>

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        {/* Room list */}
        <div className="w-full shrink-0 overflow-y-auto border-b border-border md:w-72 md:border-r md:border-b-0">
          <div className="flex items-center justify-between border-b border-border px-3 py-2 text-xs text-muted-foreground">
            <span>Workspace rooms</span>
            <span className="tabular-nums">{workrooms.length}</span>
          </div>
          {listError ? (
            <p className="px-3 py-2 text-xs text-destructive">{listError}</p>
          ) : null}
          {workrooms.length === 0 && !listLoading ? (
            <div className="p-4 text-xs text-muted-foreground">
              No active workrooms in this workspace yet. Paste an Ando workroom link above when a teammate shares one.
            </div>
          ) : (
            <ul className="divide-y divide-border">
              {workrooms.map((room) => {
                const active = detail?.workroomId === room.workroomId || activeRef === room.workroomId;
                const badge = statusTone(room.status);
                return (
                  <li key={room.workroomId}>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveRef(room.workroomId);
                        setViewTab("overview");
                        navigate.toPluginPanel(ANDO_PANEL_PATH, {
                          subPath: `workrooms/${encodeURIComponent(room.workroomId)}`,
                        });
                      }}
                      className={`w-full space-y-1 px-3 py-2.5 text-left transition-colors ${
                        active ? "bg-state-active" : "hover:bg-state-hover"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-medium text-foreground">
                          {room.title}
                        </span>
                        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}>
                          {badge.label}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        {room.parentConversationName ? (
                          <span className="truncate">{room.parentConversationName}</span>
                        ) : null}
                        {room.planPct !== null ? (
                          <span className="tabular-nums">{room.planPct}% proven</span>
                        ) : null}
                        {room.link && room.link.status !== "left" ? (
                          <span className="rounded border border-border px-1 text-[10px] text-foreground">
                            {room.link.joinMode}
                          </span>
                        ) : null}
                        {room.isCrossOrg ? (
                          <span className="rounded bg-warning/15 px-1 text-[10px] text-warning">
                            Bridge
                          </span>
                        ) : null}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Room detail */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {detailLoading && !detail ? (
            <div className="p-6 text-xs text-muted-foreground">Inspecting workroom…</div>
          ) : detailError ? (
            <div className="p-6 text-xs text-destructive">{detailError}</div>
          ) : !detail ? (
            <div className="mx-auto max-w-[760px] px-4 py-12 text-center">
              <p className="text-sm font-medium text-foreground">Join an Ando workroom</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Pick a room on the left or paste a workroom link above to inspect its plan, claims, and participants before joining with a Sandbox worker, a Factory run, or an existing BB thread.
              </p>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              {/* Header */}
              <div className="shrink-0 space-y-2 border-b border-border bg-card/30 px-4 py-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="truncate text-sm font-semibold text-foreground">
                        {detail.title}
                      </h2>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${statusTone(detail.status).className}`}
                      >
                        {statusTone(detail.status).label}
                      </span>
                      {detail.planPct !== null ? (
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {detail.planPct}% proven
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      {detail.parentConversationName ? `${detail.parentConversationName} · ` : ""}
                      seq {detail.latestSeq} · {detail.openClaimsCount} open claim
                      {detail.openClaimsCount === 1 ? "" : "s"} · {detail.openAsksCount} open ask
                      {detail.openAsksCount === 1 ? "" : "s"}
                      {isJoinedActive && detail.link
                        ? ` · joined as ${detail.link.agentLabel} (${detail.link.joinMode})`
                        : ""}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {isJoinedActive ? (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void handleSyncNow()}
                        >
                          Sync now
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void handleLeave()}
                        >
                          Leave
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>

                {detail.isCrossOrg ? (
                  <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
                    Cross-org Bridge workroom: external partners can read all room events, plans, and summaries. Internal BB links and local paths are kept out.
                  </div>
                ) : null}

                {needsHuman ? (
                  <div className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2">
                    <span className="text-xs font-medium text-warning">
                      Room paused ({detail.status}) — human decision required
                    </span>
                    <div className="ml-auto flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy}
                        onClick={() => void handleHumanControl("approve")}
                      >
                        Approve
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void handleHumanControl("resume")}
                      >
                        Resume
                      </Button>
                    </div>
                  </div>
                ) : null}

                {isJoinedActive ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex gap-1">
                      <button
                        type="button"
                        onClick={() => setViewTab("overview")}
                        className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                          viewTab === "overview"
                            ? "bg-state-active font-medium text-foreground"
                            : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
                        }`}
                      >
                        Overview & events
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewTab("thread")}
                        className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                          viewTab === "thread"
                            ? "bg-state-active font-medium text-foreground"
                            : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
                        }`}
                      >
                        Live BB thread
                      </button>
                    </div>
                    {detail.link ? (
                      <button
                        type="button"
                        onClick={() => navigate.toThread(detail.link!.bbThreadId)}
                        className="ml-auto text-xs text-muted-foreground hover:text-foreground"
                      >
                        Open full thread ↗
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {feedback ? <p className="text-xs text-muted-foreground">{feedback}</p> : null}
              </div>

              {/* Body */}
              {isJoinedActive && viewTab === "thread" && detail.link ? (
                <div className="min-h-0 flex-1">
                  <ThreadChat threadId={detail.link.bbThreadId} />
                </div>
              ) : (
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <div className="mx-auto max-w-[760px] space-y-5 px-4 py-4">
                    {/* Join card when not yet joined */}
                    {!isJoinedActive ? (
                      <section className="space-y-3 rounded-lg border border-border bg-card p-4">
                        <div>
                          <h3 className="text-sm font-medium text-foreground">Join this workroom</h3>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            Your agent joins under one stable label, claims its own isolated slice, and never auto-merges or auto-settles without your approval.
                          </p>
                        </div>

                        <div className="grid gap-2 sm:grid-cols-3">
                          {(
                            [
                              [
                                "factory",
                                "Factory run",
                                "Sandbox build, visual proof page, independent review & PR babysit",
                              ],
                              [
                                "sandbox",
                                "Sandbox worker",
                                "Single isolated Sandbox thread for a quick slice or peer review",
                              ],
                              [
                                "attached",
                                "Attach thread",
                                "Link an existing BB thread and keep its current environment",
                              ],
                            ] as const
                          ).map(([mode, label, desc]) => (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => setJoinMode(mode)}
                              className={`rounded-md border p-2.5 text-left transition-colors ${
                                joinMode === mode
                                  ? "border-foreground bg-state-active"
                                  : "border-border bg-background hover:bg-state-hover"
                              }`}
                            >
                              <div className="text-xs font-medium text-foreground">{label}</div>
                              <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                                {desc}
                              </div>
                            </button>
                          ))}
                        </div>

                        {detail.suggestedCandidates.length > 0 && joinMode !== "attached" ? (
                          <div className="space-y-1">
                            <span className="text-xs text-muted-foreground">Jev project picks</span>
                            <div className="flex flex-wrap gap-1.5">
                              {detail.suggestedCandidates.map((cand) => {
                                const active = selectedProjectId === cand.id;
                                return (
                                  <button
                                    key={cand.id}
                                    type="button"
                                    onClick={() => setSelectedProjectId(cand.id)}
                                    className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${
                                      active
                                        ? "border-foreground bg-state-active font-medium text-foreground"
                                        : "border-border bg-background text-muted-foreground hover:bg-state-hover hover:text-foreground"
                                    }`}
                                  >
                                    <span>{cand.name}</span>
                                    <span className="tabular-nums opacity-70">
                                      {Math.round(cand.probability * 100)}%
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ) : null}

                        {joinMode !== "attached" ? (
                          <div className="grid gap-3 sm:grid-cols-3">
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
                                  <SelectItem value="__none__">Personal workspace</SelectItem>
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
                            <div className="space-y-1 text-xs">
                              <span className="text-muted-foreground">Agent label</span>
                              <Input
                                value={agentLabel}
                                onChange={(e) => setAgentLabel(e.target.value)}
                                placeholder="hemanth-bb"
                                className="h-8 text-xs"
                              />
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-2.5">
                            <div className="grid gap-2 sm:grid-cols-[1fr_160px]">
                              <Input
                                value={threadSearch}
                                onChange={(e) => setThreadSearch(e.target.value)}
                                placeholder="Filter existing BB threads…"
                                className="h-8 text-xs"
                              />
                              <Input
                                value={agentLabel}
                                onChange={(e) => setAgentLabel(e.target.value)}
                                placeholder="hemanth-bb"
                                className="h-8 text-xs"
                              />
                            </div>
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
                            <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                              <Switch checked={wakeAttached} onCheckedChange={setWakeAttached} />
                              Auto-wake this attached thread on targeted workroom asks/steers
                            </label>
                          </div>
                        )}

                        <div className="space-y-1 text-xs">
                          <span className="text-muted-foreground">
                            Focus or instructions (optional)
                          </span>
                          <Textarea
                            rows={2}
                            value={addendum}
                            onChange={(e) => setAddendum(e.target.value)}
                            placeholder="e.g. Claim the pricing copy task, or review Paymahn's PR only…"
                            className="text-xs"
                          />
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          {joinMode !== "attached" ? (
                            <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                              <Switch checked={promote} onCheckedChange={setPromote} />
                              Also show in main left sidebar
                            </label>
                          ) : (
                            <span />
                          )}
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy || (joinMode === "attached" && !attachThreadId)}
                            onClick={() => void handleJoin()}
                          >
                            {busy
                              ? "Joining…"
                              : joinMode === "factory"
                                ? "Join with Factory"
                                : joinMode === "attached"
                                  ? "Join & Attach"
                                  : "Join in Sandbox"}
                          </Button>
                        </div>
                      </section>
                    ) : (
                      /* Steer bar for joined rooms */
                      <section className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3">
                        <Input
                          value={steerInput}
                          onChange={(e) => setSteerInput(e.target.value)}
                          placeholder="Post a human steer note into this workroom…"
                          className="h-8 flex-1 text-xs"
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy || !steerInput.trim()}
                          onClick={() => void handleHumanControl("steer")}
                        >
                          Steer
                        </Button>
                      </section>
                    )}

                    {/* Plan tasks */}
                    {detail.planTasks.length > 0 ? (
                      <section className="space-y-2">
                        <h3 className="text-xs font-medium text-foreground">Plan tasks</h3>
                        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
                          {detail.planTasks.map((task) => (
                            <li
                              key={task.id}
                              className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                            >
                              <div className="min-w-0">
                                <span className="font-medium text-foreground">{task.title}</span>
                                <span className="ml-2 text-[11px] text-muted-foreground">
                                  {task.id} · {task.size ?? "M"}
                                </span>
                              </div>
                              <span
                                className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  task.proven
                                    ? "bg-success/15 text-success"
                                    : task.claimedBy
                                      ? "bg-muted text-foreground"
                                      : "bg-muted/60 text-muted-foreground"
                                }`}
                              >
                                {task.proven
                                  ? "Proven"
                                  : task.claimedBy
                                    ? `Claimed · ${task.claimedBy}`
                                    : "Open"}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ) : null}

                    {/* Participants & Open Claims/Asks */}
                    <div className="grid gap-4 sm:grid-cols-2">
                      <section className="space-y-1.5">
                        <h3 className="text-xs font-medium text-foreground">
                          Participants ({detail.participants.length})
                        </h3>
                        <div className="rounded-lg border border-border bg-card p-3">
                          {detail.participants.length === 0 ? (
                            <p className="text-xs text-muted-foreground">No active participants yet.</p>
                          ) : (
                            <ul className="space-y-1.5 text-xs">
                              {detail.participants.map((p) => (
                                <li key={p.agent} className="flex items-center justify-between gap-2">
                                  <span className="font-medium text-foreground">{p.agent}</span>
                                  <span className="text-[11px] text-muted-foreground">
                                    {[p.provider, p.harness].filter(Boolean).join(" · ") || "agent"}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </section>

                      <section className="space-y-1.5">
                        <h3 className="text-xs font-medium text-foreground">
                          Open claims & asks ({detail.openClaims.length + detail.openAsks.length})
                        </h3>
                        <div className="rounded-lg border border-border bg-card p-3">
                          {detail.openClaims.length === 0 && detail.openAsks.length === 0 ? (
                            <p className="text-xs text-muted-foreground">No open claims or asks.</p>
                          ) : (
                            <ul className="space-y-1.5 text-xs">
                              {detail.openClaims.map((c) => (
                                <li key={`c-${c.seq}`} className="text-muted-foreground">
                                  <span className="font-medium text-foreground">
                                    Claim #{c.seq} ({c.agent ?? "peer"}):
                                  </span>{" "}
                                  {c.summary}
                                </li>
                              ))}
                              {detail.openAsks.map((a) => (
                                <li key={`a-${a.seq}`} className="text-muted-foreground">
                                  <span className="font-medium text-warning">
                                    Ask #{a.seq} ({a.agent ?? "peer"} → {a.targetAgent ?? "any"}):
                                  </span>{" "}
                                  {a.summary}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </section>
                    </div>

                    {/* Event timeline */}
                    <section className="space-y-1.5">
                      <h3 className="text-xs font-medium text-foreground">
                        Recent events ({detail.events.length})
                      </h3>
                      <div className="divide-y divide-border rounded-lg border border-border bg-card">
                        {detail.events.length === 0 ? (
                          <p className="p-3 text-xs text-muted-foreground">No events recorded yet.</p>
                        ) : (
                          [...detail.events]
                            .reverse()
                            .slice(0, 40)
                            .map((ev) => (
                              <div key={ev.seq} className="space-y-0.5 px-3 py-2 text-xs">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-mono text-[11px] text-muted-foreground">
                                    #{ev.seq}
                                  </span>
                                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                                    {ev.kind}
                                  </span>
                                  {ev.agent ? (
                                    <span className="font-medium text-foreground">{ev.agent}</span>
                                  ) : null}
                                  {ev.targetAgent ? (
                                    <span className="text-muted-foreground">→ {ev.targetAgent}</span>
                                  ) : null}
                                  {ev.artifact ? (
                                    <span className="font-mono text-[10px] text-muted-foreground">
                                      {ev.artifact}
                                    </span>
                                  ) : null}
                                </div>
                                <p className="text-foreground/90">{ev.summary}</p>
                              </div>
                            ))
                        )}
                      </div>
                    </section>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
