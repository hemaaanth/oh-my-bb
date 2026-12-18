import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { BuiltinActionType, type ActionEvent, type ParseResult } from "@openuidev/react-lang";
import {
  experimental_Icon as Icon,
  experimental_copyToClipboard,
  experimental_useAppPanel,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSdk,
  type ExperimentalCodeFenceRendererProps,
  type ExperimentalCodeFenceStatus,
} from "@get-bb/plugin-sdk/app";
import type { PagesRpc } from "../contract.js";
import { ActivityMotion } from "./activity-motion.js";
import { UUID } from "./directives.js";
import { specLibrary } from "./spec/catalog.js";
import { AttachmentsProvider, type AttachmentsHandle, type UploadedAttachment } from "./spec/attachments.js";
import { HostContext } from "./spec/host.js";
import { CANCELLED_SENTINEL, SentContext } from "./spec/kit.js";
import { MIN_POLL_SECONDS, useBbHost, useBbTools } from "./specHost.js";
import { PORTAL_SCOPE, QuietLine, focusRing, menuContent, menuItem, messageOf } from "./ui.js";
import { REALTIME_CHANNEL, useThreadPins } from "./data.js";
import { PAGE_THREAD_TAB } from "./PageCard.js";
import { MotionBoundary } from "./spec/motion.js";
import { SpecRenderer } from "./spec/SpecRenderer.js";
import { recordReply, type ReplyThreads } from "./reply.js";
import { formFields, replyParts, type FormFields } from "./spec/answers.js";

export { SPEC_LANGUAGES } from "../render/spec-baked.js";

function readState(key: string): Record<string, unknown> | undefined {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return undefined;
    const saved: unknown = JSON.parse(raw);
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function writeState(key: string, value: Record<string, unknown>): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or blocked: state stays in memory */ }
}

function clearState(key: string): void {
  try {
    // The test mock's localStorage omits removeItem, so fall back to clearing the stored value.
    if (typeof localStorage.removeItem === "function") localStorage.removeItem(key);
    else localStorage.setItem(key, "");
  } catch { /* storage blocked: ignore */ }
}

function sameJson(a: unknown, b: unknown): boolean {
  try { return JSON.stringify(a ?? null) === JSON.stringify(b ?? null); }
  catch { return false; }
}

function cleanJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function copyTextToClipboard(text: string): Promise<void> {
  try {
    if (await experimental_copyToClipboard({ text })) return;
  } catch { /* fall back to navigator clipboard */ }
  if (!navigator.clipboard?.writeText) throw new Error("Clipboard is unavailable.");
  await navigator.clipboard.writeText(text);
}

export type SpecCardProps = {
  code: string;
  language: string;
  status: ExperimentalCodeFenceStatus;
  threadId: string;
  fenceKey: string;
  inPanel?: boolean;
  visible?: boolean;
  hidePinAction?: boolean;
  title?: string;
  sourcePreview?: ReactNode;
};

