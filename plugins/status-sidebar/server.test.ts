import { describe, expect, it } from "vitest";
import {
  createFakePluginHost as createHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

// These fixtures exercise explicitly enabled integrations. Independence has its own fixture.
function createFakePluginHost(options: Parameters<typeof createHost>[0]) {
  return createHost({ ...options, settings: {
    agentsIntegration: true, projectsIntegration: true, tasksIntegration: true,
    ...options?.settings,
  } });
}

const personalGroupId = "00000000-0000-4000-8000-000000000001";
const workGroupId = "00000000-0000-4000-8000-000000000002";

function projectsSdk() {
  type Color = "amber" | "blue" | "violet" | "green" | "rose" | "gray";
  let groups: Array<{ id: string; name: string; color: Color; position: number; isDefault: boolean; projectIds: string[] }> = [
    { id: personalGroupId, name: "Personal", color: "amber" as const, position: 0, isDefault: true, projectIds: ["proj_personal"] },
    { id: workGroupId, name: "Work", color: "blue" as const, position: 1, isDefault: false, projectIds: [] },
  ];
  let next = 3;
  return {
    threads: {
      list: async () => [
        makeThreadResponse({ id: "thr_personal", projectId: "proj_personal" }),
        makeThreadResponse({ id: "thr_loose", projectId: "personal" }),
      ],
    },
    plugins: {
      callRpc: async ({ method, input }: { method: string; input: unknown }) => {
        if (method === "groupsSnapshot") return { groups };
        if (method === "saveGroup") {
          const change = input as { id?: string; name: string; color: Color };
          const existing = change.id ? groups.find((group) => group.id === change.id) : null;
          if (existing) Object.assign(existing, { name: change.name, color: change.color });
          else {
            const id = `00000000-0000-4000-8000-${String(next++).padStart(12, "0")}`;
            groups.push({ id, name: change.name, color: change.color, position: groups.length, isDefault: false, projectIds: [] });
          }
          return groups.find((group) => group.id === change.id) ?? groups.at(-1)!;
        }
        if (method === "setProjectGroup") {
          const change = input as { projectId: string; groupId: string };
          groups = groups.map((group) => ({ ...group, projectIds: group.id === change.groupId ? [...group.projectIds.filter((id) => id !== change.projectId), change.projectId] : group.projectIds.filter((id) => id !== change.projectId) }));
          return { ok: true };
        }
        if (method === "setProjectOrder") {
          const change = input as { groupId: string; projectIds: string[] };
          groups = groups.map((group) => group.id === change.groupId ? { ...group, projectIds: change.projectIds } : group);
          return { ok: true };
        }
        if (method === "setGroupOrder") {
          const order = (input as { groupIds: string[] }).groupIds;
          groups = [...groups].sort((left, right) => order.indexOf(left.id) - order.indexOf(right.id))
            .map((group, position) => ({ ...group, position }));
          return { ok: true };
        }
        if (method === "deleteGroup") {
          const id = (input as { id: string }).id;
          const removed = groups.find((group) => group.id === id)!;
          groups = groups.filter((group) => group.id !== id).map((group) => group.isDefault ? { ...group, projectIds: [...group.projectIds, ...removed.projectIds] } : group);
          return { ok: true };
        }
        throw new Error(`Unexpected Projects RPC: ${method}`);
      },
    },
  };
}

describe("local organization retirement", () => {
  it("shows only a neutral group and does not create local sections when Projects is off", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "status-sidebar", settings: { projectsIntegration: false } });
    await plugin(bb);
    expect((await harness.behavior.callRpc("listWorkspaces", null)).workspaces.map((group) => group.name)).toEqual(["Threads"]);
    await expect(harness.behavior.callRpc("createWorkspace", { name: "Another section" })).rejects.toThrow(/Enable Projects/);
    await harness.lifecycle.dispose();
  });
});

