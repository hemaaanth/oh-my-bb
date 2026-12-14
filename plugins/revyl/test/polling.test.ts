import assert from "node:assert/strict";
import { test } from "node:test";
import type { Platform } from "../contract.js";
import { DEVICE_POLL_INTERVAL_MS, startDevicePolling, type Embeds } from "../polling.js";

test("polling stays paused while the Device tab is hidden", async () => {
  const calls: Platform[] = [];
  let scheduled = 0;

  const stop = startDevicePolling({
    visible: false,
    fetchEmbed: async (platform) => {
      calls.push(platform);
      return null;
    },
    onResult: () => {
      assert.fail("onResult should not run while hidden");
    },
    setIntervalFn: () => {
      scheduled += 1;
      return 1;
    },
    clearIntervalFn: () => {
      assert.fail("clearInterval should not run when no timer was scheduled");
    },
  });

  await Promise.resolve();
  assert.deepEqual(calls, []);
  assert.equal(scheduled, 0);
  stop();
});

test("polling runs while visible, pauses on hide, and refreshes on return to visible", async () => {
  const calls: Platform[] = [];
  const results: Array<{ embeds: Embeds; error: boolean }> = [];
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  const cleared: number[] = [];
  let nextTimerId = 1;
  let androidUrl: string | null = "https://app.revyl.ai/embed/initial";

  const setIntervalFn = (fn: () => void, ms: number) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  const clearIntervalFn = (id: number) => {
    cleared.push(id);
    intervals.delete(id);
  };

  const stopVisible = startDevicePolling({
    visible: true,
    fetchEmbed: async (platform) => {
      calls.push(platform);
      return platform === "android" ? androidUrl : null;
    },
    onResult: (embeds, error) => {
      results.push({ embeds, error });
    },
    setIntervalFn,
    clearIntervalFn,
  });

  // Initial immediate fetch + 8s interval
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["android", "ios"]);
  assert.equal(intervals.size, 1);
  assert.equal(intervals.get(1)?.ms, DEVICE_POLL_INTERVAL_MS);
  assert.equal(results.length, 1);
  assert.deepEqual(results[0], { embeds: { android: "https://app.revyl.ai/embed/initial", ios: null }, error: false });

  // Tick while visible
  androidUrl = "https://app.revyl.ai/embed/tick";
  intervals.get(1)?.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 4);
  assert.equal(results.at(-1)?.embeds.android, "https://app.revyl.ai/embed/tick");

  // Tab hidden: effect cleanup stops interval
  stopVisible();
  assert.deepEqual(cleared, [1]);
  assert.equal(intervals.size, 0);

  // Hidden effect does not poll
  const stopHidden = startDevicePolling({
    visible: false,
    fetchEmbed: async (platform) => {
      calls.push(platform);
      return null;
    },
    onResult: () => {
      assert.fail("onResult should not run while hidden");
    },
    setIntervalFn,
    clearIntervalFn,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 4);
  assert.equal(intervals.size, 0);
  stopHidden();

  // Tab returns to visible: immediate refresh + new interval
  androidUrl = "https://app.revyl.ai/embed/resumed";
  const stopResumed = startDevicePolling({
    visible: true,
    fetchEmbed: async (platform) => {
      calls.push(platform);
      return platform === "android" ? androidUrl : null;
    },
    onResult: (embeds, error) => {
      results.push({ embeds, error });
    },
    setIntervalFn,
    clearIntervalFn,
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 6);
  assert.equal(intervals.size, 1);
  assert.equal(results.at(-1)?.embeds.android, "https://app.revyl.ai/embed/resumed");
  stopResumed();
  assert.deepEqual(cleared, [1, 2]);
});

test("in-flight refresh results are ignored after hiding", async () => {
  let resolveFetch: ((value: string | null) => void) | undefined;
  let calledResult = false;

  const stop = startDevicePolling({
    visible: true,
    fetchEmbed: () => new Promise<string | null>((resolve) => {
      resolveFetch = resolve;
    }),
    onResult: () => {
      calledResult = true;
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  stop();
  resolveFetch?.("https://app.revyl.ai/embed/stale");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calledResult, false);
});
