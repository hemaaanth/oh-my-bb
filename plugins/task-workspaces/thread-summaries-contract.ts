export type TaskSummaryStatus =
  | "triage"
  | "backlog"
  | "todo"
  | "doing"
  | "blocked"
  | "review"
  | "done"
  | "cancelled";

export type TaskSummaryPriority = "urgent" | "high" | "medium" | "low" | null;

export interface TaskThreadSummary {
  taskId: string;
  key: string | null;
  title: string;
  status: TaskSummaryStatus;
  priority: TaskSummaryPriority;
}

const VALID_STATUSES = new Set<string>([
  "triage",
  "backlog",
  "todo",
  "doing",
  "blocked",
  "review",
  "done",
  "cancelled",
]);

function schemaOf<T>(
  validateFn: (
    value: unknown,
  ) =>
    | { readonly value: T }
    | { readonly issues: readonly { readonly message: string }[] },
) {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "task-workspaces",
      types: undefined as unknown as { readonly input: T; readonly output: T },
      validate: validateFn,
    },
  };
}

export const threadTaskSummariesContract = {
  threadTaskSummaries: {
    input: schemaOf<{ keys: string[] }>((value) => {
      if (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        "keys" in value &&
        Array.isArray((value as { keys?: unknown }).keys) &&
        (value as { keys: unknown[] }).keys.every((k) => typeof k === "string")
      ) {
        return { value: value as { keys: string[] } };
      }
      return { issues: [{ message: "Invalid threadTaskSummaries input" }] };
    }),
    output: schemaOf<Record<string, TaskThreadSummary>>((value) => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return { issues: [{ message: "Invalid threadTaskSummaries output" }] };
      }
      const out: Record<string, TaskThreadSummary> = {};
      for (const [threadId, raw] of Object.entries(value)) {
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
          return { issues: [{ message: `Invalid task summary for ${threadId}` }] };
        }
        const entry = raw as Record<string, unknown>;
        if (
          typeof entry.taskId !== "string" ||
          (entry.key !== null && typeof entry.key !== "string") ||
          typeof entry.title !== "string" ||
          typeof entry.status !== "string" ||
          !VALID_STATUSES.has(entry.status)
        ) {
          return { issues: [{ message: `Invalid summary fields for ${threadId}` }] };
        }
        out[threadId] = {
          taskId: entry.taskId,
          key: entry.key,
          title: entry.title,
          status: entry.status as TaskSummaryStatus,
          priority:
            entry.priority === "urgent" ||
            entry.priority === "high" ||
            entry.priority === "medium" ||
            entry.priority === "low" ||
            entry.priority === null
              ? entry.priority
              : null,
        };
      }
      return { value: out };
    }),
  },
};