describe("Snooze persistence", () => {
  it("stores, expires, and clears snoozes", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
    });
    await plugin(bb);

    await harness.behavior.callRpc("setSnoozed", {
      threadId: "thr_1",
      untilAt: Date.now() + 60_000,
    });
    const listed = await harness.behavior.callRpc("listSnoozed", null);
    expect(listed.rows).toHaveLength(1);
    expect(listed.rows[0]?.threadId).toBe("thr_1");
    expect(listed.rows[0]?.untilAt).toBeGreaterThan(Date.now());
    await harness.behavior.callRpc("setSnoozed", { threadId: "expired", untilAt: Date.now() - 1 });
    expect((await harness.behavior.callRpc("listSnoozed", null)).rows).toHaveLength(1);

    await harness.behavior.callRpc("setSnoozed", { threadId: "thr_1", untilAt: null });
    expect(await harness.behavior.callRpc("listSnoozed", null)).toEqual({ rows: [] });
    await harness.lifecycle.dispose();
  });
});

describe("agents sidebar bridge", () => {
  it("returns owned mappings, broadcasts updates, and opens the canonical DM", async () => {
    const snapshot = {
      agents: [{ id: "00000000-0000-4000-8000-000000000001", name: "Agent", avatar: "A", dmThreadId: "dm" }],
      excludedThreadIds: ["dm", "channel"],
    };
    const calls: string[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: { plugins: { callRpc: async ({ method }: { method: string }) => {
        calls.push(method);
        if (method === "agentsSidebar") return snapshot;
        if (method === "ensureAgentDm") return { threadId: "dm" };
        throw new Error("Unexpected RPC");
      } } },
    });
    await plugin(bb);
    expect(await harness.behavior.callRpc("listAgents", { fresh: false })).toEqual(snapshot);
    expect(await harness.behavior.callRpc("openAgent", { profileId: snapshot.agents[0]!.id }))
      .toEqual({ threadId: "dm" });
    expect(calls).toEqual(["agentsSidebar", "ensureAgentDm"]);
    expect(await harness.behavior.callRpc("listAgents", { fresh: true })).toEqual(snapshot);
    expect(calls).toEqual(["agentsSidebar", "ensureAgentDm", "agentsSidebar"]);
    await harness.behavior.callRpc("agentsChanged", { snapshot });
    expect(await harness.behavior.callRpc("listAgents", { fresh: false })).toEqual(snapshot);
    expect(calls).toEqual(["agentsSidebar", "ensureAgentDm", "agentsSidebar"]);
    expect(harness.inspection.realtimeSignals).toContainEqual({
      channel: "agents-changed", payload: snapshot,
    });
    await harness.lifecycle.dispose();
  });

  it("does not block Code when Agents is missing", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "status-sidebar",
      sdk: { plugins: { callRpc: async () => { throw new Error("unavailable"); } } } });
    await plugin(bb);
    expect(await harness.behavior.callRpc("listAgents", { fresh: false })).toBeNull();
    await harness.lifecycle.dispose();
  });
});

