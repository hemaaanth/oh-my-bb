import { useEffect, useMemo, useState } from "react";
import {
  experimental_Icon as Icon,
  useRealtime,
  useRpc,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import type { PagesRpc } from "../contract.js";
import { REALTIME_CHANNEL } from "./data.js";

export type ThreadSummaryCounts = Record<string, { pages: number; pins: number }>;

/** Batch-loads page and pinned-card counts across sidebar threads in a single RPC call. */
export function useThreadSummaryCounts(input: ExperimentalThreadRowMetadataDataInput): ThreadSummaryCounts {
  const rpc = useRpc<PagesRpc>();
  const [counts, setCounts] = useState<ThreadSummaryCounts>({});
  const [revision, setRevision] = useState(0);

  const ids = useMemo(
    () => [...new Set(input.threads.map((thread) => thread.id).filter(Boolean))].sort().slice(0, 500),
    [input.threads],
  );
  const idsKey = ids.join("\n");

  useRealtime(REALTIME_CHANNEL, (payload) => {
    if (payload && typeof payload === "object" && "kind" in payload) {
      const kind = (payload as { kind?: unknown }).kind;
      if (kind === "kv" || kind === "thread-event") return;
    }
    setRevision((n) => n + 1);
  });

  useEffect(() => {
    if (!idsKey) {
      setCounts({});
      return;
    }
    const batchIds = idsKey.split("\n");
    let cancelled = false;
    rpc.call("threadSummaryCounts", { threadIds: batchIds })
      .then((res) => { if (!cancelled) setCounts(res.counts); })
      .catch(() => { /* preserve last known badges on transient RPC errors */ });
    return () => { cancelled = true; };
  }, [rpc, idsKey, revision]);

  return counts;
}

/** Compact sidebar metadata badge showing total published pages and pinned cards inside a blank page icon. */
export function ThreadBadges({ thread, data }: ExperimentalThreadRowMetadataProps<ThreadSummaryCounts>) {
  const entry = data?.[thread.id];
  if (!entry || (entry.pages === 0 && entry.pins === 0)) return null;
  const parts: string[] = [];
  if (entry.pages > 0) parts.push(`${entry.pages} ${entry.pages === 1 ? "page" : "pages"}`);
  if (entry.pins > 0) parts.push(`${entry.pins} ${entry.pins === 1 ? "pin" : "pins"}`);
  const summary = parts.join(" · ");
  const total = entry.pages + entry.pins;
  const countText = total > 9 ? "9+" : String(total);
  const label = `Pages: ${summary}`;
  return (
    <span
      title={label}
      aria-label={label}
      className="relative inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground"
    >
      <Icon name="pages/page-badge" aria-hidden className="size-3.5 shrink-0 opacity-60" />
      <span
        aria-hidden
        className={`pointer-events-none absolute inset-0 flex items-center justify-center pt-[0.5px] font-medium leading-none tabular-nums text-foreground/80 ${
          total > 9 ? "text-[7px] tracking-tighter" : "text-[8.5px]"
        }`}
      >
        {countText}
      </span>
    </span>
  );
}
