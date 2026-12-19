import { useCallback, useEffect, useRef, useState } from "react";
import { experimental_Icon as Icon, experimental_useQuestionFormHost, useRpc, type PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import type { browserHandoffRpcContract } from "../src/browser-handoff-contract";
import { BrowserFrame, ViewerStallNotice } from "./browser-live";
import { ActivityMotion } from "./ui/activity-motion";
import { Button } from "./ui/button";
import {useViewerPopout} from "./viewer-controls";

const ACTION_ICONS = {
  done: "Check",
  cancel: "X",
  reply: "MessageSquare",
  send: "Sent",
  external: "ExternalLink",
  note: "FileText",
} as const;

function ActionIcon({ name }: { name: keyof typeof ACTION_ICONS }) {
  return <Icon name={ACTION_ICONS[name]} aria-hidden className="size-4" />;
}

export function BrowserHandoff({ interaction, submit }: PluginPendingInteractionProps) {
  const { registerChoiceHandler } = experimental_useQuestionFormHost();
  const rpc = useRpc<typeof browserHandoffRpcContract>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [reply, setReply] = useState("");
  const frame=useRef<HTMLIFrameElement>(null);
  const [viewerError,setViewerError]=useState<string|null>(null);
  const [attempt,setAttempt]=useState(0);
  const payload = interaction.payload as { instructions?: unknown; host?: unknown; viewerUrl?: unknown; viewerExpiresAt?: unknown; inlineViewer?: unknown; viewerNotice?:unknown } | null;
  const initialViewerUrl = typeof payload?.viewerUrl === "string" ? payload.viewerUrl : null;
  const initialExpiresAt = typeof payload?.viewerExpiresAt === "number" && Number.isFinite(payload.viewerExpiresAt) ? payload.viewerExpiresAt : null;
  const initialInlineViewer = payload?.inlineViewer === true;
  const [viewerState, setViewerState] = useState(() => ({
    url: initialViewerUrl,
    expiresAt: initialExpiresAt,
    inline: initialInlineViewer,
  }));
  const [viewerExpired, setViewerExpired] = useState(() => initialExpiresAt !== null && initialExpiresAt <= Date.now());
  const [refreshingViewer, setRefreshingViewer] = useState(false);

  useEffect(() => {
    setViewerState({ url: initialViewerUrl, expiresAt: initialExpiresAt, inline: initialInlineViewer });
    setViewerExpired(initialExpiresAt !== null && initialExpiresAt <= Date.now());
  }, [interaction.id, initialViewerUrl, initialExpiresAt, initialInlineViewer]);

  useEffect(() => {
    const expiresAt = viewerState.expiresAt;
    if (!viewerState.url || expiresAt === null) {
      setViewerExpired(false);
      return;
    }
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      setViewerExpired(true);
      return;
    }
    setViewerExpired(false);
    const timer = window.setTimeout(() => setViewerExpired(true), remaining);
    return () => window.clearTimeout(timer);
  }, [viewerState.url, viewerState.expiresAt]);

  const refreshViewer = useCallback(async () => {
    if (refreshingViewer) return;
    setRefreshingViewer(true);
    setViewerError(null);
    try {
      const next = await rpc.call("refreshBrowserHandoff", { threadId: interaction.threadId });
      const nextExpiresAt = typeof next.viewerExpiresAt === "number" ? next.viewerExpiresAt : null;
      setViewerState({ url: next.viewerUrl ?? null, expiresAt: nextExpiresAt, inline: next.inlineViewer });
      setViewerExpired(nextExpiresAt !== null && nextExpiresAt <= Date.now());
    } catch (cause) {
      setViewerError(cause instanceof Error ? cause.message : "Couldn’t refresh the browser session link.");
    } finally {
      setRefreshingViewer(false);
    }
  }, [interaction.threadId, refreshingViewer, rpc]);

  const activeViewerUrl = viewerExpired ? null : viewerState.url;
  const popout=useViewerPopout(frame,viewerState.inline&&activeViewerUrl?activeViewerUrl:null,attempt);
  const instructions = typeof payload?.instructions === "string" && payload.instructions.trim() ? payload.instructions.trim() : "Complete the browser action.";
  const firstSentence = instructions.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/u, 1)[0];
  const summary = firstSentence.length > 100 ? `${firstSentence.slice(0, 97).trimEnd()}…` : firstSentence;
  const answer = useCallback((value: { done: boolean } | { reply: string }) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(false);
    void submit(value).catch(() => setError(true)).finally(() => { busyRef.current = false; setBusy(false); });
  }, [submit]);
  useEffect(() => registerChoiceHandler(index => {
    if (busyRef.current || replyOpen || index < 0 || index > 2) return false;
    if (index === 2) setReplyOpen(true); else answer({ done: index === 0 });
    return true;
  }), [registerChoiceHandler, answer, replyOpen]);
  const sendReply = () => { if (reply.trim()) answer({ reply: reply.trim() }); };
  return <div data-browser-handoff-card className="min-w-0 space-y-2 text-sm">
    <div className="flex min-w-0 flex-wrap items-start gap-2">
      <p className="min-w-0 flex-[1_1_16rem] truncate py-1.5 leading-5" title={firstSentence}>{summary}</p>
      <div className="flex shrink-0 items-center gap-1">
        {viewerState.url && (viewerExpired
          ? <button type="button" disabled={refreshingViewer || busy} className="grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-state-hover disabled:opacity-50" aria-label="Refresh session link" title="Session link expired — refresh to reopen" onClick={() => void refreshViewer()}><ActivityMotion motion="spin" active={refreshingViewer} icon="RotateCcw" aria-hidden className="size-4" /></button>
          : viewerState.inline
            ?<button type="button" disabled={!popout.canOpen} className="grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-state-hover disabled:opacity-50" aria-label="Open session" title={popout.canOpen?"Open browser session":"Preparing session link; use View here if viewing elsewhere"} onClick={()=>{try{popout.open();}catch(cause){setViewerError(cause instanceof Error?cause.message:'Couldn’t open the session.');}}}><ActionIcon name="external"/></button>
            :<a className="grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-state-hover" href={viewerState.url} target="_blank" rel="noopener noreferrer" aria-label="Open session" title="Open browser session"><ActionIcon name="external" /></a>)}
        <span title="Done — action completed"><Button size="icon" className="size-8" disabled={busy} aria-label="Done" onClick={() => answer({ done: true })}><ActionIcon name="done" /></Button></span>
        <span title="Reply to agent"><Button size="icon" className="size-8" variant="ghost" disabled={busy} aria-label="Reply to agent" aria-expanded={replyOpen} onClick={() => setReplyOpen(!replyOpen)}><ActionIcon name="reply" /></Button></span>
        <span title="Cancel browser task"><Button size="icon" className="size-8" variant="ghost" disabled={busy} aria-label="Cancel" onClick={() => answer({ done: false })}><ActionIcon name="cancel" /></Button></span>
      </div>
    </div>
    <details className="min-w-0 text-xs text-muted-foreground">
      <summary className="w-fit cursor-pointer select-none"><span className="ml-1 inline-flex items-center gap-1.5 align-middle"><ActionIcon name="note" />Details</span></summary>
      <div className="space-y-1.5 pt-2"><p className="whitespace-pre-wrap break-words">{instructions}</p><p>Browser paused{typeof payload?.host === "string" ? ` · ${payload.host}` : ""}. Keep passwords and codes in the browser.</p></div>
    </details>
    {viewerExpired && viewerState.url
      ? <p className="text-xs text-muted-foreground">Session link expired. <button type="button" disabled={refreshingViewer || busy} className="font-medium text-foreground underline underline-offset-2 disabled:opacity-50" onClick={() => void refreshViewer()}>{refreshingViewer ? "Refreshing…" : "Refresh link"}</button> to open the browser, then select Done.</p>
      : typeof payload?.viewerNotice==="string"&&<p className="text-xs text-muted-foreground">{payload.viewerNotice}</p>}
    {replyOpen && <form className="flex min-w-0 items-end gap-2" onSubmit={event => { event.preventDefault(); sendReply(); }}>
      <textarea autoFocus aria-label="Reply to agent" placeholder="Add context or give the agent a different direction…" maxLength={4000} rows={2} disabled={busy} className="min-w-0 flex-1 resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50" value={reply} onChange={event => setReply(event.target.value)} onKeyDown={event => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); event.stopPropagation(); sendReply(); }
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setReplyOpen(false); }
      }} />
      <span title="Send reply (Ctrl/⌘ Enter)"><Button size="icon" className="size-8 shrink-0" type="submit" disabled={busy || !reply.trim()} aria-label="Send reply"><ActionIcon name="send" /></Button></span>
    </form>}
    {viewerState.inline && activeViewerUrl && popout.stalled && <div className="overflow-hidden rounded-md border border-border"><ViewerStallNotice onOpen={()=>{try{popout.openInBrowser();}catch(cause){setViewerError(cause instanceof Error?cause.message:'Couldn’t open the session.');}}} onRetry={()=>{setViewerError(null);setAttempt(n=>n+1);}}/></div>}
    {viewerState.inline && activeViewerUrl && <BrowserFrame key={attempt} url={activeViewerUrl} frameRef={frame}/>}
    {viewerError&&<p role="alert" className="text-xs text-destructive">{viewerError}</p>}
    {error && <p role="alert" className="text-xs text-destructive">Couldn’t save your answer. Try again.</p>}
  </div>;
}
