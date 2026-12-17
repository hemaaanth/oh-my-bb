// Webhooks plugin frontend: one nav panel for managing endpoints.
// Compiled by `bb plugin build`; React and @get-bb/plugin-sdk/app come from the host.
import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";

const PANEL_PATH = "webhooks";
const WEBHOOK_ICON = "webhooks/webhook";

const LazyWebhooksPage = experimental_lazy(() =>
  import("./app/WebhooksPage.js").then((module) => ({ default: module.WebhooksPage })),
);
const LazyWebhooksSidebar = experimental_lazy(() =>
  import("./app/WebhooksSidebar.js").then((module) => ({ default: module.WebhooksSidebar })),
);
const LazyEndpointCredentials = experimental_lazy(() =>
  import("./app/SettingsSections.js").then((module) => ({ default: module.EndpointCredentials })),
);
const LazySetupSettings = experimental_lazy(() =>
  import("./app/SettingsSections.js").then((module) => ({ default: module.SetupSettings })),
);
const LazyIntegrationSettings = experimental_lazy(() =>
  import("./app/IntegrationSettings.js").then((module) => ({ default: module.IntegrationSettings })),
);

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "webhooks",
    title: "Webhooks",
    icon: WEBHOOK_ICON,
    path: PANEL_PATH,
    component: LazyWebhooksPage,
    experimental_sidebar: LazyWebhooksSidebar,
  });
  app.slots.settingsSection({ id: "credentials", component: LazyEndpointCredentials });
  app.slots.settingsSection({ id: "more", component: LazySetupSettings });
  app.slots.settingsSection({ id: "oh-my-bb", component: LazyIntegrationSettings });
});