describe("channel summary bridge", () => {
  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const room = (overrides: Partial<{ unread: boolean; updatedAt: number }> = {}) => ({
    id: "00000000-0000-4000-8000-0000000000aa",
    name: "ops",
    pinned: false,
    unread: false,
    active: false,
    memberCount: 2,
    updatedAt: 1,
    ...overrides,
  });

  it("returns null channels when Agents is unavailable", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        plugins: {
          callRpc: async () => {
            throw new Error("Plugin agent-profiles is not running");
          },
        },
      },
    });
    await plugin(bb);

    await expect(
      harness.behavior.callRpc("listChannels", null),
    ).resolves.toBeNull();
    await expect(
      harness.behavior.callRpc("channelsChanged", null),
    ).resolves.toEqual({ ok: true });
    await harness.lifecycle.dispose();
  });

  it("shares one Agents fetch across windows and pushes only visible changes", async () => {
    let rows = [room()];
    let fetches = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        plugins: {
          callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) => {
            if (pluginId !== "agent-profiles" || method !== "channelSummaries") {
              throw new Error(`Unexpected plugin RPC: ${pluginId}.${method}`);
            }
            fetches += 1;
            return rows;
          },
        },
      },
    });
    await plugin(bb);
    const signals = () =>
      harness.inspection.realtimeSignals.filter(({ channel }) => channel === "channels-changed");

    // Three windows mounting at once cost one Agents call.
    await Promise.all([
      harness.behavior.callRpc("listChannels", null),
      harness.behavior.callRpc("listChannels", null),
      harness.behavior.callRpc("listChannels", null),
    ]);
    expect(fetches).toBe(1);

    // A message that only bumps updatedAt changes nothing the sidebar shows.
    rows = [room({ updatedAt: 2 })];
    await harness.behavior.callRpc("channelsChanged", null);
    await flush();
    expect(fetches).toBe(2);
    expect(signals()).toEqual([]);

    // Unread is visible, so the rows travel in the signal itself.
    rows = [room({ unread: true, updatedAt: 3 })];
    await harness.behavior.callRpc("channelsChanged", null);
    await flush();
    expect(signals()).toEqual([
      { channel: "channels-changed", payload: { channels: rows } },
    ]);

    // Windows then read the refreshed rows without another Agents call.
    await expect(harness.behavior.callRpc("listChannels", null)).resolves.toEqual(rows);
    expect(fetches).toBe(3);
    await harness.lifecycle.dispose();
  });

  it("publishes rows Agents sends with the nudge without calling back", async () => {
    let fetches = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        plugins: {
          callRpc: async () => {
            fetches += 1;
            return [];
          },
        },
      },
    });
    await plugin(bb);
    const rows = [room({ unread: true })];

    await harness.behavior.callRpc("channelsChanged", { channels: rows });
    await harness.behavior.callRpc("channelsChanged", { channels: rows });
    await expect(harness.behavior.callRpc("listChannels", null)).resolves.toEqual(rows);
    expect(fetches).toBe(0);
    expect(
      harness.inspection.realtimeSignals.filter(({ channel }) => channel === "channels-changed"),
    ).toEqual([{ channel: "channels-changed", payload: { channels: rows } }]);
    await harness.lifecycle.dispose();
  });

  it("coalesces a burst of nudges into at most one follow-up fetch", async () => {
    let fetches = 0;
    let release: (() => void) | null = null;
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        plugins: {
          callRpc: async () => {
            fetches += 1;
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return [room({ updatedAt: fetches })];
          },
        },
      },
    });
    await plugin(bb);

    for (let i = 0; i < 4; i += 1) {
      await harness.behavior.callRpc("channelsChanged", null);
    }
    expect(fetches).toBe(1);
    release!();
    await flush();
    expect(fetches).toBe(2);
    release!();
    await flush();
    expect(fetches).toBe(2);
    await harness.lifecycle.dispose();
  });
});

describe("thread order persistence", () => {
  it("stores a global order and forgets deleted threads", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: projectsSdk(),
    });
    await plugin(bb);

    await harness.behavior.callRpc("setThreadOrder", {
      threadIds: ["thr_b", "thr_a"],
    });
    expect(await harness.behavior.callRpc("listThreadOrder", null)).toEqual({
      threadIds: ["thr_b", "thr_a"],
    });

    await harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thr_b" }),
    });
    expect(await harness.behavior.callRpc("listThreadOrder", null)).toEqual({
      threadIds: ["thr_a"],
    });
    await harness.lifecycle.dispose();
  });

  it("keeps the same thread in independent section and status orders", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: projectsSdk(),
    });
    await plugin(bb);

    await harness.behavior.callRpc("setThreadOrder", {
      workspaceId: personalGroupId,
      threadIds: ["thr_shared", "thr_personal"],
    });
    await harness.behavior.callRpc("setThreadOrder", {
      workspaceId: "__status_all__",
      threadIds: ["thr_other", "thr_shared"],
    });

    await expect(
      harness.behavior.callRpc("listThreadOrder", {
        workspaceId: personalGroupId,
      }),
    ).resolves.toEqual({ threadIds: ["thr_shared", "thr_personal"] });
    await expect(
      harness.behavior.callRpc("listThreadOrder", {
        workspaceId: "__status_all__",
      }),
    ).resolves.toEqual({ threadIds: ["thr_other", "thr_shared"] });
    await harness.lifecycle.dispose();
  });
});

