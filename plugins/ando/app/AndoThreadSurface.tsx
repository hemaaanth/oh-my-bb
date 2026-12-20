import { useCallback, useEffect, useState } from "react";
import {
  experimental_Icon as BbIcon,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useAppPanel,
  useRealtime,
  useRpc,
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
import { Textarea } from "@/components/ui/textarea";
import {
  ANDO_STATUS_CHANNEL,
  type AndoApprovalItem,
  type AndoChatSummary,
  type AndoOutboxDraft,
  type AndoThreadLink,
  type AndoThreadLinkMetadata,
  type rpcContract,
} from "../contract.js";
import { formatConversationLabel } from "./useAndoData.js";

export const ANDO_THREAD_TAB = {
  context: { kind: "thread" as const },
  availability: "action" as const,
  id: "ando",
};

export function AndoThreadPanelTab({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [link, setLink] = useState<AndoThreadLink | null>(null);
  const [messages, setMessages] = useState<
    Array<{ id: string; authorName: string | null; content: string; createdAt: string | null }>
  >([]);
  const [drafts, setDrafts] = useState<AndoOutboxDraft[]>([]);
  const [queueItems, setQueueItems] = useState<AndoApprovalItem[]>([]);
  const [chats, setChats] = useState<AndoChatSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Attach form state
  const [convId, setConvId] = useState("");
  const [threadRootId, setThreadRootId] = useState("");
  const [syncMode, setSyncMode] = useState<"manual-pull" | "outbox-draft" | "auto-reply">("manual-pull");

  // Linked thread controls
  const [pullNote, setPullNote] = useState("");
  const [updateText, setUpdateText] = useState("");

  const refresh = useCallback(async () => {
    try {
      const [panel, chatRes] = await Promise.all([
        rpc.call("getThreadAndoPanel", { bbThreadId: threadId }),
        rpc.call("listAndoChats", {}).catch(() => ({ chats: [] })),
      ]);
      setLink(panel.link);
      setMessages(panel.recentMessages);
      setDrafts(panel.drafts);
      setQueueItems(panel.queueItems);
      setChats(chatRes.chats);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [rpc, threadId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useRealtime(
    ANDO_STATUS_CHANNEL,
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  if (loading) {
    return <div className="p-4 text-xs text-subtle-foreground">Loading Ando link...</div>;
  }

  if (!link) {
    return (
      <div className="p-4 space-y-4 text-xs">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <BbIcon name="ando/ando" className="h-4 w-4 text-foreground" />
            <h2 className="text-sm font-medium text-foreground">Attach thread to Ando</h2>
          </div>
          <p className="text-subtle-foreground">
            Tie this existing BB thread to an Ando conversation or thread. It keeps its current environment and stays in pull-only mode by default.
          </p>
        </div>

        <div className="space-y-3">
          {chats.length > 0 ? (
            <div className="space-y-1">
              <span className="text-muted-foreground">Ando conversation</span>
              <Select
                value={convId || "__none__"}
                onValueChange={(v) => setConvId(v === "__none__" ? "" : v)}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder="Choose a channel or DM…" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">Choose a channel or DM…</SelectItem>
                  {chats.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <div className="space-y-1">
              <span className="text-muted-foreground">Ando conversation ID</span>
              <Input
                type="text"
                value={convId}
                onChange={(e) => setConvId(e.target.value)}
                placeholder="UUID of Ando channel or DM"
                className="h-8 text-xs"
              />
            </div>
          )}

          <div className="space-y-1">
            <span className="text-muted-foreground">Thread root message ID (optional)</span>
            <Input
              type="text"
              value={threadRootId}
              onChange={(e) => setThreadRootId(e.target.value)}
              placeholder="Leave blank for conversation-level link"
              className="h-8 text-xs"
            />
          </div>

          <div className="space-y-1">
            <span className="text-muted-foreground">Sync behavior</span>
            <Select
              value={syncMode}
              onValueChange={(v) =>
                setSyncMode(v as "manual-pull" | "outbox-draft" | "auto-reply")
              }
            >
              <SelectTrigger className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="manual-pull">Manual pull & explicit publish</SelectItem>
                <SelectItem value="outbox-draft">Stage replies in Drafts</SelectItem>
                <SelectItem value="auto-reply">Auto-reply on settled turns</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <Button
            type="button"
            size="sm"
            className="w-full"
            disabled={busy || !convId.trim()}
            onClick={async () => {
              setBusy(true);
              setNotice(null);
              try {
                const matched = chats.find((c) => c.id === convId);
                await rpc.call("attachThread", {
                  bbThreadId: threadId,
                  conversationId: convId.trim(),
                  conversationName: matched?.name ?? null,
                  threadRootMessageId: threadRootId.trim() || null,
                  syncMode,
                });
                await refresh();
              } catch (err) {
                setNotice(err instanceof Error ? err.message : String(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Attaching…" : "Attach to Ando"}
          </Button>
        </div>

        {notice && <p className="text-destructive">{notice}</p>}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4 text-xs">
      <div className="flex items-start justify-between gap-2 border-b border-border pb-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <BbIcon name="ando/ando" className="h-4 w-4 shrink-0 text-foreground" />
            <span className="truncate text-sm font-medium text-foreground">
              {formatConversationLabel(link.conversationName)}
            </span>
          </div>
          <p className="mt-0.5 text-subtle-foreground">
            {link.linkMode} · {link.syncMode}
            {link.threadRootMessageId ? ` · thread ${link.threadRootMessageId.slice(0, 8)}` : ""}
          </p>
        </div>
        <button
          type="button"
          onClick={async () => {
            await rpc.call("unlinkThread", { scopeKey: link.scopeKey });
            await refresh();
          }}
          className="rounded-md border border-border bg-background px-2 py-1 text-subtle-foreground hover:text-foreground"
        >
          Unlink
        </button>
      </div>

      {queueItems.length > 0 && (
        <div className="rounded-md border border-border bg-surface-recessed/70 p-2.5 text-warning">
          {queueItems.length} new message{queueItems.length === 1 ? "" : "s"} waiting in this conversation. Pull below when ready.
        </div>
      )}

      {/* Pull context into this BB thread */}
      <div className="space-y-2 rounded-md border border-border bg-surface-recessed/40 p-3">
        <p className="font-medium text-foreground">Pull latest Ando messages into this thread</p>
        <Input
          type="text"
          value={pullNote}
          onChange={(e) => setPullNote(e.target.value)}
          placeholder="Optional note/instructions for your agent…"
          className="h-8 text-xs"
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setNotice(null);
            try {
              const res = await rpc.call("pullMessagesToThread", {
                bbThreadId: threadId,
                note: pullNote.trim() || undefined,
                limit: 10,
              });
              setPullNote("");
              setNotice(`Pulled ${res.pulledCount} messages into this thread.`);
            } catch (err) {
              setNotice(err instanceof Error ? err.message : String(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          Pull latest messages
        </Button>
      </div>

      {/* Explicit post / draft update back to Ando */}
      <div className="space-y-2 rounded-md border border-border bg-surface-recessed/40 p-3">
        <p className="font-medium text-foreground">Share an update to Ando</p>
        <Textarea
          rows={3}
          value={updateText}
          onChange={(e) => setUpdateText(e.target.value)}
          placeholder="Write a clean summary or PR link to post in this Ando conversation…"
          className="text-xs"
        />
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || !updateText.trim()}
            onClick={async () => {
              setBusy(true);
              setNotice(null);
              try {
                await rpc.call("postThreadUpdate", {
                  bbThreadId: threadId,
                  message: updateText.trim(),
                  asDraft: true,
                });
                setUpdateText("");
                setNotice("Saved to Ando Drafts.");
                await refresh();
              } catch (err) {
                setNotice(err instanceof Error ? err.message : String(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            Save draft
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy || !updateText.trim()}
            onClick={async () => {
              setBusy(true);
              setNotice(null);
              try {
                await rpc.call("postThreadUpdate", {
                  bbThreadId: threadId,
                  message: updateText.trim(),
                  asDraft: false,
                });
                setUpdateText("");
                setNotice("Posted update to Ando.");
                await refresh();
              } catch (err) {
                setNotice(err instanceof Error ? err.message : String(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            Post to Ando
          </Button>
        </div>
      </div>

      {drafts.length > 0 && (
        <div className="space-y-1.5">
          <p className="font-medium text-foreground">Pending Outbox drafts ({drafts.length})</p>
          {drafts.map((d) => (
            <div key={d.id} className="rounded-md border border-border bg-background p-2.5 space-y-2">
              <p className="whitespace-pre-wrap text-foreground">{d.draftText}</p>
              <button
                type="button"
                onClick={async () => {
                  await rpc.call("sendOutboxDraft", { id: d.id });
                  await refresh();
                }}
                className="rounded bg-foreground px-2 py-1 text-[11px] font-medium text-background"
              >
                Post now
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Recent Ando messages */}
      <div className="space-y-1.5">
        <p className="font-medium text-foreground">Recent Ando messages</p>
        {messages.length === 0 ? (
          <p className="text-subtle-foreground">No recent messages loaded.</p>
        ) : (
          <div className="space-y-2">
            {messages.slice(0, 10).map((m) => (
              <div key={m.id} className="rounded-md border border-border bg-background p-2.5">
                <p className="font-medium text-foreground">{m.authorName ?? "Member"}</p>
                <p className="mt-0.5 whitespace-pre-wrap text-subtle-foreground">{m.content}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      {notice && <p className="text-subtle-foreground">{notice}</p>}
    </div>
  );
}

export function AndoContextCardRow({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const panel = experimental_useAppPanel();
  const [meta, setMeta] = useState<AndoThreadLinkMetadata | null>(null);

  const load = useCallback(() => {
    rpc
      .call("listThreadLinkMetadata", { threadIds: [threadId] })
      .then((res) => setMeta(res.items[0] ?? null), () => {});
  }, [rpc, threadId]);

  useEffect(() => {
    load();
  }, [load]);

  useRealtime(ANDO_STATUS_CHANNEL, load);

  if (!meta) return null;
  const badgeCount = meta.pendingDraftCount + meta.pendingQueueCount;
  const trailing = badgeCount > 0 ? `${badgeCount} pending` : meta.syncMode;

  return (
    <ThreadContextCardRow
      icon="ando/ando"
      label={formatConversationLabel(meta.conversationName)}
      trailing={trailing}
      onClick={() => panel.openTab({ tab: ANDO_THREAD_TAB, title: "Ando" })}
    />
  );
}

export function AndoRowMetadataBadge({
  thread,
  data,
}: {
  thread: { id: string };
  data: Map<string, AndoThreadLinkMetadata>;
}) {
  const meta = data.get(thread.id);
  if (!meta) return null;
  const pending = meta.pendingDraftCount + meta.pendingQueueCount;
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
      <BbIcon name="ando/ando" className="size-3 shrink-0" />
      <span className="truncate max-w-[120px]">
        {formatConversationLabel(meta.conversationName, "Ando")}
      </span>
      {pending > 0 && (
        <span className="text-[10px] tabular-nums text-warning">· {pending}</span>
      )}
    </span>
  );
}
