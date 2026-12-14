// Panel data hooks. The server publishes `webhooks-changed` after every write
// and every delivery, so views refresh instead of polling.
import { useCallback } from "react";
import {
  experimental_useRpcQuery,
  experimental_useRpcRefresh,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { CHANGED_CHANNEL, rpcContract, type EndpointView, type RpcContract } from "../contract.js";
import { messageOf } from "./ui.js";

export { CHANGED_CHANNEL };
export const PANEL_PATH = "webhooks";

export type Overview = { endpoints: EndpointView[]; deliverPath: string; publicBaseUrl: string | null };

export const useWebhooksRpc = () => useRpc<RpcContract>();

export type Targets = {
  projects: { id: string; name: string }[];
  automations: { available: boolean; items: { id: string; name: string }[]; message: string | null };
  receivers: { pluginId: string; name: string; description: string | null }[];
};

type QueryMethod = "webhooks_overview" | "webhooks_get" | "webhooks_integrations" | "webhooks_targets";

function useWebhooksQuery<Method extends QueryMethod>(
  method: Method,
  input: Parameters<typeof experimental_useRpcQuery<RpcContract, Method>>[0]["input"],
) {
  const query = experimental_useRpcQuery({ contract: rpcContract, method, input });
  const { refresh } = experimental_useRpcRefresh();
  useRealtime(CHANGED_CHANNEL, refresh);
  const refetch = useCallback(() => {
    void query.refetch();
  }, [query.refetch]);
  return {
    data: query.data ?? null,
    error: query.error ? messageOf(query.error) : null,
    refetch,
  };
}

export function useOverview() {
  return useWebhooksQuery("webhooks_overview", null);
}

export function useEndpoint(endpointId: string) {
  return useWebhooksQuery("webhooks_get", { endpointId });
}

export function useIntegrations() {
  return useWebhooksQuery("webhooks_integrations", null);
}

export function useTargets(projectId: string) {
  const id = projectId.trim();
  return useWebhooksQuery("webhooks_targets", id ? { projectId: id } : {}).data;
}

export const deliveryUrl = (publicBaseUrl: string | null, endpoint: EndpointView) =>
  `${publicBaseUrl ?? "https://<your-public-origin>"}${endpoint.deliveryPath}`;

export function describeAction(endpoint: EndpointView): string {
  const action = endpoint.action;
  if (action.type === "send") return `Send to thread ${action.threadId}`;
  if (action.type === "spawn") return `Spawn a thread in project ${action.projectId}`;
  if (action.type === "plugin") return `Hand to plugin ${action.pluginId}`;
  return `Run automation ${action.automationId}`;
}