describe("project order persistence", () => {
  it("stores a global project order and publishes its change", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: projectsSdk(),
    });
    await plugin(bb);

    await harness.behavior.callRpc("setProjectOrder", {
      projectIds: ["proj_b", "proj_a"],
      workspaceId: personalGroupId,
    });
    expect(await harness.behavior.callRpc("listProjectOrder", { workspaceId: personalGroupId })).toEqual({
      projectIds: ["proj_b", "proj_a"],
    });
    expect(harness.inspection.realtimeSignals).toContainEqual({
      channel: "workspaces",
      payload: null,
    });
    await harness.lifecycle.dispose();
  });
});

describe("workspace persistence", () => {
  it("creates, renames, reorders, and deletes canonical project groups", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: projectsSdk(),
    });
    await plugin(bb);

    const created = await harness.behavior.callRpc("createWorkspace", { name: "Clients" });
    await harness.behavior.callRpc("renameWorkspace", { workspaceId: created.workspaceId, name: "Partners" });
    await harness.behavior.callRpc("setWorkspaceOrder", { workspaceIds: [workGroupId, created.workspaceId, personalGroupId] });
    expect((await harness.behavior.callRpc("listWorkspaces", null)).workspaces.map((workspace) => workspace.name)).toEqual([
      "Work", "Partners", "Personal",
    ]);
    await harness.behavior.callRpc("deleteWorkspace", { workspaceId: created.workspaceId });
    expect((await harness.behavior.callRpc("listWorkspaces", null)).workspaces.map((workspace) => workspace.name)).toEqual([
      "Work", "Personal",
    ]);
    await harness.lifecycle.dispose();
  });

  it("assigns projects and projectless threads while keeping orders scoped", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: projectsSdk(),
    });
    await plugin(bb);

    const initial = await harness.behavior.callRpc("listWorkspaces", null);
    expect(initial.workspaces.map((workspace) => workspace.name)).toEqual([
      "Personal",
      "Work",
    ]);

    await harness.behavior.callRpc("setProjectWorkspace", {
      projectId: "proj_personal",
      workspaceId: workGroupId,
    });
    await harness.behavior.callRpc("setThreadWorkspace", {
      threadId: "thr_loose",
      workspaceId: workGroupId,
    });

    await harness.behavior.callRpc("setThreadOrder", {
      workspaceId: personalGroupId,
      threadIds: ["thr_personal"],
    });
    await harness.behavior.callRpc("setThreadOrder", {
      workspaceId: workGroupId,
      threadIds: ["thr_work"],
    });
    await harness.behavior.callRpc("setProjectOrder", {
      workspaceId: workGroupId,
      projectIds: ["proj_personal"],
    });

    expect(
      await harness.behavior.callRpc("listThreadOrder", {
        workspaceId: personalGroupId,
      }),
    ).toEqual({ threadIds: ["thr_personal"] });
    expect(
      await harness.behavior.callRpc("listThreadOrder", {
        workspaceId: workGroupId,
      }),
    ).toEqual({ threadIds: ["thr_work"] });
    expect(
      await harness.behavior.callRpc("listProjectOrder", {
        workspaceId: workGroupId,
      }),
    ).toEqual({ projectIds: ["proj_personal"] });

    const configured = await harness.behavior.callRpc("listWorkspaces", null);
    expect(configured.workspaces).toContainEqual(
      expect.objectContaining({
        id: workGroupId,
        name: "Work",
        projectIds: ["proj_personal"],
        threadIds: ["thr_loose"],
      }),
    );

    await harness.behavior.callRpc("setThreadWorkspace", {
      threadId: "thr_personal_loose",
      workspaceId: personalGroupId,
    });
    expect(
      (await harness.behavior.callRpc("listWorkspaces", null)).workspaces.find(
        (workspace) => workspace.id === personalGroupId,
      )?.threadIds,
    ).toContain("thr_personal_loose");
    await harness.behavior.callRpc("clearThreadWorkspace", {
      threadId: "thr_personal_loose",
    });
    expect(
      (await harness.behavior.callRpc("listWorkspaces", null)).workspaces.flatMap(
        (workspace) => workspace.threadIds,
      ),
    ).not.toContain("thr_personal_loose");

    expect(harness.inspection.realtimeSignals).toContainEqual({
      channel: "workspaces",
      payload: null,
    });
    await harness.lifecycle.dispose();
  });
});

