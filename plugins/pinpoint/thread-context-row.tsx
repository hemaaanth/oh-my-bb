import { useCallback, useEffect, useState } from "react";
import {
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useAppPanel,
  useRealtime,
  useRpc,
  type ExperimentalThreadContextCardProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import {
  formatPinCountsSummary,
  type ThreadPinCounts,
} from "./lib/thread-counts-contract";

export default function PinpointThreadContextCardRow({
  threadId,
}: ExperimentalThreadContextCardProps) {
  const rpc = useRpc<typeof rpcContract>();
  const panel = experimental_useAppPanel();
  const [counts, setCounts] = useState<ThreadPinCounts | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await rpc.call("threadCounts", { keys: [threadId] });
      setCounts(result[threadId] ?? null);
    } catch {
      // Leave prior count untouched on transient failure.
    }
  }, [rpc, threadId]);

  useEffect(() => {
    setCounts(null);
    void load();
  }, [load]);

  useRealtime("pinpoint", (payload) => {
    if (
      payload &&
      typeof payload === "object" &&
      "threadId" in payload &&
      payload.threadId === threadId
    ) {
      void load();
    }
  });

  if (!counts || counts.total <= 0) return null;

  const summary = formatPinCountsSummary(counts);
  return (
    <ThreadContextCardRow
      icon="pinpoint/target"
      label="Pinpoint"
      trailing={summary}
      title={`Open Pinpoint feedback (${summary})`}
      onClick={() =>
        panel.openTab({
          tab: {
            id: "browser",
            context: { kind: "thread" },
            availability: "action",
          },
          title: "Pinpoint",
        })
      }
    />
  );
}
