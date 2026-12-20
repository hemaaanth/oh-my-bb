import { useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_THREAD_INFO_ROW_GROUPS,
  experimental_lazy,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { useTasks, isDraft } from "./board-store.js";
import { taskCommandPaletteActions } from "./command-palette.js";
import { isOpenPersonalTask, needsAttention } from "./task-layout.js";
import { TaskRowMetadataBadge, useTaskRowMetadata } from "./thread-context.js";
import { threadTaskHeaderActions } from "./thread-task";

const tasksIcon = "task-workspaces/tasks";

const LazyComposerTaskDialog = experimental_lazy(() =>
  import("./new-task").then((module) => ({ default: module.ComposerTaskDialog })),
);

const composerTasks = new EventTarget();
type ComposerTask = { composer: PluginComposerApi; draft: PluginComposerApi["draft"]; projectId: string | null };

function ComposerTaskOverlay() {
  const [request, setRequest] = useState<ComposerTask | null>(null);
  useEffect(() => {
    const open = (event: Event) => setRequest((event as CustomEvent<ComposerTask>).detail);
    composerTasks.addEventListener("open", open);
    return () => composerTasks.removeEventListener("open", open);
  }, []);
  return request ? <LazyComposerTaskDialog {...request} onClose={() => setRequest(null)} /> : null;
}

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
  app.composer.customize({
    id: "make-task",
    scopes: ["new-thread"],
    sendMenu: [{
      id: "make-task",
      label: "Make a task…",
      icon: "task-workspaces/task-add",
      description: "Create a task from this draft without starting a thread",
      run({ composer }) {
        const detail = { composer, draft: composer.draft, projectId: composer.scope.projectId };
        // Let the send menu restore focus before the task dialog takes it.
        setTimeout(() => composerTasks.dispatchEvent(new CustomEvent("open", { detail })), 0);
      },
    }],
  });
  app.slots.experimental_appOverlay({ id: "make-task", component: ComposerTaskOverlay });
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
