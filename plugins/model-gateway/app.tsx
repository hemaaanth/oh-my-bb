import { useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_lazy,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import "./app.css";
import { FxIcon, GatewayChatGPTIcon, GatewayClaudeIcon, NanocodexIcon } from "./provider-icons";
import { modelDisplayName } from "./src/model-catalog.js";
import { MODEL_GATEWAY_ACCOUNTS_CHANGED, MODEL_GATEWAY_ROUTE_CHANGED } from "./src/realtime.js";
import type { accountPoolRpcContract } from "./src/rpc.js";

const GATEWAY_ICON = "model-gateway/gateway";
export const OPEN_THREAD_CHAIN_EVENT = "model-gateway:open-thread-chain";

const GATEWAY_PROVIDERS = new Set([
  "claude-code",
  "codex",
  "acp-omp",
  "acp-fx",
  "acp-nanocodex",
  "acp-prime-agent",
  "pi",
]);

const LazyGatewayUsageFooter = experimental_lazy(() =>
  import("./app-views").then((module) => ({ default: module.GatewayUsageFooter })),
);
const LazyModelGatewaySettings = experimental_lazy(() =>
  import("./app-views").then((module) => ({ default: module.ModelGatewaySettings })),
);
const LazyThreadChainOverlay = experimental_lazy(() =>
  import("./app-views").then((module) => ({ default: module.ThreadChainOverlay })),
);

export type OpenThreadChainDetail = {
  threadId: string;
  providerId?: string;
  returnFocusTo?: HTMLElement | null;
};

type ThreadChainSummary = {
  custom: boolean;
  chainIndex: number;
  model: string | null;
  accountLabel: string | null;
};

export function GatewayModelPill({ model, accountLabel }: { model: string; accountLabel: string | null }) {
  const label = modelDisplayName(model);
  const bare = model.replace(/^(?:model-gateway|openai-codex|openai|anthropic)\//u, "").replace(/^gw-/u, "");
  const VendorIcon = bare.startsWith("gpt-") ? GatewayChatGPTIcon : bare.startsWith("claude-") ? GatewayClaudeIcon : null;
  return <span role="status" aria-label={`Fallback: ${label}`}
    title={`Fallback: ${model}${accountLabel ? ` via ${accountLabel}` : ""}. Configured model unchanged.`}
    className="inline-flex max-w-48 items-center gap-1.5 rounded-full bg-warning/5 px-2 py-0.5 text-xs text-muted-foreground">
    {VendorIcon === null ? null : <VendorIcon className="size-3.5 shrink-0" />}
    <span className="truncate">{label}</span>
  </span>;
}

function useThreadChainSummaryMap(threadIds: readonly string[]): Map<string, ThreadChainSummary | null> {
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const connection = useRealtimeConnectionState();
  const [revision, refresh] = useState(0);
  const [map, setMap] = useState<Map<string, ThreadChainSummary | null>>(() => new Map());
  const key = threadIds.join(",");

  useRealtime(MODEL_GATEWAY_ROUTE_CHANGED, (payload) => {
    if (typeof payload === "object" && payload !== null && "threadId" in payload &&
      typeof payload.threadId === "string" && threadIds.includes(payload.threadId)) {
      refresh((value) => value + 1);
    }
  });
  useRealtime(MODEL_GATEWAY_ACCOUNTS_CHANGED, () => {
    refresh((value) => value + 1);
  });

  useEffect(() => {
    if (threadIds.length === 0) return;
    let active = true;
    void Promise.all(
      threadIds.map(async (threadId) => {
        try {
          const result = await rpc.call("thread.chain.get", { threadId });
          if (result === null) return [threadId, null] as const;
          return [
            threadId,
            {
              custom: result.custom,
              chainIndex: result.route?.chainIndex ?? 0,
              model: result.route?.model ?? null,
              accountLabel: result.route?.accountLabel ?? null,
            },
          ] as const;
        } catch {
          return [threadId, null] as const;
        }
      }),
    ).then((entries) => {
      if (active) setMap(new Map(entries));
    });
    return () => { active = false; };
  }, [rpc, key, revision, connection]);

  return map;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({
    id: "gateway-thread-chain",
    component: LazyThreadChainOverlay,
  });
  app.slots.experimental_threadAction({
    id: "gateway-chain",
    title: "Model fallback",
    icon: GATEWAY_ICON,
    group: "machine",
    order: 25,
    useData: ({ threadIds }) => useThreadChainSummaryMap(threadIds),
    item: ({ thread, data }) => {
      const summary = data.get(thread.id);
      const rawProvider = (thread as unknown as { providerId?: unknown }).providerId;
      const providerId = typeof rawProvider === "string" ? rawProvider : undefined;
      if (summary === null && (providerId === undefined || !GATEWAY_PROVIDERS.has(providerId))) {
        return null;
      }
      const fallbackActive = summary != null && summary.chainIndex > 0;
      const modelLabel = summary?.model ? modelDisplayName(summary.model) : null;
      const detailParts = [
        fallbackActive && summary?.accountLabel ? summary.accountLabel : null,
        summary?.custom ? "Custom chain" : null,
      ].filter((part): part is string => part !== null);
      return {
        label: fallbackActive && modelLabel ? `Fallback: ${modelLabel}` : "Model fallback",
        detail: detailParts.length > 0 ? detailParts.join(" · ") : undefined,
        icon: GATEWAY_ICON,
        run: () => {
          const active = document.activeElement;
          const triggerId = active?.closest('[role="menu"]')?.getAttribute("aria-labelledby");
          const returnFocusTo = (triggerId ? document.getElementById(triggerId) : null)
            ?? (active instanceof HTMLElement ? active : null);
          const detail: OpenThreadChainDetail = {
            threadId: thread.id,
            ...(providerId === undefined ? {} : { providerId }),
            returnFocusTo,
          };
          setTimeout(() => window.dispatchEvent(new CustomEvent(OPEN_THREAD_CHAIN_EVENT, { detail })), 0);
        },
      };
    },
  });
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "gateway-usage",
    label: "Model usage",
    icon: GATEWAY_ICON,
    component: LazyGatewayUsageFooter,
  });
  app.slots.settingsSection({
    id: "gateway",
    component: LazyModelGatewaySettings,
  });
  app.slots.experimental_providerIcon({
    providerKind: "agent",
    providerId: "acp-fx",
    icon: FxIcon,
  });
  app.slots.experimental_providerIcon({
    providerKind: "agent",
    providerId: "acp-nanocodex",
    icon: NanocodexIcon,
  });
});