describe("legacy workspace migration", () => {
  it("remaps saved thread order to imported project groups", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "status-sidebar", sdk: projectsSdk() });
    await plugin(bb);

    await harness.behavior.callRpc("setThreadOrder", { workspaceId: "ws_personal", threadIds: ["thr_legacy"] });
    await harness.behavior.callRpc("remapLegacyProjectGroups", {
      mappings: [{ legacyId: "ws_personal", groupId: personalGroupId }],
    });

    expect(await harness.behavior.callRpc("listThreadOrder", { workspaceId: personalGroupId })).toEqual({ threadIds: ["thr_legacy"] });
    await harness.lifecycle.dispose();
  });
});

describe("shortcut slots", () => {
  it("publishes the exact client-visible shortcut rows", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
    });
    await plugin(bb);

    await harness.behavior.callRpc("publishShortcutSlots", {
      publisherId: "11111111-1111-4111-8111-111111111111",
      focusEpoch: 100,
      sequence: 1,
      slots: [
        {
          threadId: "thr_question",
          title: "Needs an answer",
          status: "needs-input",
        },
        {
          threadId: "thr_working",
          title: "Working",
          status: "active",
        },
      ],
    });

    expect(await harness.behavior.callRpc("listShortcutSlots", null)).toEqual({
      slots: [
        {
          threadId: "thr_question",
          title: "Needs an answer",
          status: "needs-input",
        },
        {
          threadId: "thr_working",
          title: "Working",
          status: "active",
        },
      ],
    });
    expect(harness.inspection.realtimeSignals).toContainEqual({
      channel: "shortcut-slots",
      payload: null,
    });
    await harness.lifecycle.dispose();
  });

  it("ignores late publications from a previously focused window", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
    });
    await plugin(bb);
    const first = "11111111-1111-4111-8111-111111111111";
    const active = "22222222-2222-4222-8222-222222222222";

    await harness.behavior.callRpc("publishShortcutSlots", {
      publisherId: first,
      focusEpoch: 100,
      sequence: 1,
      slots: [{ threadId: "old", title: "Old", status: "idle" }],
    });
    await harness.behavior.callRpc("publishShortcutSlots", {
      publisherId: active,
      focusEpoch: 200,
      sequence: 1,
      slots: [{ threadId: "active", title: "Active", status: "active" }],
    });
    await harness.behavior.callRpc("publishShortcutSlots", {
      publisherId: first,
      focusEpoch: 100,
      sequence: 2,
      slots: [{ threadId: "late", title: "Late", status: "idle" }],
    });

    await expect(
      harness.behavior.callRpc("listShortcutSlots", null),
    ).resolves.toEqual({
      slots: [{ threadId: "active", title: "Active", status: "active" }],
    });
    await harness.lifecycle.dispose();
  });
});

