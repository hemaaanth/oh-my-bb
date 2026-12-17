// Dispatch app registrations. P2 owns the call surfaces here; the settings
// sections and the console body belong to P4, and this file only calls into
// them.
import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";
import { isCallActive, callStore } from "@/voice/call-store.js";
import { deviceProfile } from "@/voice/device-profile.js";
import { matchesKeydown } from "@/voice/hotkeys.js";
import { prefsStore } from "@/voice/preferences.js";
import "./app.css";
import { ComposerHook } from "./composer-hook.js";
import { ConsoleStatusOverlay, useConsoleNavBadge } from "./console/presence.js";
import { COMMANDS, COMPOSER, CONTENT_SCRIPTS, ICON, NAV_PANEL, OVERLAYS, SIDEBAR_FOOTER_PET, VIEWS_PANEL_ACTION, VIEWS_TAB } from "./ids.js";
import { PET_ICON, PetIcon } from "./pet/pet.js";
import { registerSettingsSections } from "./settings/index.js";

const loadEngine = () => import("@/voice/engine.js");

const LazyFooterControls = experimental_lazy(() =>
  import("./pet/footer-controls.js").then((module) => ({ default: module.FooterControls })),
);
const LazyPointerGhostOverlay = experimental_lazy(() =>
  import("./pointer-ghost/overlay.js").then((module) => ({ default: module.PointerGhostOverlay })),
);
const LazyBindingsOverlay = experimental_lazy(() =>
  import("@/voice/bindings-overlay.js").then((module) => ({ default: module.BindingsOverlay })),
);
const LazyConsolePanel = experimental_lazy(() =>
  import("./console/index.js").then((module) => ({ default: module.ConsolePanel })),
);
const LazyViewsDrawer = experimental_lazy(() =>
  import("./drawer/views-drawer.js").then((module) => ({ default: module.ViewsDrawer })),
);

/** Run the saved shortcuts (SPEC §6.6). A recorder or another handler that took the key wins. */
function onHotkey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.repeat) return;
  const { hotkeys } = prefsStore.get();
  const { platform } = deviceProfile();
  if (matchesKeydown(hotkeys.toggle, event, platform)) {
    event.preventDefault();
    void loadEngine().then((engine) => engine.toggleCall());
  } else if (matchesKeydown(hotkeys.mute, event, platform) && isCallActive(callStore.get())) {
    event.preventDefault();
    void loadEngine().then((engine) => engine.toggleMute());
  }
}

export default definePluginApp((app) => {
  // BB owns click disclosure and the native footer context menu.
  app.experimental_icons.register({ name: PET_ICON, component: PetIcon });
  app.experimental_sidebarFooter.register({
    id: SIDEBAR_FOOTER_PET,
    kind: "disclosure",
    label: "Dispatch",
    icon: PET_ICON,
    component: LazyFooterControls,
  });

  // Pointer ghost (SPEC §8) and the invisible fallback bindings (SPEC §6.3).
  app.slots.experimental_appOverlay({ id: OVERLAYS.pointerGhost, component: LazyPointerGhostOverlay });
  app.slots.experimental_appOverlay({ id: OVERLAYS.bindings, component: LazyBindingsOverlay });
  app.slots.experimental_appOverlay({ id: OVERLAYS.callStatus, component: ConsoleStatusOverlay });

  // The composer hook: bindings for the call, no visible controls (SPEC §6.1).
  app.composer.customize({ id: COMPOSER.customization, actions: [{ id: COMPOSER.hook, component: ComposerHook }] });

  // Console (SPEC §13) and, on phones, the drawer views (SPEC §9.1).
  const mobile = deviceProfile().mobile;
  app.slots.navPanel({
    ...NAV_PANEL,
    icon: ICON,
    component: LazyConsolePanel,
    experimental_useBadge: useConsoleNavBadge,
  });
  if (mobile) {
    app.slots.experimental_tab({
      context: { kind: "nav-panel", panelId: VIEWS_TAB.panelId },
      availability: "fixed",
      id: VIEWS_TAB.id,
      title: VIEWS_TAB.title,
      icon: ICON,
      layout: "flush",
      component: LazyViewsDrawer,
    });
    app.slots.experimental_tab({
      context: { kind: "thread" },
      availability: "action",
      id: VIEWS_PANEL_ACTION.id,
      title: VIEWS_PANEL_ACTION.title,
      icon: ICON,
      layout: "flush",
      component: LazyViewsDrawer,
    });
  }

  // Palette commands (SPEC §6.5).
  app.commands.register({ id: COMMANDS.toggleCall, title: "Dispatch: start or stop voice", run: async () => (await loadEngine()).toggleCall() });
  app.commands.register({
    id: COMMANDS.toggleMute,
    title: "Dispatch: mute or unmute",
    isAvailable: () => isCallActive(callStore.get()),
    run: async () => (await loadEngine()).toggleMute(),
  });
  app.commands.register({ id: COMMANDS.callPhone, title: "Dispatch: call my phone", run: async () => void (await (await loadEngine()).callMyPhone()) });

  // Keyboard shortcuts (SPEC §6.6).
  app.contentScripts.register({
    id: CONTENT_SCRIPTS.hotkeys,
    mount({ signal }) {
      window.addEventListener("keydown", onHotkey, { signal });
    },
  });

  registerSettingsSections(app);
});
