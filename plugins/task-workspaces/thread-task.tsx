import { useCallback, useEffect, useState } from "react";
import {
  experimental_THREAD_ACTION_GROUPS as THREAD_ACTION_GROUPS,
  useBbNavigate,
  useRealtime,
  useRpc,
  type PluginRpcResult,
  type PluginThreadActionDataInput,
  type PluginThreadActionRegistration,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { statusLabels } from "./task-layout.js";

type ThreadTaskState = PluginRpcResult<(typeof rpcContract)["threadTask"]>;
type RpcClient = ReturnType<typeof useRpc<typeof rpcContract>>;
type BbNavigate = ReturnType<typeof useBbNavigate>;

type ThreadTaskActionData = {
  byThreadId: ReadonlyMap<string, ThreadTaskState>;
  rpc: RpcClient;
  navigate: BbNavigate;
};

const providerNames: Record<string, string> = { akiflow: "Akiflow", linear: "Linear", github: "GitHub" };

function useThreadTaskData({ threadIds }: PluginThreadActionDataInput): ThreadTaskActionData {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [byThreadId, setByThreadId] = useState<ReadonlyMap<string, ThreadTaskState>>(() => new Map());
  const [revision, setRevision] = useState(0);
  const bump = useCallback(() => setRevision((value) => value + 1), []);
  useRealtime("tasks-changed", bump);
  const key = threadIds.join("\0");

  useEffect(() => {
    const ids = key ? key.split("\0") : [];
    if (!ids.length) {
      setByThreadId(new Map());
      return;
    }
    let cancelled = false;
    void Promise.all(ids.map(async (threadId) => {
      try {
        return [threadId, await rpc.call("threadTask", { threadId })] as const;
      } catch {
        return null;
      }
    })).then((entries) => {
      if (cancelled) return;
      const next = new Map<string, ThreadTaskState>();
      for (const entry of entries) {
        if (entry) next.set(entry[0], entry[1]);
      }
      setByThreadId(next);
    });
    return () => { cancelled = true; };
  }, [rpc, key, revision]);

  return { byThreadId, rpc, navigate };
}

export function threadTaskHeaderActions(): PluginThreadActionRegistration<ThreadTaskActionData>[] {
  return [
    {
      id: "task",
      title: "Attached task",
      icon: "task-workspaces/tasks",
      group: THREAD_ACTION_GROUPS.organize,
      order: 1,
      placement: "header",
      useData: useThreadTaskData,
      item({ thread, data }) {
        const state = data.byThreadId.get(thread.id);
        const attached = state?.attachedTasks ?? [];
        if (attached.length) {
          const identifiers = attached.map((task) => task.identifier).join(", ");
          const details = attached.map((task) => `${task.identifier}: ${task.title} · ${statusLabels[task.status]}`).join(" | ");
          return {
            label: identifiers,
            detail: details,
            icon: "task-workspaces/tasks",
            run() {
              data.navigate.toPluginPanel("tasks");
            },
          };
        }
        const suggestion = state?.suggested;
        if (!suggestion) return null;
        return {
          label: `Attach ${suggestion.identifier}`,
          detail: `Suggested: ${suggestion.title}`,
          icon: "task-workspaces/task-add",
          async run() {
            await data.rpc.call("attachExistingChat", { taskId: suggestion.id, threadId: thread.id });
          },
        };
      },
    },
    {
      id: "task-proposal",
      title: "Accept stage suggestion",
      icon: "Check",
      group: THREAD_ACTION_GROUPS.organize,
      order: 2,
      placement: "header",
      useData: useThreadTaskData,
      item({ thread, data }) {
        const state = data.byThreadId.get(thread.id);
        const task = state?.attachedTasks.find((item) => Boolean(item.run?.proposedStatus));
        const proposed = task?.run?.proposedStatus;
        if (!task || !proposed) return null;
        return {
          label: `Mark ${statusLabels[proposed]}`,
          detail: `${task.identifier}: ${task.title}`,
          icon: "Check",
          async run() {
            await data.rpc.call("resolveRunProposal", { taskId: task.id, accept: true });
          },
        };
      },
    },
    {
      id: "task-open-external",
      title: "Open task in provider",
      icon: "ExternalLink",
      group: THREAD_ACTION_GROUPS.organize,
      order: 3,
      placement: "header",
      useData: useThreadTaskData,
      item({ thread, data }) {
        const state = data.byThreadId.get(thread.id);
        const task = state?.attachedTasks[0];
        const link = task?.refs.find((ref) => ref.url);
        if (!task || !link?.url) return null;
        const url = link.url;
        return {
          label: `Open in ${providerNames[link.provider] ?? link.provider}`,
          detail: `${task.identifier}: ${task.title}`,
          icon: "ExternalLink",
          run() {
            data.navigate.openUrl(url);
          },
        };
      },
    },
    {
      id: "task-detach",
      title: "Detach task from chat",
      icon: "task-workspaces/unlink",
      group: THREAD_ACTION_GROUPS.organize,
      order: 4,
      placement: "header",
      useData: useThreadTaskData,
      item({ thread, data }) {
        const state = data.byThreadId.get(thread.id);
        const task = state?.attachedTasks[0];
        if (task) {
          return {
            label: `Detach ${task.identifier}`,
            detail: "Detach from this chat",
            icon: "task-workspaces/unlink",
            async run() {
              await data.rpc.call("detachTaskThread", { threadId: thread.id, taskId: task.id });
            },
          };
        }
        const suggestion = state?.suggested;
        if (!suggestion) return null;
        return {
          label: `Not ${suggestion.identifier}`,
          detail: "Dismiss suggested task",
          icon: "X",
          async run() {
            await data.rpc.call("declineThreadTask", { threadId: thread.id, taskId: suggestion.id });
          },
        };
      },
    },
  ];
}
