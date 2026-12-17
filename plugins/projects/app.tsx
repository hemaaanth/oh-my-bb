import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";
import { ProjectRouterBanner } from "./project-router-ui";
import { registerScriptsApp } from "./scripts-runtime/app";

const LazyPreferencesSettings = experimental_lazy(() =>
  import("./settings").then((mod) => ({ default: mod.PreferencesSettings })),
);
const LazyGroupsSettings = experimental_lazy(() =>
  import("./project-settings").then((mod) => ({ default: mod.GroupsSettings })),
);
const LazyProjectsSettings = experimental_lazy(() =>
  import("./project-settings").then((mod) => ({ default: mod.ProjectsSettings })),
);
const LazyMoreSettings = experimental_lazy(() =>
  import("./project-settings").then((mod) => ({ default: mod.MoreSettings })),
);

export default definePluginApp((app) => {
  app.composer.customize({
    id: "jev-project-router",
    scopes: ["new-thread"],
    banners: [
      {
        id: "project-suggestion",
        chrome: "bare",
        component: ProjectRouterBanner,
      },
    ],
  });
  app.slots.settingsSection({
    id: "preferences",
    component: LazyPreferencesSettings,
  });
  app.slots.settingsSection({ id: "groups", component: LazyGroupsSettings });
  app.slots.settingsSection({ id: "projects", component: LazyProjectsSettings });
  app.slots.settingsSection({ id: "more", component: LazyMoreSettings });
  registerScriptsApp(app);
});
