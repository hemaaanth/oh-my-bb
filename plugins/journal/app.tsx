import {
  definePluginApp,
  experimental_THREAD_INFO_SECTION_GROUPS,
  experimental_lazy,
} from "@get-bb/plugin-sdk/app";
import "./app.css";

const LazyPreferencesSettings = experimental_lazy(() =>
  import("./settings").then((module) => ({ default: module.PreferencesSettings })),
);
const LazyMoreSettings = experimental_lazy(() =>
  import("./settings").then((module) => ({ default: module.MoreSettings })),
);
const LazyIntegrationSettings = experimental_lazy(() =>
  import("./settings").then((module) => ({ default: module.IntegrationSettings })),
);
const LazyCatchUpOverlay = experimental_lazy(() =>
  import("./catch-up").then((module) => ({ default: module.CatchUpOverlay })),
);
const LazyThreadBriefSection = experimental_lazy(() =>
  import("./thread-brief").then((module) => ({ default: module.ThreadBriefSection })),
);
const LazyThreadBriefContextCardSection = experimental_lazy(() =>
  import("./thread-brief").then((module) => ({ default: module.ThreadBriefContextCardSection })),
);
const LazyJournalPanelEntry = experimental_lazy(() =>
  import("./journal-views").then((module) => ({ default: module.JournalPanelEntry })),
);
const LazyPanelHeader = experimental_lazy(() =>
  import("./journal-views").then((module) => ({ default: module.PanelHeader })),
);

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "preferences", component: LazyPreferencesSettings });
  app.slots.settingsSection({ id: "more", component: LazyMoreSettings });
  app.slots.settingsSection({ id: "oh-my-bb", component: LazyIntegrationSettings });
  app.experimental_sidebarFooter.register({
    kind: "action",
    id: "catch-up",
    label: "Catch me up",
    icon: "journal/journal",
    onActivate: () => {
      window.dispatchEvent(new Event("journal:open-catch-up"));
    },
  });
  app.slots.experimental_appOverlay({ id: "catch-up", component: LazyCatchUpOverlay });
  app.slots.experimental_threadInfoSection({
    id: "summary",
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    order: 0,
    component: LazyThreadBriefSection,
  });
  app.slots.experimental_threadContextCardSection({
    id: "summary",
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    order: 0,
    component: LazyThreadBriefContextCardSection,
  });
  app.slots.navPanel({
    id: "journal",
    title: "Journal",
    icon: "journal/journal",
    path: "journal",
    component: LazyJournalPanelEntry,
    headerContent: LazyPanelHeader,
  });
});
