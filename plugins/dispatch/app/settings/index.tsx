// BB owns Configuration and secret storage. Preferences starts the ordinary
// controls below that native form without duplicating or moving credentials.
import { experimental_lazy, type PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import type { ComponentType } from "react";
import { MOBILE_SETTINGS_SECTION, SETTINGS_SECTIONS } from "../ids.js";

const LazyReadinessSection = experimental_lazy(() =>
  import("./sections.js").then((module) => ({ default: module.ReadinessSettingsSection })),
);
const LazyAgentSection = experimental_lazy(() =>
  import("./sections.js").then((module) => ({ default: module.AgentSection })),
);
const LazyToolsSection = experimental_lazy(() =>
  import("./sections.js").then((module) => ({ default: module.ToolsSection })),
);
const LazyAppearanceSection = experimental_lazy(() =>
  import("./sections.js").then((module) => ({ default: module.AppearanceSection })),
);
const LazyCallsSection = experimental_lazy(() =>
  import("./sections.js").then((module) => ({ default: module.CallsSection })),
);
const LazyIntegrationsSection = experimental_lazy(() =>
  import("./sections.js").then((module) => ({ default: module.IntegrationsSection })),
);
const LazyAdvancedSection = experimental_lazy(() =>
  import("./sections.js").then((module) => ({ default: module.AdvancedSettingsSection })),
);
const LazyMoreSection = experimental_lazy(() =>
  import("./sections.js").then((module) => ({ default: module.MoreSection })),
);
const LazyMobileSection = experimental_lazy(() =>
  import("./sections.js").then((module) => ({ default: module.MobileSection })),
);

const COMPONENTS: Record<(typeof SETTINGS_SECTIONS)[number]["id"], ComponentType> = {
  readiness: LazyReadinessSection,
  agent: LazyAgentSection,
  tools: LazyToolsSection,
  appearance: LazyAppearanceSection,
  calls: LazyCallsSection,
  integrations: LazyIntegrationsSection,
  advanced: LazyAdvancedSection,
  more: LazyMoreSection,
};

export function registerSettingsSections(app: PluginAppBuilder): void {
  for (const section of SETTINGS_SECTIONS) {
    app.slots.settingsSection({ ...section, component: COMPONENTS[section.id] });
  }
  app.slots.settingsSection({ ...MOBILE_SETTINGS_SECTION, experimental_page: "mobile", component: LazyMobileSection });
}
