import "./components/browser-handoff.css";
import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";
import { BROWSER_HANDOFF_RENDERER } from "./src/browser-handoff-renderer";

const LazyBrowserLive = experimental_lazy(() =>
  import("./components/browser-live").then((module) => ({ default: module.BrowserLive })),
);
const LazyBrowserLiveTab = experimental_lazy(() =>
  import("./components/browser-live-tab").then((module) => ({ default: module.BrowserLiveTab })),
);
const LazyBrowserHandoff = experimental_lazy(() =>
  import("./components/browser-handoff").then((module) => ({ default: module.BrowserHandoff })),
);
const LazyBrowserPreferencesSettings = experimental_lazy(() =>
  import("./components/browser-settings").then((module) => ({
    default: module.BrowserPreferencesSettings,
  })),
);
const LazyBrowserIntegrationSettings = experimental_lazy(() =>
  import("./components/browser-settings").then((module) => ({
    default: module.BrowserIntegrationSettings,
  })),
);
const LazyBrowserMoreSettings = experimental_lazy(() =>
  import("./components/browser-settings").then((module) => ({
    default: module.BrowserMoreSettings,
  })),
);

export default definePluginApp((app) => {
  app.slots.messageDirective({ id: "browser-live", component: LazyBrowserLive });
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "action",
    id: "live-browser",
    title: "Live browser",
    icon: "Globe",
    layout: "flush",
    component: LazyBrowserLiveTab,
    run({ panel }) {
      panel.openTab({
        tab: { id: "live-browser", context: { kind: "thread" }, availability: "action" },
        title: "Live browser",
      });
    },
  });
  app.slots.pendingInteraction({ id: BROWSER_HANDOFF_RENDERER, component: LazyBrowserHandoff });
  app.slots.settingsSection({ id: "preferences", component: LazyBrowserPreferencesSettings });
  app.slots.settingsSection({ id: "more", component: LazyBrowserMoreSettings });
  app.slots.settingsSection({ id: "integrations", component: LazyBrowserIntegrationSettings });
});
