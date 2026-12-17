import { useMemo } from "react";
import {
  experimental_Icon as HostIcon,
  experimental_useRpcKeyedQuery,
  useRealtime,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import {
  formatPinCountsSummary,
  threadCountsContract,
  type ThreadPinCounts,
} from "./lib/thread-counts-contract";

export function usePinpointRowMetadata({
  threads,
}: ExperimentalThreadRowMetadataDataInput): Record<string, ThreadPinCounts> {
  const keys = useMemo(
    () => Array.from(new Set(threads.map((thread) => thread.id))),
    [threads],
  );
  const query = experimental_useRpcKeyedQuery({
    contract: threadCountsContract,
    method: "threadCounts",
    keys,
    enabled: keys.length > 0,
  });
  const { refetch, refetchKeys } = query;
  useRealtime("pinpoint", (payload) => {
    const threadId =
      payload &&
      typeof payload === "object" &&
      "threadId" in payload &&
      typeof payload.threadId === "string"
        ? payload.threadId
        : null;
    if (threadId) void refetchKeys([threadId]);
    else void refetch();
  });
  return query.data ?? {};
}

export function PinpointRowMetadataBadge({
  thread,
  data,
}: ExperimentalThreadRowMetadataProps<Record<string, ThreadPinCounts>>) {
  const counts = data?.[thread.id];
  if (!counts || counts.total <= 0) return null;
  const label = formatPinCountsSummary(counts);
  return (
    <span
      className="inline-flex shrink-0 items-center gap-0.5 text-muted-foreground"
      title={`Pinpoint feedback: ${label}`}
    >
      <HostIcon name="pinpoint/target" className="size-3 shrink-0" aria-hidden />
      <span className="tabular-nums">{counts.total}</span>
    </span>
  );
}
