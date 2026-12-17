import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";

const LazyStatusSidebar = experimental_lazy(() =>
  import("./components/StatusSidebar").then((mod) => ({ default: mod.StatusSidebar })),
);
const LazyMoreSettings = experimental_lazy(() =>
  import("./components/Setup").then((mod) => ({ default: mod.MoreSettings })),
);
const LazyIntegrationSettings = experimental_lazy(() =>
  import("./components/IntegrationSettings").then((mod) => ({ default: mod.IntegrationSettings })),
);

export default definePluginApp((app) => {
  app.slots.experimental_threadList({
    id: "status-sidebar",
    title: "Status Sidebar",
    description:
      "Groups threads by status, with timed snoozing and a recent archive.",
    component: LazyStatusSidebar,
  });
  app.slots.settingsSection({ id: "more", component: LazyMoreSettings });
  app.slots.settingsSection({ id: "oh-my-bb", component: LazyIntegrationSettings });
});
