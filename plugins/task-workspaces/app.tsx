import {
  definePluginApp,
  experimental_THREAD_INFO_ROW_GROUPS,
  experimental_lazy,
} from "@get-bb/plugin-sdk/app";
import { useTasks, isDraft } from "./board-store.js";
import { taskCommandPaletteActions } from "./command-palette.js";
import { isOpenPersonalTask, needsAttention } from "./task-layout.js";
import { TaskRowMetadataBadge, useTaskRowMetadata } from "./thread-context.js";
import { threadTaskHeaderActions } from "./thread-task";

const tasksIcon = "task-workspaces/tasks";

const LazyNowHomeCard = experimental_lazy(() =>
  import("./app-views.js").then((module) => ({ default: module.NowHomeCard })),
);
const LazyTasksTab = experimental_lazy(() =>
  import("./app-views.js").then((module) => ({ default: module.TasksTab })),
);
const LazySettingsPanel = experimental_lazy(() =>
  import("./app-views.js").then((module) => ({ default: module.SettingsPanel })),
);
const LazyMoreSettings = experimental_lazy(() =>
  import("./settings").then((module) => ({ default: module.MoreSettings })),
);
const LazyFinishTaskInteraction = experimental_lazy(() =>
  import("./app-views.js").then((module) => ({
    default: module.FinishTaskInteraction,
  })),
);
const LazyArchivedTaskPrompt = experimental_lazy(() =>
  import("./app-views.js").then((module) => ({
    default: module.ArchivedTaskPrompt,
  })),
);
const LazyTaskContextCardRow = experimental_lazy(
  () => import("./thread-context-row.js"),
);

function useNeedsAttentionBadge() {
  const { tasks } = useTasks();
  const attention = tasks.filter(
    (task) => !isDraft(task) && isOpenPersonalTask(task) && needsAttention(task),
  );
  if (!attention.length) return null;
  const hasBlocked = attention.some((task) => task.run?.phase === "blocked");
  return {
    count: attention.length,
    tone: hasBlocked ? ("critical" as const) : ("warning" as const),
    label:
      attention.length === 1
        ? "1 task needs you"
        : `${attention.length} tasks need you`,
  };
}

export default definePluginApp((app) => {
  for (const action of taskCommandPaletteActions()) app.commands.register(action);
  app.slots.homepageSection({ id: "now", title: "Now", component: LazyNowHomeCard });
  app.slots.navPanel({
    id: "tasks",
    title: "Tasks",
    icon: tasksIcon,
    path: "tasks",
    component: LazyTasksTab,
    experimental_useBadge: useNeedsAttentionBadge,
  });
  app.slots.settingsSection({ id: "preferences", component: LazySettingsPanel });
  app.slots.settingsSection({ id: "more", component: LazyMoreSettings });
  for (const action of threadTaskHeaderActions()) app.slots.experimental_threadAction(action);
  app.slots.experimental_threadContextCardRow({
    id: "task",
    group: experimental_THREAD_INFO_ROW_GROUPS.thread,
    order: 10,
    component: LazyTaskContextCardRow,
  });
  app.slots.experimental_threadRowMetadata({
    id: "task",
    order: 10,
    useData: useTaskRowMetadata,
    component: TaskRowMetadataBadge,
  });
  app.slots.pendingInteraction({ id: "finish-task", component: LazyFinishTaskInteraction });
  app.slots.experimental_appOverlay({ id: "archived-task", component: LazyArchivedTaskPrompt });
});