describe("task attachments", () => {
  it("combines both task plugins and delegates existing-thread attachment", async () => {
    const calls: Array<{ pluginId: string; method: string; input: unknown }> = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        plugins: {
          callRpc: async ({ pluginId, method, input }) => {
            calls.push({ pluginId, method, input });
            if (method === "listAttachmentCandidates") {
              return { tasks: [{
                id: "synced-1",
                identifier: "GH-1",
                title: "Synced task",
                status: "todo",
                attachedThreadId: null,
                attachedToCurrentThread: false,
              }] };
            }
            if (method === "attachExistingChat") return { threadId: "thr_1" };
            throw new Error(`Unexpected method ${method}`);
          },
        },
      },
    });
    await plugin(bb);

    const listed = await harness.behavior.callRpc("listAttachableTasks", {
      threadId: "thr_1",
      query: "task",
    });
    expect(listed.tasks.map((task) => task.identifier)).toEqual(["GH-1"]);

    await harness.behavior.callRpc("attachThreadToTask", {
      source: "task-workspaces",
      taskId: "synced-1",
      threadId: "thr_1",
    });
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: "task-workspaces", method: "attachExistingChat" }),
    ]));
    await harness.lifecycle.dispose();
  });

  it("surfaces task plugin search failures", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        plugins: {
          callRpc: async () => {
            throw new Error("Task search unavailable");
          },
        },
      },
    });
    await plugin(bb);

    await expect(harness.behavior.callRpc("listAttachableTasks", {
      threadId: "thr_1",
      query: "task",
    })).rejects.toThrow("Task search unavailable");
    await harness.lifecycle.dispose();
  });
});

describe("sandbox statuses", () => {
  const host = (
    id: string,
    machineProviderId: string | null,
    status: "connected" | "disconnected",
    phase: string,
    teardown: { status: string } | null = null,
  ) => ({
    id,
    name: `${id} label`,
    status,
    machineProviderId,
    lifecycle: { phase, teardown },
  });

  it("projects native host lifecycle without hopping into the Sandboxes plugin", async () => {
    const calls: Array<{ pluginId: string; method: string }> = [];
    let listCalls = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        hosts: {
          list: async () => {
            listCalls += 1;
            return [
              host("host_daytona", "sandbox-daytona", "connected", "active"),
              host("host_modal", "sandbox-modal", "disconnected", "suspended"),
              host("host_gone", "sandbox-e2b", "disconnected", "destroyed"),
              host("host_local", null, "connected", "active"),
              host("host_other", "fly-machine", "connected", "active"),
            ];
          },
        },
        plugins: {
          callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) => {
            calls.push({ pluginId, method });
            throw new Error(`Unexpected plugin RPC: ${pluginId}.${method}`);
          },
        },
      },
    });
    await plugin(bb);

    const result = await harness.behavior.callRpc("listSandboxStatuses", {
      threads: [
        { threadId: "thr_live", hostId: "host_daytona" },
        { threadId: "thr_idle", hostId: "host_modal" },
        { threadId: "thr_dead", hostId: "host_gone" },
        { threadId: "thr_local", hostId: "host_local" },
        { threadId: "thr_nonsandbox", hostId: "host_other" },
        { threadId: "thr_unknown", hostId: "host_missing" },
        { threadId: "thr_hostless", hostId: null },
      ],
    });

    expect(result.statuses).toEqual([
      expect.objectContaining({
        threadId: "thr_live",
        provider: "daytona",
        status: "live",
        label: "host_daytona label",
      }),
      expect.objectContaining({
        threadId: "thr_idle",
        provider: "modal",
        status: "idle",
      }),
      expect.objectContaining({
        threadId: "thr_dead",
        provider: "e2b",
        status: "unrecoverable",
      }),
    ]);
    expect(listCalls).toBe(1);
    expect(calls).toEqual([]);
    await harness.lifecycle.dispose();
  });

  it("skips the host listing entirely for an empty batch", async () => {
    let listCalls = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        hosts: {
          list: async () => {
            listCalls += 1;
            return [];
          },
        },
      },
    });
    await plugin(bb);

    const result = await harness.behavior.callRpc("listSandboxStatuses", {
      threads: [],
    });
    expect(result.statuses).toEqual([]);
    expect(listCalls).toBe(0);
    await harness.lifecycle.dispose();
  });

  it("degrades to no statuses when the host listing fails", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        hosts: {
          list: async () => {
            throw new Error("hosts unavailable");
          },
        },
      },
    });
    await plugin(bb);

    const result = await harness.behavior.callRpc("listSandboxStatuses", {
      threads: [{ threadId: "thr_live", hostId: "host_daytona" }],
    });
    expect(result.statuses).toEqual([]);
    await harness.lifecycle.dispose();
  });
});

