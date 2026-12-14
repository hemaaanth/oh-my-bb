import type { Platform } from "./contract.js";

export type Embeds = Record<Platform, string | null>;

export const DEVICE_POLL_INTERVAL_MS = 8000;

export interface DevicePollingOptions<Timer = ReturnType<typeof globalThis.setInterval>> {
  visible: boolean;
  intervalMs?: number;
  fetchEmbed: (platform: Platform) => Promise<string | null>;
  onResult: (embeds: Embeds, error: boolean) => void;
  setIntervalFn?: (fn: () => void, ms: number) => Timer;
  clearIntervalFn?: (id: Timer) => void;
}

export function startDevicePolling<Timer = ReturnType<typeof globalThis.setInterval>>({
  visible,
  intervalMs = DEVICE_POLL_INTERVAL_MS,
  fetchEmbed,
  onResult,
  setIntervalFn = ((fn, ms) => globalThis.setInterval(fn, ms)) as (fn: () => void, ms: number) => Timer,
  clearIntervalFn = ((id) => globalThis.clearInterval(id as ReturnType<typeof globalThis.setInterval>)) as (id: Timer) => void,
}: DevicePollingOptions<Timer>): () => void {
  if (!visible) return () => {};
  let active = true;
  const refresh = async () => {
    const results = await Promise.allSettled([fetchEmbed("android"), fetchEmbed("ios")]);
    if (!active) return;
    onResult(
      {
        android: results[0].status === "fulfilled" ? results[0].value : null,
        ios: results[1].status === "fulfilled" ? results[1].value : null,
      },
      results.every(result => result.status === "rejected"),
    );
  };
  void refresh();
  const timer = setIntervalFn(() => {
    void refresh();
  }, intervalMs);
  return () => {
    active = false;
    clearIntervalFn(timer);
  };
}
