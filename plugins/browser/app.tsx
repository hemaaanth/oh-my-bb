import { useCallback } from "react";
import { definePluginApp, experimental_lazy, experimental_useAppPanel, useBbContext, useRealtime } from "@get-bb/plugin-sdk/app";
import { browserTab } from "./components/browser-tab";
import { BROWSER_HANDOFF_RENDERER } from "./src/browser-handoff-renderer";

function BrowserReveal({ threadId }: { threadId: string }) {
  const { threadId: focused } = useBbContext(), panel = experimental_useAppPanel();
  useRealtime("browser-reveal", useCallback((event: unknown) => {
    const message = event as { threadId?: unknown; issuedAt?: number; } | null;
    if (focused === threadId && message?.threadId === threadId && typeof message.issuedAt === "number" && Math.abs(Date.now() - message.issuedAt) < 10000)
      panel.openTab({ tab: browserTab });
  }, [panel, threadId, focused]));
  return null;
}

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
  // Only the thread pane supplies its panel controller. This row renders no UI.
  app.slots.experimental_threadHeaderRow({ id: "browser-reveal", component: BrowserReveal });
  // Existing transcripts keep a launcher. They never mount or start a stream.
  app.slots.messageDirective({ id: "browser-live", component: experimental_lazy(() => import("./components/browser-tab").then(m => ({ default: m.BrowserLink }))) });
  app.slots.experimental_tab({
    ...browserTab, title: "Browser", icon: "Globe", layout: "flush", component: LazyBrowserLiveTab,
    run({ panel }) { panel.openTab({ tab: browserTab }); },
  });
  app.slots.pendingInteraction({ id: BROWSER_HANDOFF_RENDERER, component: LazyBrowserHandoff });
  app.slots.settingsSection({ id: "preferences", component: LazyBrowserPreferencesSettings });
  app.slots.settingsSection({ id: "more", component: LazyBrowserMoreSettings });
  app.slots.settingsSection({ id: "integrations", component: LazyBrowserIntegrationSettings });
});
