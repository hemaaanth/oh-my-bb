import { useCallback, useEffect, useState } from "react";
import {
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  useRealtime,
  useRpc,
  type ExperimentalThreadContextCardProps,
} from "@get-bb/plugin-sdk/app";
import type { SandboxProvider } from "../src/backend.js";
import type { sandboxRpcContract } from "../src/contract.js";
import type { SandboxThreadResourcesView } from "../src/manager.js";

const PROVIDER_LABELS: Record<SandboxProvider, string> = {
  daytona: "Daytona",
  modal: "Modal",
  e2b: "E2B",
  box: "Boat",
  freestyle: "Freestyle",
};

const STATE_LABELS = {
  live: "Running",
  resizing: "Resizing…",
  sleeping_pending: "Going to sleep…",
  sleeping: "Sleeping",
  waking: "Waking…",
  unavailable: "Unavailable",
  destroyed: "Destroyed",
} as const;

export default function SandboxContextCardRow({
  threadId,
}: ExperimentalThreadContextCardProps) {
  const rpc = useRpc<typeof sandboxRpcContract>();
  const [view, setView] = useState<SandboxThreadResourcesView | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await rpc.call("threadResources", { threadId, refresh: false }));
    } catch {
      // Leave prior status unchanged on transient lookup failure.
    }
  }, [rpc, threadId]);

  useEffect(() => {
    setView(null);
    void load();
  }, [load]);

  const managed = view?.managed === true;
  useRealtime(
    "sandboxes",
    useCallback(() => {
      if (managed) void load();
    }, [load, managed]),
  );

  if (view?.managed !== true) return null;

  const stateLabel = STATE_LABELS[view.state ?? "unavailable"];
  const cores = view.provisioned?.cpuCores ?? view.latest?.cpuCores ?? null;
  const trailing =
    view.state === "live" && cores !== null
      ? `${stateLabel} · ${cores} ${cores === 1 ? "core" : "cores"}`
      : stateLabel;
  const label = view.provider
    ? `${PROVIDER_LABELS[view.provider]} sandbox`
    : "Sandbox";

  return (
    <ThreadContextCardRow
      icon="Cloud"
      label={label}
      trailing={trailing}
      title={`${label} · ${trailing}`}
    />
  );
}
