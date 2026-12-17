import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";
import "./app.css";

const LazyClasiPanelEntry = experimental_lazy(() =>
  import("./clasi-views").then((module) => ({ default: module.ClasiPanelEntry })),
);
const LazyMoreSettings = experimental_lazy(() =>
  import("./clasi-views").then((module) => ({ default: module.MoreSettings })),
);

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "clasi",
    title: "Clasi",
    icon: "clasi/brain",
    path: "clasi",
    component: LazyClasiPanelEntry,
  });
  app.slots.settingsSection({ id: "more", component: LazyMoreSettings });
});
