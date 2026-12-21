import { useCallback, useEffect, useRef, useState } from "react";
import { experimental_useAppPanel, experimental_useQuestionFormHost, useBbContext, useBbNavigate, type PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { Button } from "./ui/button";
import { browserTab, requestControl } from "./browser-tab";

export function BrowserHandoff({ interaction, submit }: PluginPendingInteractionProps) {
  const { registerChoiceHandler } = experimental_useQuestionFormHost();
  const panel = experimental_useAppPanel(), navigate = useBbNavigate(), { threadId } = useBbContext();
  const [reply, setReply] = useState<string | null>(null), [error, setError] = useState("");
  const [busy, setBusy] = useState(false), sending = useRef(false);
  const payload = interaction.payload as { workspace?: string; generation?: string; instructions?: string } | null;
  const instructions = typeof payload?.instructions === "string" ? payload.instructions.trim() : "";
  const note = instructions === interaction.title ? "" : instructions.startsWith(interaction.title + " ") && /[.!?]$/.test(interaction.title)
    ? instructions.slice(interaction.title.length).trim() : instructions;
  const answer = useCallback(async (value: { done: boolean; } | { reply: string; }) => {
    if (sending.current) return;
    sending.current = true; setBusy(true); setError("");
    try { await submit(value); } catch { setError("Couldn’t save your answer. Try again."); }
    finally { sending.current = false; setBusy(false); }
  }, [submit]);
  const other = threadId !== interaction.threadId, actions = useRef<HTMLDivElement>(null);
  const open = useCallback(() => {
    if (other) return navigate.toThread(interaction.threadId);
    if (!panel.openTab({ tab: browserTab })) return setError("Open this thread in BB and choose Browser from the panel menu.");
    setError("");
    if (payload?.generation) requestControl(interaction.threadId, payload.generation);
  }, [other, navigate, interaction.threadId, panel, payload?.generation]);
  useEffect(() => registerChoiceHandler(index => {
    const button = actions.current?.querySelectorAll("button")[index];
    if (reply !== null || !button || button.disabled) return false;
    button.click(); return true;
  }), [reply, registerChoiceHandler]);
  return <div className="min-w-0 space-y-2">
    {note && <p className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words text-sm text-muted-foreground">{note}</p>}
    {payload?.workspace && <p className="text-xs text-muted-foreground">Also on workspace {payload.workspace}.</p>}
    <div ref={actions} className="flex flex-wrap items-center gap-1">
      <Button size="sm" disabled={busy} onClick={open}>{other ? "Open thread" : "Open browser"}</Button>
      {payload?.workspace && !other && <Button size="sm" variant="outline" disabled={busy} onClick={() => answer({ done: true })}>Hand back control</Button>}
      <Button variant="ghost" size="sm" disabled={busy} aria-expanded={reply !== null} onClick={() => setReply(reply === null ? "" : null)}>Reply</Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => answer({ done: false })}>Cancel</Button>
    </div>
    {reply !== null && <form className="flex items-end gap-2" onSubmit={e => { e.preventDefault(); if (reply.trim()) void answer({ reply: reply.trim() }); }}>
      <textarea autoFocus aria-label="Reply to agent" placeholder="Add a note for the agent" className="min-w-0 flex-1 resize-y rounded-md border border-border bg-transparent p-2 text-sm" rows={2} maxLength={4000}
        disabled={busy} value={reply} onChange={e => setReply(e.target.value)} onKeyDown={e => {
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setReply(null); }
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); e.currentTarget.form?.requestSubmit(); }
        }} />
      <Button size="sm" type="submit" disabled={busy || !reply.trim()}>Send</Button>
    </form>}
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>;
}
