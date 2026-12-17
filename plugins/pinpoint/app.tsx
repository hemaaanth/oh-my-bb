// bb-plugin-pinpoint — frontend entry.
import {
  definePluginApp,
  experimental_THREAD_INFO_ROW_GROUPS,
  experimental_lazy,
} from "@get-bb/plugin-sdk/app";
import * as sessions from "./lib/session-registry";
import {
  PinpointRowMetadataBadge,
  usePinpointRowMetadata,
} from "./thread-context";

const PinpointPanelEntry = experimental_lazy(() => import("./panel-entry"));
const MoreSettings = experimental_lazy(() =>
  import("./settings").then((module) => ({ default: module.MoreSettings })),
);
const IntegrationSettings = experimental_lazy(() =>
  import("./settings").then((module) => ({ default: module.IntegrationSettings })),
);
const PinpointBrowserToolbarAction = experimental_lazy(
  () => import("./browser-toolbar-action"),
);
const PinpointThreadContextCardRow = experimental_lazy(
  () => import("./thread-context-row"),
);

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "more", component: MoreSettings });
  app.slots.settingsSection({ id: "oh-my-bb", component: IntegrationSettings });
  app.contentScripts.register({
    id: "browser-session-lifecycle",
    mount() {
      return () => sessions.disposeAll();
    },
  });
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "action",
    id: "browser",
    title: "Open Pinpoint",
    icon: "pinpoint/target",
    layout: "flush",
    component: PinpointPanelEntry,
    run({ panel }) {
      panel.openTab({
        tab: { id: "browser", context: { kind: "thread" }, availability: "action" },
        title: "Pinpoint",
      });
    },
  });
  app.slots.experimental_browserToolbarAction({
    id: "picker",
    title: "Pinpoint element picker",
    component: PinpointBrowserToolbarAction,
  });
  app.slots.experimental_threadContextCardRow({
    id: "feedback",
    group: experimental_THREAD_INFO_ROW_GROUPS.thread,
    order: 20,
    component: PinpointThreadContextCardRow,
  });
  app.slots.experimental_threadRowMetadata({
    id: "feedback",
    order: 20,
    useData: usePinpointRowMetadata,
    component: PinpointRowMetadataBadge,
  });
});