export function SpecCard({
  code,
  language,
  status,
  threadId,
  fenceKey,
  inPanel = false,
  visible = true,
  hidePinAction = false,
  title,
  sourcePreview,
}: SpecCardProps) {
  const sdk = useSdk();
  const rpc = useRpc<PagesRpc>();
  const panel = experimental_useAppPanel();
  const navigate = useBbNavigate();
  const stateKey = `bb.pages.spec:${fenceKey}`;
  const host = useBbHost("chat", { threadId, blockKey: stateKey, appsReady: status === "closed" });
  const sentKey = `${stateKey}:sent`;
  const [initialState, setInitialState] = useState(() => readState(stateKey));
  // A sent Form stays locked after a reload, like forms on pages.
  const [sent, setSent] = useState(() => (readState(sentKey) ?? {}) as Record<string, string>);
  const [hasRoot, setHasRoot] = useState<boolean | null>(null);
  const [rootCard, setRootCard] = useState<"none" | "card" | "sunk" | "titled-card" | "titled-sunk">("none");
  const [queryIds, setQueryIds] = useState<string[]>([]);
  const [hasKvQueries, setHasKvQueries] = useState(false);
  const [hasEventQueries, setHasEventQueries] = useState(false);
  const [pollSeconds, setPollSeconds] = useState<number | null>(null);
  const [paused, setPaused] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [queryLoading, setQueryLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renderEpoch, setRenderEpoch] = useState(0);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  // Field labels for the sent text. Read at send time, so a ref is enough.
  const fields = useRef<FormFields>(new Map());
  const attachmentsRef = useRef<AttachmentsHandle | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const dirtyRef = useRef(false);
  const skippedPollRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingStateRef = useRef<Record<string, unknown> | undefined>(undefined);
  const pendingSentRef = useRef<Record<string, string> | undefined>(undefined);

  const tools = useBbTools(threadId, {
    refreshNonce,
    paused,
    visible,
    onLoadingChange: setRefreshing,
    onSkippedPoll: () => { skippedPollRef.current = true; },
  });

  const pinLanguage: "openui-lang" | "openui" = language === "openui" ? "openui" : "openui-lang";
  const { pins, pin, unpin } = useThreadPins(!hidePinAction && status === "closed" ? threadId : null);
  const isPinned = pins.some((entry) => entry.pinKey === fenceKey);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
  }, []);

  // Hydrate server-persisted inputs and sent locks once closed when the user hasn't started editing locally.
  useEffect(() => {
    if (status !== "closed" || !threadId || !fenceKey) return;
    let active = true;
    rpc.call("getSpecState", { threadId, fenceKey })
      .then((record) => {
        if (!active || !record || dirtyRef.current) return;
        if (record.state) {
          setInitialState((current) => {
            if (sameJson(current, record.state)) return current;
            writeState(stateKey, record.state!);
            return record.state!;
          });
        }
        if (record.sent) {
          setSent((current) => {
            if (sameJson(current, record.sent)) return current;
            writeState(sentKey, record.sent!);
            return record.sent!;
          });
        }
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [rpc, status, threadId, fenceKey, stateKey, sentKey]);

  // Refresh live KV or thread/workspace-backed cards automatically when server realtime events arrive.
  useRealtime(REALTIME_CHANNEL, (payload) => {
    if (status !== "closed" || !payload || typeof payload !== "object" || !("kind" in payload)) return;
    if (payload.kind === "kv" && hasKvQueries) {
      const scope = "scope" in payload ? payload.scope : null;
      const scopeId = "scopeId" in payload ? payload.scopeId : null;
      if (scope === "project" || (scope === "thread" && scopeId === threadId)) {
        setRefreshNonce((n) => n + 1);
      }
      return;
    }
    if (payload.kind === "thread-event" && hasEventQueries && !paused && visible) {
      setRefreshNonce((n) => n + 1);
    }
  });

  // Catch up skipped background polls when the browser tab becomes visible again.
  useEffect(() => {
    if (pollSeconds === null || status !== "closed" || typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.visibilityState === "visible" && !paused && skippedPollRef.current) {
        skippedPollRef.current = false;
        setRefreshNonce((n) => n + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [pollSeconds, status, paused]);

  const flushSave = useCallback(() => {
    if (!threadId || !fenceKey) return;
    const patch = {
      ...(pendingStateRef.current !== undefined ? { state: cleanJson(pendingStateRef.current) } : {}),
      ...(pendingSentRef.current !== undefined ? { sent: cleanJson(pendingSentRef.current) } : {}),
    };
    pendingStateRef.current = undefined;
    pendingSentRef.current = undefined;
    if (!("state" in patch) && !("sent" in patch)) return;
    rpc.call("saveSpecState", { threadId, fenceKey, ...patch }).catch(() => undefined);
  }, [rpc, threadId, fenceKey]);

  const scheduleSave = useCallback((patch: { state?: Record<string, unknown>; sent?: Record<string, string> }) => {
    if (patch.state !== undefined) pendingStateRef.current = patch.state;
    if (patch.sent !== undefined) pendingSentRef.current = patch.sent;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      flushSave();
    }, 400);
  }, [flushSave]);

  const onParseResult = useCallback((result: ParseResult | null) => {
    setHasRoot(Boolean(result?.root));
    const rootEl = result?.root as { type?: unknown; typeName?: unknown; props?: Record<string, unknown> } | null | undefined;
    if (rootEl?.type === "element" && rootEl.typeName === "Card" && rootEl.props?.variant !== "clear") {
      const sunk = rootEl.props?.variant === "sunk";
      const titled = typeof rootEl.props?.title === "string" && rootEl.props.title.trim().length > 0;
      setRootCard(titled ? (sunk ? "titled-sunk" : "titled-card") : (sunk ? "sunk" : "card"));
    } else {
      setRootCard("none");
    }
    fields.current = formFields(result);
    const queries = result?.queryStatements ?? [];
    setQueryIds(queries.map((query) => query.statementId));
    const EVENT_QUERY_TOOLS = new Set(["threads", "changes", "commits", "pull_request", "environments", "tasks", "journal", "trace", "hosts", "gateway"]);
    setHasKvQueries(queries.some((query) => {
      const ast = query.toolAST as { k?: string; v?: unknown } | null;
      const tool = ast?.k === "Str" ? ast.v : null;
      return tool === "kv_get" || tool === "kv_list";
    }));
    setHasEventQueries(queries.some((query) => {
      const ast = query.toolAST as { k?: string; v?: unknown } | null;
      const tool = ast?.k === "Str" ? String(ast.v) : "";
      return EVENT_QUERY_TOOLS.has(tool);
    }));
    const intervals = queries
      .map((query) => {
        const ast = query.refreshAST as { k?: string; v?: unknown } | null;
        return ast?.k === "Num" && typeof ast.v === "number" && Number.isFinite(ast.v) && ast.v > 0
          ? Math.max(MIN_POLL_SECONDS, Math.round(ast.v))
          : null;
      })
      .filter((seconds): seconds is number => seconds !== null);
    setPollSeconds(intervals.length ? Math.min(...intervals) : null);
  }, []);

  const onStateUpdate = useCallback((state: Record<string, unknown>) => {
    dirtyRef.current = true;
    writeState(stateKey, state);
    scheduleSave({ state });
  }, [stateKey, scheduleSave]);

  const mark = useCallback((form: string, label: string | null) => setSent((current) => {
    dirtyRef.current = true;
    const next = { ...current };
    if (label === null) delete next[form]; else next[form] = label;
    writeState(sentKey, next);
    scheduleSave({ sent: next });
    return next;
  }), [sentKey, scheduleSave]);

  const sentValue = useMemo(
    () => ({
      sent,
      unlock: (form: string) => mark(form, null),
      cancel: (form: string) => mark(form, CANCELLED_SENTINEL),
    }),
    [sent, mark],
  );

  const onReset = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    pendingStateRef.current = undefined;
    pendingSentRef.current = undefined;
    dirtyRef.current = true;
    clearState(stateKey);
    clearState(sentKey);
    attachmentsRef.current?.clear();
    setInitialState(undefined);
    setSent({});
    setError(null);
    setRenderEpoch((epoch) => epoch + 1);
    if (threadId && fenceKey) rpc.call("clearSpecState", { threadId, fenceKey }).catch(() => undefined);
  }, [rpc, threadId, fenceKey, stateKey, sentKey]);

  const onRefresh = useCallback(() => {
    skippedPollRef.current = false;
    setRefreshNonce((n) => n + 1);
  }, []);

  const onTogglePause = useCallback(() => {
    if (paused) {
      setPaused(false);
      if (skippedPollRef.current) {
        skippedPollRef.current = false;
        setRefreshNonce((n) => n + 1);
      }
    } else {
      setPaused(true);
    }
  }, [paused]);

  const onCopy = useCallback(async () => {
    setError(null);
    try {
      await copyTextToClipboard(code);
      setCopied(true);
    } catch (cause) {
      setError(messageOf(cause, "Could not copy the source."));
    }
  }, [code]);

  const resolveHeading = useCallback(() => card.current?.querySelector("h1, h2, h3, h4")?.textContent?.trim() || title || "Pages UI", [title]);

  const onOpenPanel = useCallback(() => {
    const heading = resolveHeading();
    panel.openTab({
      tab: PAGE_THREAD_TAB,
      title: heading,
      params: { specCode: code, specLanguage: language, threadId, fenceKey, specTitle: heading },
    });
  }, [panel, code, language, threadId, fenceKey, resolveHeading]);

  const onTogglePin = useCallback(async () => {
    setError(null);
    try {
      if (isPinned) await unpin(fenceKey);
      else await pin({ pinKey: fenceKey, title: resolveHeading(), code, language: pinLanguage });
    } catch (cause) {
      setError(messageOf(cause, isPinned ? "Could not unpin card." : "Could not pin card."));
    }
  }, [isPinned, unpin, pin, fenceKey, resolveHeading, code, pinLanguage]);

  const onAction = useCallback((event: ActionEvent) => {
    if (event.type === BuiltinActionType.OpenUrl) {
      host.openUrl(String(event.params.url ?? ""));
      return;
    }
    if (event.type === "OpenFile") {
      const path = typeof event.params.path === "string" ? event.params.path : "";
      const startLine = typeof event.params.startLine === "number" ? event.params.startLine : undefined;
      const endLine = typeof event.params.endLine === "number" ? event.params.endLine : undefined;
      if (!path || !host.openFile) return;
      setError(null);
      host.openFile(path, startLine, endLine)
        .then((opened) => { if (!opened) setError(`Could not open ${path}.`); })
        .catch((cause: unknown) => setError(messageOf(cause, `Could not open ${path}.`)));
      return;
    }
    if (event.type === "CopyText") {
      const text = typeof event.params.text === "string" ? event.params.text : "";
      setError(null);
      copyTextToClipboard(text)
        .then(() => setCopied(true))
        .catch((cause: unknown) => setError(messageOf(cause, "Could not copy text.")));
      return;
    }
    if (event.type === "OpenPage") {
      const pageId = typeof event.params.pageId === "string" ? event.params.pageId.trim() : "";
      const versionId = typeof event.params.versionId === "string" ? event.params.versionId.trim() : "";
      if (!pageId) return;
      if (UUID.test(pageId)) {
        panel.openTab({
          tab: PAGE_THREAD_TAB,
          title: "Page",
          params: {
            pageId,
            ...(UUID.test(versionId) ? { versionId } : {}),
          },
        });
      } else {
        navigate.toPluginPanel("pages", { subPath: pageId });
      }
      return;
    }
    if (event.type === "OpenThread") {
      const targetThreadId = typeof event.params.threadId === "string" ? event.params.threadId.trim() : "";
      if (!targetThreadId) return;
      navigate.toThread(targetThreadId, event.params.split === true ? { split: true } : undefined);
      return;
    }
    if (event.type === "PinCard") {
      const rawTitle = typeof event.params.title === "string" ? event.params.title.trim() : "";
      const pinTitle = rawTitle || resolveHeading();
      setError(null);
      const request = !hidePinAction && status === "closed"
        ? pin({ pinKey: fenceKey, title: pinTitle, code, language: pinLanguage })
        : threadId
          ? rpc.call("pinCard", { threadId, pinKey: fenceKey, title: pinTitle, code, language: pinLanguage })
          : Promise.resolve(undefined);
      request.catch((cause: unknown) => setError(messageOf(cause, "Could not pin card.")));
      return;
    }
    if (event.type !== BuiltinActionType.ContinueConversation) return;
    const heading = card.current?.querySelector("h1, h2, h3, h4")?.textContent ?? undefined;
    const { text, context, quote } = replyParts(event, fields.current, heading);
    const form = event.formName ?? "";
    const uploaded: UploadedAttachment[] = attachmentsRef.current?.getItems(form) ?? [];
    if (!text && uploaded.length === 0) return;
    // Lock before sending, so a double click sends once. A failed send unlocks.
    mark(form, event.humanFriendlyMessage || text || "Attached files");
    const attachmentParts = uploaded.map((item) => item.type === "localImage"
      ? { type: "localImage" as const, path: item.path, ...(item.sourceProjectId ? { sourceProjectId: item.sourceProjectId } : {}) }
      : {
          type: "localFile" as const,
          path: item.path,
          name: item.name,
          ...(item.mimeType ? { mimeType: item.mimeType } : {}),
          ...(item.sizeBytes ? { sizeBytes: item.sizeBytes } : {}),
          ...(item.sourceProjectId ? { sourceProjectId: item.sourceProjectId } : {}),
        });
    // The bubble shows only the answer; the agent also gets the question in a part only it sees.
    const input = [
      ...(text ? [{ type: "text" as const, text, mentions: [] }] : []),
      ...attachmentParts,
      ...(context ? [{ type: "text" as const, text: context, visibility: "agent-only" as const, mentions: [] }] : []),
    ];
    setError(null);
    // Record the reply first, so the header over the sent message finds it. A failed record still sends.
    const record = text
      ? recordReply(sdk.threads as unknown as ReplyThreads, threadId, text, fenceKey, quote).catch(() => undefined)
      : Promise.resolve();
    record
      .then(() => sdk.threads.send({ threadId, mode: "queue-if-active", input }))
      .catch((cause: unknown) => {
        mark(form, null);
        setError(messageOf(cause, "Could not send to the thread."));
      });
  }, [sdk, rpc, host, panel, navigate, threadId, fenceKey, hidePinAction, status, pin, resolveHeading, code, pinLanguage, mark]);

  // A fence that ends without a root shows BB's code block. The Renderer stays mounted, so its state survives.
  const failed = !code.trim() || (status !== "streaming" && hasRoot === false);
  const showChrome = !failed && status !== "streaming";

  const panelMenuTriggerClass = `inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground data-[state=open]:bg-state-hover data-[state=open]:text-foreground ${focusRing}`;
  const pillMenuTriggerClass = `inline-flex h-full w-6 cursor-pointer items-center justify-center rounded-r-[5px] border-l border-border text-muted-foreground hover:bg-state-hover hover:text-foreground data-[state=open]:bg-state-hover data-[state=open]:text-foreground ${focusRing}`;
  const hoverMenuTriggerClass = `inline-flex size-6 cursor-pointer items-center justify-center rounded-md border border-border bg-background/90 text-muted-foreground opacity-0 transition-opacity hover:bg-state-hover hover:text-foreground focus-visible:opacity-100 group-hover/spec:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100 ${focusRing}`;

  const pillShell = "inline-flex h-6 items-center rounded-md border border-border bg-background/90 text-[11px] text-muted-foreground";
  const pollButtons = (trailingMenu: boolean) => (
    <>
      <button
        type="button"
        aria-label={paused ? "Resume auto-refresh" : "Pause auto-refresh"}
        title={paused ? "Resume auto-refresh" : "Pause auto-refresh"}
        onClick={onTogglePause}
        className={`inline-flex h-full cursor-pointer items-center gap-1.5 rounded-l-[5px] px-2 hover:bg-state-hover hover:text-foreground ${focusRing}`}
      >
        <span aria-hidden className={`size-1.5 rounded-full ${paused ? "bg-muted-foreground" : "bg-success"}`} />
        <span className="tabular-nums">{paused ? "Paused" : `Live · ${pollSeconds}s`}</span>
      </button>
      <button
        type="button"
        aria-label="Refresh data"
        title="Refresh data"
        onClick={onRefresh}
        className={`inline-flex h-full w-6 cursor-pointer items-center justify-center border-l border-border ${trailingMenu ? "" : "rounded-r-[5px]"} hover:bg-state-hover hover:text-foreground ${focusRing}`}
      >
        <ActivityMotion motion="spin" active={refreshing || queryLoading} icon="ArrowReloadHorizontal" aria-hidden className="size-3" />
      </button>
    </>
  );

  const renderActionsMenu = (triggerClass: string) => (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label="Card actions" title="Card actions" className={triggerClass}>
          <Icon name="MoreHorizontal" aria-hidden className="size-3.5" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content {...PORTAL_SCOPE} align="end" sideOffset={4} collisionPadding={8} style={{ zIndex: 75 }} className={`min-w-44 ${menuContent}`}>
          {!inPanel ? (
            <DropdownMenu.Item className={menuItem} onSelect={onOpenPanel}>
              <Icon name="ExternalLink" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span>Open in side panel</span>
            </DropdownMenu.Item>
          ) : null}
          {!hidePinAction ? (
            <DropdownMenu.Item className={menuItem} onSelect={() => void onTogglePin()}>
              <Icon name={isPinned ? "PinOff" : "Pin"} aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span>{isPinned ? "Unpin from thread" : "Pin to thread"}</span>
            </DropdownMenu.Item>
          ) : null}
          {queryIds.length > 0 ? (
            <DropdownMenu.Item className={menuItem} onSelect={onRefresh}>
              <Icon name="ArrowReloadHorizontal" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span>Refresh data</span>
            </DropdownMenu.Item>
          ) : null}
          <DropdownMenu.Item className={menuItem} onSelect={onReset}>
            <Icon name="RotateCcw" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span>Reset inputs</span>
          </DropdownMenu.Item>
          <DropdownMenu.Item className={menuItem} onSelect={() => void onCopy()}>
            <Icon name={copied ? "Check" : "Copy"} aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{copied ? "Copied source" : "Copy source"}</span>
          </DropdownMenu.Item>
          <DropdownMenu.Item className={menuItem} onSelect={() => setShowSource((shown) => !shown)}>
            <Icon name="Code" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{showSource ? "Hide source" : "Show source"}</span>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );

  const liveOverlayTitled = showChrome && pollSeconds !== null && (rootCard === "titled-card" || rootCard === "titled-sunk");
  const liveUnifiedPill = showChrome && pollSeconds !== null ? (
    <div className={pillShell}>
      {pollButtons(true)}
      {renderActionsMenu(pillMenuTriggerClass)}
    </div>
  ) : null;

  const liveTopBar = !inPanel && liveUnifiedPill && !liveOverlayTitled ? (
    <div className="mb-1.5 flex justify-end">{liveUnifiedPill}</div>
  ) : null;

  const cornerOverlay = !inPanel && showChrome ? (
    pollSeconds !== null ? (
      liveOverlayTitled ? (
        <div className={`absolute z-10 ${rootCard === "titled-card" ? "right-4 top-3.5" : "right-3 top-2.5"}`}>
          {liveUnifiedPill}
        </div>
      ) : null
    ) : (
      <div className={`absolute z-10 ${
        rootCard === "titled-card" || rootCard === "card" ? "right-3.5 top-3.5"
          : rootCard === "titled-sunk" || rootCard === "sunk" ? "right-2.5 top-2.5"
          : "right-1 top-1"
      }`}>
        {renderActionsMenu(hoverMenuTriggerClass)}
      </div>
    )
  ) : null;

  const renderer = (
    <div ref={card} hidden={failed} data-pages-fence={fenceKey} className={inPanel ? "min-w-0" : `group/spec relative my-2 min-w-0${liveOverlayTitled ? " [&_[data-spec-card-title]]:pr-40" : ""}`}>
      {liveTopBar}
      {cornerOverlay}
      <HostContext.Provider value={host}>
        <MotionBoundary>
          <AttachmentsProvider handleRef={attachmentsRef}>
            <SentContext.Provider value={sentValue}>
              <SpecRenderer
                key={renderEpoch}
                response={code}
                library={specLibrary}
                isStreaming={status === "streaming"}
                initialState={renderEpoch === 0 ? initialState : undefined}
                onStateUpdate={onStateUpdate}
                onParseResult={onParseResult}
                onAction={onAction}
                toolProvider={tools}
                refreshNonce={refreshNonce}
                queryIds={queryIds}
                onQueryLoadingChange={setQueryLoading}
              />
            </SentContext.Provider>
          </AttachmentsProvider>
        </MotionBoundary>
      </HostContext.Provider>
      {error ? <QuietLine tone="error">{error}</QuietLine> : null}
      {!failed && showSource ? (
        sourcePreview ? <div className="mt-2">{sourcePreview}</div>
          : <pre className="mt-3 overflow-x-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs text-foreground"><code>{code}</code></pre>
      ) : null}
    </div>
  );

  if (inPanel) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border pl-3 pr-2">
          <h2 className="min-w-0 truncate text-xs font-medium text-foreground">{title || "Pages UI"}</h2>
          <div className="flex items-center gap-1.5">
            {showChrome && pollSeconds !== null ? <div className={pillShell}>{pollButtons(false)}</div> : null}
            {showChrome ? renderActionsMenu(panelMenuTriggerClass) : null}
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mx-auto max-w-[728px]">
            {renderer}
            {failed ? <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs text-foreground"><code>{code}</code></pre> : null}
          </div>
        </div>
      </div>
    );
  }

  return <>
    {failed ? sourcePreview : null}
    {renderer}
  </>;
}

/**
 * One ```openui-lang fence in an assistant reply, rendered with the spec library as it streams.
 * BB keeps this component mounted for the whole stream. A fence that never parses shows BB's code block.
 */
export function SpecFence({ code, language, status, index, message, Original }: ExperimentalCodeFenceRendererProps) {
  return <SpecCard
    code={code}
    language={language}
    status={status}
    threadId={message.threadId}
    fenceKey={`${message.id}#${language}#${index}`}
    sourcePreview={<Original />}
  />;
}

/** Expanded openui-lang card opened inside the thread side panel. */
export function SpecPanelView({
  code,
  language = "openui-lang",
  threadId,
  fenceKey,
  title,
}: {
  code: string;
  language?: string;
  threadId: string;
  fenceKey?: string;
  title?: string;
}) {
  return <SpecCard
    code={code}
    language={language}
    status="closed"
    threadId={threadId}
    fenceKey={fenceKey || `panel:${threadId}`}
    inPanel
    title={title}
  />;
}
