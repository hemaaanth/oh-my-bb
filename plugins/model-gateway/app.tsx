import {
  definePluginApp,
  experimental_lazy,
} from "@get-bb/plugin-sdk/app";
import "./app.css";
import { FxIcon, GatewayChatGPTIcon, GatewayClaudeIcon, NanocodexIcon } from "./provider-icons";
import { modelDisplayName } from "./src/model-catalog.js";

const GATEWAY_ICON = "model-gateway/gateway";

const LazyGatewayUsageFooter = experimental_lazy(() =>
  import("./app-views").then((module) => ({ default: module.GatewayUsageFooter })),
);
const LazyModelGatewaySettings = experimental_lazy(() =>
  import("./app-views").then((module) => ({ default: module.ModelGatewaySettings })),
);
const LazyThreadChainAction = experimental_lazy(() =>
  import("./app-views").then((module) => ({ default: module.ThreadChainHeaderAction })),
);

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

export default definePluginApp((app) => {
  app.composer.customize({
    id: "gateway-chain",
    scopes: ["thread"],
    actions: [{ id: "chain", component: LazyThreadChainAction }],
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
