import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_Icon as HostIcon,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract, ShareStatus } from "./contract";

const SHARE_SIGNAL_CHANNEL = "session-share";

export function useShareRowMetadata({
  threads,
}: ExperimentalThreadRowMetadataDataInput): Record<string, ShareStatus> {
  const rpc = useRpc<typeof rpcContract>();
  const [byThread, setByThread] = useState<Record<string, ShareStatus>>({});
  const hasThreads = threads.length > 0;

  const refresh = useCallback(async () => {
    if (!hasThreads) return;
    try {
      const result = await rpc.call("list", null);
      const next: Record<string, ShareStatus> = {};
      for (const share of result.shares) {
        if (!next[share.threadId]) next[share.threadId] = share;
      }
      setByThread(next);
    } catch {
      // Retain last fetched share metadata across transient RPC failures.
    }
  }, [hasThreads, rpc]);

  useEffect(() => {
    if (hasThreads) void refresh();
  }, [hasThreads, refresh]);

  useRealtime(SHARE_SIGNAL_CHANNEL, () => {
    void refresh();
  });

  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    const previous = previousConnection.current;
    previousConnection.current = connection;
    if (connection === "connected" && previous === "reconnecting") {
      void refresh();
    }
  }, [connection, refresh]);

  return byThread;
}

export function ShareRowMetadataBadge({
  thread,
  data,
}: ExperimentalThreadRowMetadataProps<Record<string, ShareStatus>>) {
  const share = data?.[thread.id];
  if (!share) return null;
  const label = share.ready ? "Shared" : "Sharing…";
  const modeLabel = share.mode === "review" ? "Pinpoint review" : "View only";
  return (
    <span
      className="inline-flex shrink-0 items-center gap-0.5 text-muted-foreground"
      title={`Session Share: ${modeLabel}${share.ready ? "" : " · preparing"}`}
    >
      <HostIcon name="session-share/share" className="size-3 shrink-0" aria-hidden />
      <span>{label}</span>
    </span>
  );
}
