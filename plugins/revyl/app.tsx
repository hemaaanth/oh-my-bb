import { useCallback } from "react";
import { definePluginApp, experimental_lazy, experimental_useAppPanel, useBbContext, useRealtime } from "@get-bb/plugin-sdk/app";
import { THREAD_CHANGED } from "./contract.js";

const DEVICE_TAB = {
  context: { kind: "thread" },
  availability: "action",
  id: "device",
} as const;

const DevicePanel = experimental_lazy(() => import("./device-panel.js"));

function DeviceReveal() {
  const { threadId } = useBbContext();
  const panel = experimental_useAppPanel();
  useRealtime(THREAD_CHANGED, useCallback((payload: unknown) => {
    if (!payload || typeof payload !== "object") return;
    const request = payload as { threadId?: unknown; platform?: unknown; issuedAt?: unknown };
    if (request.threadId === threadId && (request.platform === "ios" || request.platform === "android") && typeof request.issuedAt === "number" && Date.now() - request.issuedAt < 10_000) {
      panel.openTab({ tab: DEVICE_TAB, params: { platform: request.platform } });
    }
  }, [panel, threadId]));
  return null;
}

export default definePluginApp(app => {
  app.slots.experimental_tab({ ...DEVICE_TAB, title: "Device", icon: "Smartphone", layout: "flush", component: DevicePanel });
  app.slots.experimental_appOverlay({ id: "device-reveal", component: DeviceReveal });
});
