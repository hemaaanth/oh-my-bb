import { useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_lazy,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import "./app.css";
import { FxIcon, GatewayChatGPTIcon, GatewayClaudeIcon, NanocodexIcon } from "./provider-icons";
import { modelDisplayName } from "./src/model-catalog.js";
import { MODEL_GATEWAY_ROUTE_CHANGED } from "./src/realtime.js";
import type { accountPoolRpcContract } from "./src/rpc.js";

const GATEWAY_ICON = "model-gateway/gateway";

const LazyGatewayUsageFooter = experimental_lazy(() =>
  import("./app-views").then((module) => ({ default: module.GatewayUsageFooter })),
);
const LazyModelGatewaySettings = experimental_lazy(() =>
  import("./app-views").then((module) => ({ default: module.ModelGatewaySettings })),
);

type RoutePreview = {
  model: string | null;
  chainIndex: number;
  chain: string[];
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

function GatewayFallbackIndicator() {
  const composer = useComposer();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const connection = useRealtimeConnectionState();
  const [revision, refresh] = useState(0);
  const [state, setState] = useState<{
    threadId: string;
    route: RoutePreview | null;
  } | null>(null);
  useRealtime(MODEL_GATEWAY_ROUTE_CHANGED, (payload) => {
    if (typeof payload === "object" && payload !== null && "threadId" in payload && payload.threadId === threadId)
      refresh((value) => value + 1);
  });
  useEffect(() => {
    if (threadId === null) return;
    let current = true;
    void rpc.call("thread.route", { threadId }).then(
      (route) => { if (current) setState({ threadId, route }); },
      () => { if (current) setState(null); },
    );
    return () => { current = false; };
  }, [rpc, threadId, revision, connection]);
  const route = state?.threadId === threadId ? state.route : null;
  if (route === null || route.chainIndex === 0) return null;
  const target = route.model ?? route.chain[route.chainIndex] ?? "Gateway";
  return <GatewayModelPill model={target} accountLabel={route.accountLabel} />;
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "gateway-fallback",
    scopes: ["thread"],
    actions: [{ id: "fallback", component: GatewayFallbackIndicator }],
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
