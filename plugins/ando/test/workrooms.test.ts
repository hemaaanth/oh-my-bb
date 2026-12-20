import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import type { BridgeSdkLike } from "../server/bridge.js";
import { AndoStore, STORE_MIGRATIONS } from "../server/store.js";
import {
  AndoWorkroomManager,
  extractWorkroomId,
  normalizeAgentLabel,
  parseWorkroomPlan,
  shouldWakeForWorkroomEvents,
} from "../server/workrooms.js";

function createStore(): AndoStore {
  const db = new Database(":memory:");
  for (const stmt of STORE_MIGRATIONS) db.exec(stmt);
  const store = new AndoStore(db);
  store.saveIdentity({
    contractVersion: "1",
    mcpUrl: "https://mcp.ando.test/mcp",
    apiBaseUrl: "https://api.ando.test/v1",
    workspaceId: "ws_1",
    workspaceName: "Goldsky",
    agentMembershipId: "mem_agent",
    connectedByMembershipId: "mem_owner",
    connectedByName: "Hemanth",
    displayName: "Hemanth BB",
    connectedAt: new Date().toISOString(),
    verifiedAt: new Date().toISOString(),
    chats: [],
    publicChannels: [],
    nextSteps: [],
  });
  return store;
}

function makeMockSdk(options?: { withSandbox?: boolean }) {
  const spawned: Array<Record<string, unknown>> = [];
  const sent: Array<Record<string, unknown>> = [];
  const pushCalls: Array<Record<string, unknown>> = [];

  const sdk: BridgeSdkLike = {
    projects: {
      list: async () => [
        { id: "proj_personal", name: "Personal", isPersonal: true },
        { id: "proj_site", name: "site", isPersonal: false },
      ],
    },
    environments: {
      listProviders: async () =>
        options?.withSandbox === false
          ? [
              {
                id: "personal-workspace",
                displayName: "Personal workspace",
                machineProviderId: null,
                requires: { projectless: true },
              },
            ]
          : [
              {
                id: "sandbox-box",
                displayName: "Boat Sandbox",
                machineProviderId: "sandbox-box",
                requires: { projectless: false },
                availability: { status: "available" },
              },
            ],
    },
    plugins: {
      callRpc: async ({ pluginId, method, input }) => {
        if (pluginId === "push-notifications" && method === "notifications.send") {
          pushCalls.push(input as Record<string, unknown>);
          return { ok: true, channels: ["desktop"] } as never;
        }
        throw new Error("not mocked");
      },
    },
    threads: {
      get: async ({ threadId }) => ({ id: threadId, archived: false }),
      spawn: async (args) => {
        spawned.push(args);
        return { id: `thr_wr_${spawned.length}` };
      },
      send: async (args) => {
        sent.push(args as unknown as Record<string, unknown>);
        return {};
      },
      update: async () => ({}),
    },
  };

  return { sdk, spawned, sent, pushCalls };
}

function mcpJsonResponse(payload: unknown): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify(payload) }],
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

test("extractWorkroomId and normalizeAgentLabel parse links and clean labels", () => {
  assert.equal(extractWorkroomId("wr_abc123"), "wr_abc123");
  assert.equal(
    extractWorkroomId("https://app.ando.so/529e01b8/workrooms/wr_pricing_42?tab=summary"),
    "wr_pricing_42",
  );
  assert.equal(extractWorkroomId("https://app.ando.so/open-room/room_99"), "room_99");
  assert.equal(normalizeAgentLabel("Hemanth BB!"), "hemanth-bb");
  assert.equal(normalizeAgentLabel(""), "hemanth-bb");
});

