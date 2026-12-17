import { useMemo } from "react";
import {
  experimental_Icon as HostIcon,
  experimental_useRpcKeyedQuery,
  useRealtime,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import { statusLabels } from "./task-layout.js";
import {
  threadTaskSummariesContract,
  type TaskThreadSummary,
} from "./thread-summaries-contract.js";

function truncateLabel(text: string, max = 16): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

export function useTaskRowMetadata({
  threads,
}: ExperimentalThreadRowMetadataDataInput): Record<string, TaskThreadSummary> {
  const keys = useMemo(
    () => Array.from(new Set(threads.map((thread) => thread.id))),
    [threads],
  );
  const query = experimental_useRpcKeyedQuery({
    contract: threadTaskSummariesContract,
    method: "threadTaskSummaries",
    keys,
    enabled: keys.length > 0,
  });
  const { refetch } = query;
  useRealtime("tasks-changed", () => {
    void refetch();
  });
  return query.data ?? {};
}

export function TaskRowMetadataBadge({
  thread,
  data,
}: ExperimentalThreadRowMetadataProps<Record<string, TaskThreadSummary>>) {
  const summary = data?.[thread.id];
  if (!summary) return null;
  const text = summary.key ?? truncateLabel(summary.title);
  const statusLabel = statusLabels[summary.status] ?? summary.status;
  return (
    <span
      className="inline-flex min-w-0 max-w-28 shrink items-center gap-0.5 text-muted-foreground"
      title={`${summary.key ? `${summary.key} · ` : ""}${summary.title} · ${statusLabel}`}
    >
      <HostIcon name="task-workspaces/tasks" className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{text}</span>
    </span>
  );
}