it("accepts freeform hex group colours from Projects without replacing saved groups", async () => {
  const host=createFakePluginHost({pluginId:"status-sidebar",sdk:{...projectsSdk(),plugins:{callRpc:async()=>({groups:[{id:personalGroupId,name:"Custom",color:"#123abc",position:0,isDefault:true,projectIds:["proj_personal"]}]})}}});
  await plugin(host.bb);
  expect(await host.harness.behavior.callRpc("listWorkspaces",null)).toMatchObject({workspaces:[{id:personalGroupId,color:"#123abc",name:"Custom"}]});
  await host.harness.lifecycle.dispose();
});

describe("inspectSettledSafety", () => {
  it("inspects worktree safety via bb--git status RPC and ignores ephemeral .bb/tmp files", async () => {
    const rpcCalls: Array<{ pluginId: string; method: string; input: unknown }> = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        plugins: {
          callRpc: async (args: { pluginId: string; method: string; input: unknown }) => {
            rpcCalls.push({ pluginId: args.pluginId, method: args.method, input: args.input });
            return {
              env_clean: {
                outcome: "available",
                workspace: {
                  workingTree: {
                    files: [
                      { path: ".bb/state.json", status: "??" },
                      { path: "tmp/scratch.txt", status: "??" },
                    ],
                    fileCount: 2,
                    hasUncommittedChanges: true,
                  },
                  mergeBase: { aheadCount: 0, hasCommittedUnmergedChanges: false },
                },
              },
              env_dirty: {
                outcome: "available",
                workspace: {
                  workingTree: {
                    files: [{ path: "src/app.ts", status: "M" }],
                    fileCount: 1,
                    hasUncommittedChanges: true,
                  },
                  mergeBase: { aheadCount: 2, hasCommittedUnmergedChanges: true },
                },
              },
              env_nongit: {
                outcome: "not_applicable",
                reason: "non_git_environment",
                message: "not a git repo",
              },
            };
          },
        },
      },
    });
    await plugin(bb);

    const res = await harness.behavior.callRpc("inspectSettledSafety", {
      threads: [
        { threadId: "t_plain", environmentId: "env_plain", environmentPath: null, isWorktree: false },
        { threadId: "t_clean", environmentId: "env_clean", environmentPath: null, isWorktree: true },
        { threadId: "t_dirty", environmentId: "env_dirty", environmentPath: null, isWorktree: true },
        { threadId: "t_nongit", environmentId: "env_nongit", environmentPath: null, isWorktree: true },
      ],
    });

    expect(rpcCalls).toEqual([
      {
        pluginId: "bb--git",
        method: "status",
        input: { keys: ["env_clean", "env_dirty", "env_nongit"] },
      },
    ]);
    expect(res.results).toEqual([
      { threadId: "t_plain", safe: true, dirtyCount: 0, aheadCount: 0 },
      { threadId: "t_clean", safe: true, dirtyCount: 0, aheadCount: 0 },
      { threadId: "t_dirty", safe: false, dirtyCount: 1, aheadCount: 2 },
      { threadId: "t_nongit", safe: true, dirtyCount: 0, aheadCount: 0 },
    ]);
    await harness.lifecycle.dispose();
  });

  it("fails safe for worktrees when bb--git is unavailable", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        plugins: {
          callRpc: async () => {
            throw new Error("Plugin bb--git is disabled");
          },
        },
      },
    });
    await plugin(bb);

    const res = await harness.behavior.callRpc("inspectSettledSafety", {
      threads: [
        { threadId: "t_plain", environmentId: null, environmentPath: null, isWorktree: false },
        { threadId: "t_wt", environmentId: "env_1", environmentPath: null, isWorktree: true },
      ],
    });

    expect(res.results).toEqual([
      { threadId: "t_plain", safe: true, dirtyCount: 0, aheadCount: 0 },
      { threadId: "t_wt", safe: false, dirtyCount: 1, aheadCount: 0 },
    ]);
    await harness.lifecycle.dispose();
  });
});

