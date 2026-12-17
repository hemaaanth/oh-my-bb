import { useCallback, useEffect, useState } from "react";
import {
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  useRpc,
  type ExperimentalThreadContextCardProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract, ShareStatus } from "./contract";
import {
  OPEN_SHARE,
  useShareSignals,
  type OpenShareRequest,
} from "./share-shared";

export default function ShareThreadContextCardRow({
  threadId,
}: ExperimentalThreadContextCardProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [share, setShare] = useState<ShareStatus | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await rpc.call("share", { threadId });
      setShare(result.share);
    } catch {
      // Leave prior share state unchanged on transient failure.
    }
  }, [rpc, threadId]);

  useEffect(() => {
    setShare(null);
    void load();
  }, [load]);

  useShareSignals(() => {
    void load();
  }, threadId);

  if (!share) return null;

  const modeLabel = share.mode === "review" ? "Pinpoint review" : "Live";
  const trailing = share.ready ? modeLabel : "Preparing…";

  return (
    <ThreadContextCardRow
      icon="session-share/share"
      label="Session share"
      trailing={trailing}
      title={`${share.title} · ${trailing}`}
      onClick={() => {
        const returnFocusTo =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        window.dispatchEvent(
          new CustomEvent<OpenShareRequest>(OPEN_SHARE, {
            detail: { threadId, returnFocusTo },
          }),
        );
      }}
    />
  );
}