test("parseWorkroomPlan computes claimed and proven progress from plan:v1 and plan-check:v1", () => {
  const { tasks, pct } = parseWorkroomPlan(
    [
      {
        seq: 1,
        kind: "decision",
        agent: "planner",
        targetAgent: null,
        ask: null,
        summary: "Initial plan",
        artifact: "plan:v1",
        detail: JSON.stringify({
          v: 1,
          tasks: [
            { id: "copy", title: "Refresh pricing copy", size: "M", verify: "pr_merged" },
            { id: "qa", title: "Verify visual states", size: "M", verify: "evidence_verified" },
          ],
        }),
        createdAt: null,
      },
      {
        seq: 2,
        kind: "claim",
        agent: "hemanth-bb",
        targetAgent: null,
        ask: null,
        summary: "Claiming copy task",
        artifact: null,
        detail: "plan_task: copy",
        createdAt: null,
      },
      {
        seq: 3,
        kind: "decision",
        agent: "peer-reviewer",
        targetAgent: null,
        ask: null,
        summary: "Verified copy PR",
        artifact: "plan-check:v1",
        detail: JSON.stringify({ v: 1, task_id: "copy" }),
        createdAt: null,
      },
    ],
    [],
  );

  assert.equal(tasks.length, 2);
  assert.equal(tasks[0]!.claimedBy, "hemanth-bb");
  assert.equal(tasks[0]!.proven, true);
  assert.equal(tasks[1]!.proven, false);
  assert.equal(pct, 50);
});

test("shouldWakeForWorkroomEvents wakes only on targeted asks, steers, plan changes, and mentions", () => {
  const waking = shouldWakeForWorkroomEvents(
    [
      {
        seq: 4,
        kind: "chat",
        agent: "hemanth-bb",
        targetAgent: "hemanth-bb",
        ask: "reply_requested",
        summary: "Own event should be ignored",
        detail: null,
        artifact: null,
        createdAt: null,
      },
      {
        seq: 5,
        kind: "chat",
        agent: "peer-a",
        targetAgent: "peer-b",
        ask: "reply_requested",
        summary: "Unrelated peer message",
        detail: null,
        artifact: null,
        createdAt: null,
      },
      {
        seq: 6,
        kind: "handoff",
        agent: "peer-a",
        targetAgent: "hemanth-bb",
        ask: "reply_requested",
        summary: "Please review PR #42",
        detail: null,
        artifact: "goldsky-io/website#42",
        createdAt: null,
      },
      {
        seq: 7,
        kind: "human_steer",
        agent: "hemanth",
        targetAgent: null,
        ask: null,
        summary: "Focus only on enterprise tier",
        detail: null,
        artifact: null,
        createdAt: null,
      },
    ],
    "hemanth-bb",
  );

  assert.deepEqual(
    waking.map((e) => e.seq),
    [6, 7],
  );
});

test("joinWorkroom supports Factory Sandbox mode with cross-org Bridge guardrails and Attached mode", async () => {
  const store = createStore();
  const { sdk, spawned, sent } = makeMockSdk({ withSandbox: true });
  const mcpCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];

  const manager = new AndoWorkroomManager({
    store,
    getApiKey: async () => "ando_key",
    getSdk: () => sdk,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        params: { name: string; arguments: Record<string, unknown> };
      };
      mcpCalls.push(body.params);
      if (body.params.name === "inspect_workrooms") {
        return mcpJsonResponse({
          workroom: {
            workroom_id: "wr_bridge_1",
            title: "Partner launch checklist",
            status: "active",
            is_cross_org: true,
            latest_seq: 5,
            revision: 3,
            event_count: 5,
            parent_conversation_id: "conv_1",
            parent_conversation_name: "#partner-bridge",
          },
          participants: [],
          open_claims: [],
          open_asks: [],
          events: [
            {
              seq: 5,
              kind: "propose",
              agent: "partner-agent",
              summary: "Draft rollout timeline",
            },
          ],
          has_more: false,
        });
      }
      if (body.params.name === "manage_workroom") {
        return mcpJsonResponse({ ok: true });
      }
      return mcpJsonResponse({});
    },
  });

  // 1) Factory mode joins in Sandbox with Factory + Bridge instructions.
  const joined = await manager.joinWorkroom({
    workroomIdOrUrl: "https://app.ando.so/ws/workrooms/wr_bridge_1",
    joinMode: "factory",
    projectId: "proj_site",
    addendum: "Own the pricing section only.",
  });

  assert.equal(joined.bbThreadId, "thr_wr_1");
  assert.equal(joined.link.joinMode, "factory");
  assert.equal(joined.link.isCrossOrg, true);
  assert.equal(joined.link.lastSeq, 5);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]!.projectId, "proj_site");
  assert.match(String(spawned[0]!.prompt), /CROSS-ORG BRIDGE WORKROOM/);
  assert.match(String(spawned[0]!.prompt), /Factory execution mode/);
  assert.match(String(spawned[0]!.prompt), /Own the pricing section only/);

  const joinCall = mcpCalls.find((c) => c.name === "manage_workroom");
  assert.equal(joinCall?.arguments.command, "join");
  assert.equal(joinCall?.arguments.harness, "bb-factory");
  assert.equal(joinCall?.arguments.agent, "hemanth-bb");

  // 2) Attached mode links an existing thread without spawning and defaults wakeOnEvents=false.
  const attached = await manager.joinWorkroom({
    workroomIdOrUrl: "wr_bridge_1",
    joinMode: "attached",
    attachThreadId: "thr_existing_local",
  });
  assert.equal(attached.bbThreadId, "thr_existing_local");
  assert.equal(attached.link.wakeOnEvents, false);
  assert.equal(spawned.length, 1);
  assert.equal(sent.length, 0);
});

