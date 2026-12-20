import {
  definePluginApp,
  experimental_lazy,
  experimental_THREAD_ACTION_GROUPS,
  experimental_THREAD_INFO_ROW_GROUPS,
} from "@get-bb/plugin-sdk/app";
import { ANDO_PANEL_PATH } from "./contract.js";
import { AndoRowMetadataBadge, ANDO_THREAD_TAB } from "./app/AndoThreadSurface.js";
import {
  formatConversationLabel,
  useAndoNavBadge,
  useAndoThreadMetadataMap,
} from "./app/useAndoData.js";

const ANDO_ICON = "ando/ando";

const LazyAndoWorkspacePage = experimental_lazy(() =>
  import("./app/AndoWorkspace.js").then((m) => ({ default: m.AndoWorkspacePage })),
);
const LazyAndoSidebar = experimental_lazy(() =>
  import("./app/AndoWorkspace.js").then((m) => ({ default: m.AndoSidebar })),
);
const LazyAndoHeaderTitle = experimental_lazy(() =>
  import("./app/AndoWorkspace.js").then((m) => ({ default: m.AndoHeaderTitle })),
);
const LazyAndoHeaderActions = experimental_lazy(() =>
  import("./app/AndoWorkspace.js").then((m) => ({ default: m.AndoHeaderActions })),
);
const LazyPreferencesSettings = experimental_lazy(() =>
  import("./app/AndoSettings.js").then((m) => ({ default: m.AndoPreferencesSettings })),
);
const LazyCredentialsSettings = experimental_lazy(() =>
  import("./app/AndoSettings.js").then((m) => ({ default: m.AndoCredentialsSettings })),
);
const LazyMoreSettings = experimental_lazy(() =>
  import("./app/AndoSettings.js").then((m) => ({ default: m.AndoMoreSettings })),
);
const LazyOhMyBbSettings = experimental_lazy(() =>
  import("./app/AndoSettings.js").then((m) => ({ default: m.AndoOhMyBbSettings })),
);
const LazyThreadPanelTab = experimental_lazy(() =>
  import("./app/AndoThreadSurface.js").then((m) => ({ default: m.AndoThreadPanelTab })),
);
const LazyContextCardRow = experimental_lazy(() =>
  import("./app/AndoThreadSurface.js").then((m) => ({ default: m.AndoContextCardRow })),
);

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "ando",
    title: "Ando",
    icon: ANDO_ICON,
    path: ANDO_PANEL_PATH,
    component: LazyAndoWorkspacePage,
    experimental_sidebar: LazyAndoSidebar,
    experimental_headerTitle: LazyAndoHeaderTitle,
    headerContent: LazyAndoHeaderActions,
    experimental_useBadge: useAndoNavBadge,
  });

  app.slots.settingsSection({ id: "preferences", component: LazyPreferencesSettings });
  app.slots.settingsSection({ id: "credentials", component: LazyCredentialsSettings });
  app.slots.settingsSection({ id: "more", component: LazyMoreSettings });
  app.slots.settingsSection({ id: "oh-my-bb", component: LazyOhMyBbSettings });

  app.slots.experimental_tab({
    ...ANDO_THREAD_TAB,
    title: "Ando",
    icon: ANDO_ICON,
    layout: "flush",
    component: LazyThreadPanelTab,
    run: ({ panel }) => {
      panel.openTab({ tab: ANDO_THREAD_TAB, title: "Ando" });
    },
  });

  app.slots.experimental_threadContextCardRow({
    id: "ando-link",
    group: experimental_THREAD_INFO_ROW_GROUPS.thread,
    order: 30,
    component: LazyContextCardRow,
  });

  app.slots.experimental_threadRowMetadata({
    id: "ando-link",
    order: 20,
    useData: ({ threads }) => useAndoThreadMetadataMap(threads.map((t) => t.id)),
    component: AndoRowMetadataBadge,
  });

  app.slots.experimental_threadAction({
    id: "ando-attach",
    title: "Ando",
    icon: ANDO_ICON,
    group: experimental_THREAD_ACTION_GROUPS.organize,
    order: 40,
    useData: ({ threadIds }) => useAndoThreadMetadataMap(threadIds),
    item: ({ thread, data, panel }) => {
      const linked = data.get(thread.id);
      return {
        label: linked ? "Open Ando link" : "Attach to Ando chat",
        detail: linked ? formatConversationLabel(linked.conversationName) : undefined,
        icon: ANDO_ICON,
        run: () => {
          panel.openTab({ tab: ANDO_THREAD_TAB, title: "Ando" });
        },
      };
    },
  });
});
