import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LIVE_TARGET_HEARTBEAT_MS,
  LIVE_TARGET_TTL_MS,
} from "./lib/live-target";
import plugin, { rpcContract } from "./server";

const sessionShare = { experimental_caller: { kind: "plugin", pluginId: "session-share" } } as const;

async function makeHost() {
  const { bb, harness } = createFakePluginHost({ pluginId: "pinpoint" });
  await plugin(bb);
  return harness;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Pinpoint live target lifecycle", () => {
  it("registers readable timeline presentations for every agent tool", async () => {
    const harness = await makeHost();
    expect(
      Object.fromEntries(
        harness.inspection.registrations.agentTools.map(({ name, presentation }) => [
          name,
          presentation,
        ]),
      ),
    ).toEqual({
      pinpoint_list: {
        label: { pending: "Loading Pinpoint feedback", completed: "Loaded Pinpoint feedback" },
        icon: { glyph: "ListView" },
      },
      pinpoint_resolve: {
        label: { pending: "Updating Pinpoint feedback", completed: "Updated Pinpoint feedback" },
        icon: { glyph: "Target" },
      },
      pinpoint_show: {
        label: {
          pending: "Loading Pinpoint feedback details",
          completed: "Loaded Pinpoint feedback details",
        },
        icon: { glyph: "Eye" },
      },
    });
  });

  it("only exposes the currently mounted Pinpoint panel", async () => {
    const harness = await makeHost();
    const threadId = "thread-1";

    await harness.behavior.callRpc("setLiveTarget", {
      threadId,
      url: "https://first.example/",
      registrationId: "registration-1",
    });
    expect(
      await harness.behavior.callRpc("liveTarget", { threadId }),
    ).toEqual({ url: "https://first.example/" });

    await harness.behavior.callRpc("setLiveTarget", {
      threadId,
      url: "https://second.example/",
      registrationId: "registration-2",
    });
    await harness.behavior.callRpc("clearLiveTarget", {
      threadId,
      registrationId: "registration-1",
    });
    expect(
      await harness.behavior.callRpc("liveTarget", { threadId }),
    ).toEqual({ url: "https://second.example/" });

    await harness.behavior.callRpc("clearLiveTarget", {
      threadId,
      registrationId: "registration-2",
    });
    expect(
      await harness.behavior.callRpc("liveTarget", { threadId }),
    ).toEqual({ url: null });
  });

  it("never lets a guest or another plugin move the owner panel", async () => {
    const harness = await makeHost();
    const threadId = "thread-1";
    expect(Object.keys(rpcContract)).not.toContain("navigateLiveTarget");
    await harness.behavior.callRpc("setLiveTarget", { threadId, url: "https://preview.example.test/", registrationId: "registration-1" });
    const move = { threadId, url: "https://preview.example.test/moved", shareId: "share-1", revision: 1 };
    for (const caller of [{ kind: "client" }, { kind: "plugin", pluginId: "other-plugin" }, sessionShare.experimental_caller] as const) {
      await expect(harness.behavior.callRpc("navigateLiveTarget", move, { experimental_caller: caller }), caller.kind).rejects.toThrow();
    }
    // Older panels still send the observed fields. They no longer carry guest state.
    await harness.behavior.callRpc("setLiveTarget", {
      threadId, url: "https://preview.example.test/owner", registrationId: "registration-1", observedShareId: "share-1", observedRevision: 9,
    });
    expect(await harness.behavior.callRpc("liveTarget", { threadId })).toEqual({ url: "https://preview.example.test/owner" });
  });

  it("expires registrations when panel cleanup never runs", async () => {
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    const harness = await makeHost();
    await harness.behavior.callRpc("setLiveTarget", {
      threadId: "thread-1",
      url: "https://stale.example/",
      registrationId: "registration-stale",
    });

    nowSpy.mockReturnValue(now + LIVE_TARGET_TTL_MS - 1);
    expect(
      await harness.behavior.callRpc("liveTarget", { threadId: "thread-1" }),
    ).toEqual({ url: "https://stale.example/" });

    nowSpy.mockReturnValue(now + LIVE_TARGET_TTL_MS + 1);
    expect(
      await harness.behavior.callRpc("liveTarget", { threadId: "thread-1" }),
    ).toEqual({ url: null });
  });

  it("keeps a heartbeating panel live across missed renewals", async () => {
    // The TTL must outlast at least two missed heartbeats so a busy renderer
    // never drops a mounted panel's Review target.
    expect(LIVE_TARGET_TTL_MS).toBeGreaterThanOrEqual(
      LIVE_TARGET_HEARTBEAT_MS * 3,
    );
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    const harness = await makeHost();
    const renew = () =>
      harness.behavior.callRpc("setLiveTarget", {
        threadId: "thread-1",
        url: "https://live.example/",
        registrationId: "registration-live",
      });
    await renew();
    nowSpy.mockReturnValue(now + LIVE_TARGET_HEARTBEAT_MS);
    await renew();
    nowSpy.mockReturnValue(
      now + LIVE_TARGET_HEARTBEAT_MS + LIVE_TARGET_TTL_MS - 1,
    );
    expect(
      await harness.behavior.callRpc("liveTarget", { threadId: "thread-1" }),
    ).toEqual({ url: "https://live.example/" });
  });

  it("serves PICKER_JS via pickerScript and counts non-resolved pins via threadCounts", async () => {
    const harness = await makeHost();
    const scriptRes = await harness.behavior.callRpc("pickerScript", null);
    expect(scriptRes.protocol).toBeGreaterThanOrEqual(1);
    expect(scriptRes.script).toContain("__pinpointDispatch");

    const openCapture = await harness.behavior.callRpc("capture", {
      threadId: "thread-a",
      comment: "Fix button alignment",
      url: "https://example.test/app",
      clientId: "pp_open1",
    });
    const readyCapture = await harness.behavior.callRpc("capture", {
      threadId: "thread-a",
      comment: "Fix header spacing",
      url: "https://example.test/app",
      clientId: "pp_ready1",
    });
    const approvedCapture = await harness.behavior.callRpc("capture", {
      threadId: "thread-b",
      comment: "Already done",
      url: "https://example.test/app",
      clientId: "pp_done1",
    });

    await harness.behavior.callAgentTool("pinpoint_resolve", {
      id: readyCapture.captureId,
      outcome: "ready",
      summary: "Adjusted spacing",
    });
    await harness.behavior.callAgentTool("pinpoint_resolve", {
      id: approvedCapture.captureId,
      outcome: "ready",
      summary: "Done",
    });
    await harness.behavior.callRpc("update", {
      id: approvedCapture.captureId,
      action: "approve",
    });

    const counts = await harness.behavior.callRpc("threadCounts", {
      keys: [openCapture ? "thread-a" : "thread-a", "thread-b", "thread-missing"],
    });
    expect(counts).toEqual({
      "thread-a": { open: 1, ready: 1, waitingInput: 0, total: 2 },
    });
  });
});
