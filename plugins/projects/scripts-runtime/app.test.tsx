// @vitest-environment jsdom
import { act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  PluginThreadActionItemInput,
  PluginThreadActionRegistration,
  PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";
import type { scriptsRpcContract } from "./rpc";
import type { InspectResult } from "./server";

type ScriptsRpc = Pick<typeof scriptsRpcContract, "scripts_inspectMany">;

function makeThread(overrides: Partial<PluginThreadActionTarget> = {}): PluginThreadActionTarget {
  return {
    id: "thr_1",
    projectId: "proj_1",
    parentThreadId: null,
    parentNotifications: "off",
    archivedAt: null,
    pinnedAt: null,
    sectionId: null,
    isUnread: false,
    isHidden: false,
    status: "idle",
    environment: {
      id: "env_1",
      path: "/workspace",
      status: "ready",
      hostLifecycle: "active",
    },
    ...overrides,
  };
}

function setDocumentVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => {
  vi.useRealTimers();
  setDocumentVisibility("visible");
});

describe("scripts thread action", () => {
  it("hides the Scripts menu for hostless threads and shows it when an environment is attached", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const action = app.threadActions.find(({ id }) => id === "scripts") as PluginThreadActionRegistration<unknown> | undefined;
    expect(action).toBeDefined();

    const data = {
      snapshots: {
        thr_with_env: {
          available: true,
          workspacePath: "/workspace",
          manifestFound: true,
          manifestFile: "bb.json",
          setup: null,
          teardown: null,
          actions: [],
        },
      } satisfies Record<string, InspectResult>,
      busy: new Set<string>(),
      execute: async () => {},
    };
    const itemContext = {} as Omit<PluginThreadActionItemInput<unknown>, "thread" | "data">;

    const hostlessItem = action!.item({
      ...itemContext,
      thread: makeThread({ id: "thr_hostless", environment: null }),
      data,
    });
    expect(hostlessItem).toBeNull();

    const envItem = action!.item({
      ...itemContext,
      thread: makeThread({ id: "thr_with_env" }),
      data,
    });
    expect(envItem).not.toBeNull();
    expect(envItem?.label).toBe("Scripts");
  });

  it("skips inspecting hostless threads and pauses the 3s active-service poll while hidden", async () => {
    vi.useFakeTimers();
    const app = await loadPluginApp(() => import("../app"));
    const action = app.threadActions.find(({ id }) => id === "scripts") as PluginThreadActionRegistration<unknown> | undefined;
    expect(action?.useData).toBeDefined();

    const inspectCalls: string[][] = [];
    const threads = [
      makeThread({ id: "thr_active" }),
      makeThread({ id: "thr_hostless", environment: null }),
    ];

    function Probe() {
      action!.useData!({
        threadIds: threads.map(t => t.id),
        experimental_threads: threads,
      });
      return null;
    }

    const slot = renderSlot<Record<string, never>, ScriptsRpc>(
      { component: Probe },
      {},
      {
        rpc: {
          scripts_inspectMany: async ({ threadIds }) => {
            inspectCalls.push([...threadIds]);
            return Object.fromEntries(threadIds.map(id => [id, {
              available: true as const,
              workspacePath: "/workspace",
              manifestFound: true,
              manifestFile: "bb.json" as const,
              setup: null,
              teardown: null,
              actions: [{
                id: "dev",
                name: "Dev server",
                command: "npm run dev",
                description: null,
                type: "service" as const,
                source: "script" as const,
                autostart: false,
                status: "running" as const,
                exitCode: null,
                closeReason: null,
                port: 3000,
                portState: "listening" as const,
                terminalId: "term_1",
              }],
            }]));
          },
        },
      },
    );

    await act(async () => { await Promise.resolve(); });
    expect(inspectCalls).toEqual([["thr_active"]]);

    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(inspectCalls).toEqual([["thr_active"], ["thr_active"]]);

    await act(async () => { setDocumentVisibility("hidden"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(inspectCalls).toHaveLength(2);

    await act(async () => {
      setDocumentVisibility("visible");
      await Promise.resolve();
    });
    expect(inspectCalls).toHaveLength(3);

    slot.lifecycle.unmount();
  });
});