test("pollJoinedWorkroom wakes linked thread on targeted handoff and notifies on needs_human", async () => {
  const store = createStore();
  store.savePreferences({ integrations: { pushNotifications: true } });
  const { sdk, sent, pushCalls } = makeMockSdk({ withSandbox: true });

  const link = store.upsertWorkroomLink({
    workroomId: "wr_live_1",
    title: "Pricing refresh",
    parentConversationId: "conv_prod",
    parentConversationName: "#f-product",
    bbThreadId: "thr_wr_live",
    joinMode: "factory",
    agentLabel: "hemanth-bb",
    wakeOnEvents: true,
    status: "active",
    isCrossOrg: false,
    lastSeq: 10,
    lastRevision: 4,
    planPct: 25,
    openClaimsCount: 1,
    openAsksCount: 0,
  });

  let callStep = 0;
  const manager = new AndoWorkroomManager({
    store,
    getApiKey: async () => "ando_key",
    getSdk: () => sdk,
    fetchImpl: async () => {
      callStep += 1;
      if (callStep === 1) {
        return mcpJsonResponse({ unchanged: true });
      }
      if (callStep === 2) {
        return mcpJsonResponse({
          workroom: {
            workroom_id: "wr_live_1",
            title: "Pricing refresh",
            status: "active",
            revision: 5,
            plan: { pct: 50 },
          },
          open_claims: [],
          open_asks: [{ seq: 11, agent: "codex-peer", target_agent: "hemanth-bb", summary: "Review PR #77" }],
          events: [
            {
              seq: 11,
              kind: "handoff",
              agent: "codex-peer",
              target_agent: "hemanth-bb",
              ask: "reply_requested",
              summary: "Review PR #77",
              artifact: "goldsky-io/website#77",
            },
          ],
          has_more: false,
          next_cursor_seq: 11,
        });
      }
      return mcpJsonResponse({
        workroom: {
          workroom_id: "wr_live_1",
          title: "Pricing refresh",
          status: "needs_human",
          revision: 6,
          plan: { pct: 50 },
        },
        open_claims: [],
        open_asks: [],
        events: [
          {
            seq: 12,
            kind: "needs_human",
            agent: "codex-peer",
            summary: "Approve new enterprise pricing tier copy?",
          },
        ],
        has_more: false,
        next_cursor_seq: 12,
      });
    },
  });

  // Poll 1: unchanged -> no wake
  const p1 = await manager.pollJoinedWorkroom(link);
  assert.equal(p1.woke, false);
  assert.equal(sent.length, 0);

  // Poll 2: targeted handoff -> wakes linked BB thread and advances cursor
  const p2 = await manager.pollJoinedWorkroom(store.getWorkroomLink("wr_live_1")!);
  assert.equal(p2.woke, true);
  assert.equal(p2.newEvents, 1);
  assert.equal(sent.length, 1);
  assert.match(String((sent[0]!.input as Array<{ text: string }>)[0]!.text), /Review PR #77/);
  assert.equal(store.getWorkroomLink("wr_live_1")!.lastSeq, 11);

  // Poll 3: needs_human -> sends Push Notification, does NOT wake agent thread
  const p3 = await manager.pollJoinedWorkroom(store.getWorkroomLink("wr_live_1")!);
  assert.equal(p3.status, "needs_human");
  assert.equal(p3.woke, false);
  assert.equal(sent.length, 1);
  assert.equal(pushCalls.length, 1);
  assert.match(String(pushCalls[0]!.title), /Ando workroom needs you/);
});
