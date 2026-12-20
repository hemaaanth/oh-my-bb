import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import {
  ANDO_STATUS_CHANNEL,
  type AndoApprovalItem,
  type AndoDeliveryRow,
  type AndoOutboxDraft,
  type AndoStatusResponse,
  type AndoThreadLink,
  type AndoThreadLinkMetadata,
  type rpcContract,
} from "../contract.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function formatConversationLabel(
  name: string | null | undefined,
  fallback = "Direct message",
): string {
  const trimmed = name?.trim() ?? "";
  if (!trimmed || UUID_RE.test(trimmed)) return fallback;
  return trimmed;
}

export function useAndoStatus() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<AndoStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await rpc.call("status", null);
      setStatus(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useRealtime(
    ANDO_STATUS_CHANNEL,
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  return { status, loading, error, refresh, rpc };
}

export function useAndoWorkspaceData() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<AndoStatusResponse | null>(null);
  const [queue, setQueue] = useState<AndoApprovalItem[]>([]);
  const [outbox, setOutbox] = useState<AndoOutboxDraft[]>([]);
  const [links, setLinks] = useState<AndoThreadLink[]>([]);
  const [deliveries, setDeliveries] = useState<AndoDeliveryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [s, q, o, l, d] = await Promise.all([
        rpc.call("status", null),
        rpc.call("listQueue", { status: "pending", limit: 100 }),
        rpc.call("listOutbox", { status: "draft", limit: 100 }),
        rpc.call("listLinks", { linkMode: "all", limit: 100 }),
        rpc.call("listDeliveries", { limit: 60 }),
      ]);
      setStatus(s);
      setQueue(q.items);
      setOutbox(o.drafts);
      setLinks(l.links);
      setDeliveries(d.deliveries);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useRealtime(
    ANDO_STATUS_CHANNEL,
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  return { status, queue, outbox, links, deliveries, loading, error, refresh, rpc };
}

export function useAndoNavBadge() {
  const rpc = useRpc<typeof rpcContract>();
  const [counts, setCounts] = useState({
    pendingQueue: 0,
    pendingOutbox: 0,
    needsHumanWorkrooms: 0,
  });
  const timerRef = useRef<number | undefined>(undefined);

  const load = useCallback(() => {
    rpc
      .call("status", null)
      .then(
        (s) =>
          setCounts({
            pendingQueue: s.counts.pendingQueue,
            pendingOutbox: s.counts.pendingOutbox,
            needsHumanWorkrooms: s.counts.needsHumanWorkrooms ?? 0,
          }),
        () => {},
      );
  }, [rpc]);

  useEffect(() => {
    load();
    return () => window.clearTimeout(timerRef.current);
  }, [load]);

  useRealtime(
    ANDO_STATUS_CHANNEL,
    useCallback(() => {
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(load, 250);
    }, [load]),
  );

  const urgent = counts.pendingQueue + counts.needsHumanWorkrooms;
  const total = urgent + counts.pendingOutbox;
  if (total <= 0) return null;
  const label =
    counts.needsHumanWorkrooms > 0
      ? `${counts.needsHumanWorkrooms} Ando workroom${counts.needsHumanWorkrooms === 1 ? "" : "s"} needing attention`
      : counts.pendingQueue > 0
        ? `${counts.pendingQueue} Ando approval${counts.pendingQueue === 1 ? "" : "s"} waiting`
        : `${counts.pendingOutbox} Ando draft${counts.pendingOutbox === 1 ? "" : "s"} waiting`;
  return {
    count: total,
    tone: urgent > 0 ? ("warning" as const) : ("neutral" as const),
    label,
  };
}

export function useAndoThreadMetadataMap(threadIds: readonly string[]) {
  const rpc = useRpc<typeof rpcContract>();
  const [byThreadId, setByThreadId] = useState<Map<string, AndoThreadLinkMetadata>>(new Map());
  const key = useMemo(() => threadIds.slice(0, 200).join(","), [threadIds]);
  const [tick, setTick] = useState(0);

  useRealtime(
    ANDO_STATUS_CHANNEL,
    useCallback(() => {
      setTick((t) => t + 1);
    }, []),
  );

  useEffect(() => {
    if (!key) {
      setByThreadId(new Map());
      return;
    }
    const ids = key.split(",").filter(Boolean);
    let cancelled = false;
    rpc
      .call("listThreadLinkMetadata", { threadIds: ids })
      .then((res) => {
        if (cancelled) return;
        const next = new Map<string, AndoThreadLinkMetadata>();
        for (const item of res.items) next.set(item.bbThreadId, item);
        setByThreadId(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [rpc, key, tick]);

  return byThreadId;
}

export function realtimeDotClass(state: AndoStatusResponse["realtime"]["state"]): string {
  switch (state) {
    case "connected":
      return "bg-success";
    case "connecting":
    case "reconnecting":
      return "bg-warning";
    case "error":
      return "bg-destructive";
    default:
      return "bg-muted-foreground/50";
  }
}

export function realtimeTextClass(state: AndoStatusResponse["realtime"]["state"]): string {
  switch (state) {
    case "connected":
      return "text-success";
    case "connecting":
    case "reconnecting":
      return "text-warning";
    case "error":
      return "text-destructive";
    default:
      return "text-muted-foreground";
  }
}
