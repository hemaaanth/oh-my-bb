import { useCallback, useEffect, useState } from "react";
import {
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  useBbNavigate,
  useRealtime,
  useRpc,
  type ExperimentalThreadContextCardProps,
  type PluginRpcResult,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { statusLabels } from "./task-layout.js";

type ThreadTaskState = PluginRpcResult<(typeof rpcContract)["threadTask"]>;

export default function TaskThreadContextCardRow({
  threadId,
}: ExperimentalThreadContextCardProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [tasks, setTasks] = useState<ThreadTaskState["attachedTasks"]>([]);

  const load = useCallback(async () => {
    try {
      const result = await rpc.call("threadTask", { threadId });
      setTasks(result.attachedTasks);
    } catch {
      // Preserve last loaded state on transient RPC error.
    }
  }, [rpc, threadId]);

  useEffect(() => {
    setTasks([]);
    void load();
  }, [load]);

  useRealtime("tasks-changed", () => {
    void load();
  });

  if (tasks.length === 0) return null;

  return (
    <>
      {tasks.map((task) => {
        const key = task.identifiers.find(Boolean);
        const label = key ? `${key} ${task.title}` : task.title;
        const statusText = statusLabels[task.status] ?? task.status;
        return (
          <ThreadContextCardRow
            key={task.id}
            icon="task-workspaces/tasks"
            label={label}
            trailing={statusText}
            title={`${label} · ${statusText}`}
            onClick={() => navigate.toPluginPanel("tasks")}
          />
        );
      })}
    </>
  );
}