describe("onInstall", () => {
  it("picks status-sidebar as threadListProvider when preference is __automatic__", async () => {
    const setCalls: Array<{ key: string; value: unknown; expectedRevision?: number }> = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        system: {
          uiPreferences: {
            list: async () => ({
              preferences: {
                "sidebar.threadListProvider": { value: "__automatic__", revision: 4 },
              },
            }),
            set: async (args: { key: string; value: unknown; expectedRevision?: number }) => {
              setCalls.push(args);
              return { key: args.key, value: args.value, revision: 5 };
            },
          },
        },
      },
    });
    await plugin(bb);
    await harness.lifecycle.install();

    expect(setCalls).toEqual([
      {
        key: "sidebar.threadListProvider",
        value: "status-sidebar/status-sidebar",
        expectedRevision: 4,
      },
    ]);
    await harness.lifecycle.dispose();
  });

  it("leaves an explicit user threadListProvider pick untouched", async () => {
    const setCalls: unknown[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        system: {
          uiPreferences: {
            list: async () => ({
              preferences: {
                "sidebar.threadListProvider": { value: "thread-list/thread-list", revision: 7 },
              },
            }),
            set: async (args: unknown) => {
              setCalls.push(args);
              return { key: "sidebar.threadListProvider", value: args, revision: 8 };
            },
          },
        },
      },
    });
    await plugin(bb);
    await harness.lifecycle.install();

    expect(setCalls).toEqual([]);
    await harness.lifecycle.dispose();
  });
});

describe("archiveSafeThreads & idle task run cache", () => {
  it("archives safe threads with bounded concurrency and counts successes and failures", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        threads: {
          archive: async ({ threadId }: { threadId: string }) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 15));
            inFlight -= 1;
            if (threadId === "t_fail") throw new Error("archive failed");
            return makeThreadResponse({ id: threadId });
          },
        },
      },
    });
    await plugin(bb);

    const result = await harness.behavior.callRpc("archiveSafeThreads", {
      threadIds: ["t_1", "t_2", "t_fail", "t_3", "t_4", "t_5", "t_6"],
    });
    expect(result).toEqual({ archived: 6, failed: 1 });
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(5);
    await harness.lifecycle.dispose();
  });

  it("uses the cached task-run list when thread.idle fires repeatedly", async () => {
    let boardCalls = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "status-sidebar",
      sdk: {
        threads: {
          listRunning: async () => [],
        },
        plugins: {
          callRpc: async ({ method }: { method: string }) => {
            if (method === "boardTasks") {
              boardCalls += 1;
              return { tasks: [] };
            }
            if (method === "defaults") return { level: "all" };
            return { runs: [] };
          },
        },
      },
    });
    await plugin(bb);

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_idle_1", lastReadAt: 10, latestAttentionAt: 20 }),
      lastAssistantText: "All done.",
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_idle_2", lastReadAt: 10, latestAttentionAt: 20 }),
      lastAssistantText: "Finished check.",
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(boardCalls).toBe(1);
    await harness.lifecycle.dispose();
  });
});
