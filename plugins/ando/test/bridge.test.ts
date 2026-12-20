import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import type { PluginThreadSettledEvent } from "@get-bb/plugin-sdk";
import {
  AndoBridge,
  isStaleMessage,
  isTrustedOwner,
  shouldSuppressAutoReply,
  type BridgeSdkLike,
} from "../server/bridge.js";
import { preferencesPatchSchema } from "../contract.js";
import { AndoStore, STORE_MIGRATIONS } from "../server/store.js";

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

function makeMockSdk(options?: {
  withSandbox?: boolean;
  suggestProjectId?: string;
  suggestResponse?: {
    suggestion: { id: string; name: string; repository: string | null; summary: string; probability: number } | null;
    alternatives: Array<{ id: string; name: string; repository: string | null; summary: string; probability: number }>;
    noProject?: { probability: number } | null;
    confidence: number;
    autoApply: boolean;
  };
}) {
  const spawned: Array<Record<string, unknown>> = [];
  const sent: Array<Record<string, unknown>> = [];
  const rpcCalls: Array<{ pluginId: string; method: string; input: unknown }> = [];

  const sdk: BridgeSdkLike = {
    projects: {
      list: async () => [
        { id: "proj_personal", name: "Personal", isPersonal: true },
        { id: "proj_monorepo", name: "monorepo", isPersonal: false },
        { id: "proj_site", name: "site", isPersonal: false },
        { id: "proj_gtm", name: "gtm", isPersonal: false },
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
                id: "sandbox-daytona",
                displayName: "Daytona Sandbox",
                machineProviderId: "sandbox-daytona",
                requires: { projectless: false },
                availability: { status: "available" },
              },
              {
                id: "sandbox-daytona-personal",
                displayName: "Daytona Sandbox",
                machineProviderId: "sandbox-daytona",
                requires: { projectless: true },
                availability: { status: "available" },
              },
            ],
    },
    plugins: {
      callRpc: async ({ pluginId, method, input }) => {
        rpcCalls.push({ pluginId, method, input });
        if (pluginId === "projects" && method === "suggestProject") {
          if (options?.suggestResponse) {
            return options.suggestResponse as never;
          }
          if (options?.suggestProjectId) {
            return {
              suggestion: {
                id: options.suggestProjectId,
                name: options.suggestProjectId === "proj_site" ? "site" : "monorepo",
                repository: "goldsky-io/goldsky",
                summary: "Core monorepo",
                probability: 0.92,
              },
              alternatives: [],
              confidence: 0.92,
              autoApply: true,
            } as never;
          }
        }
        throw new Error("not mocked");
      },
    },
    threads: {
      get: async ({ threadId }) => ({ id: threadId, archived: false }),
      spawn: async (args) => {
        spawned.push(args);
        return { id: `thr_${spawned.length}` };
      },
      send: async (args) => {
        sent.push(args as unknown as Record<string, unknown>);
        return {};
      },
      update: async () => ({}),
    },
  };
  return { sdk, spawned, sent, rpcCalls };
}

test("trust, stale, and NO_REPLY helpers behave strictly", () => {
  assert.equal(isTrustedOwner("mem_owner", "mem_owner", []), true);
  assert.equal(isTrustedOwner("mem_other", "mem_owner", []), false);
  assert.equal(isTrustedOwner("mem_other", "mem_owner", ["mem_other"]), true);

  const now = Date.parse("2026-12-17T20:00:00Z");
  assert.equal(isStaleMessage("2026-12-17T19:55:00Z", 10, now), false);
  assert.equal(isStaleMessage("2026-12-17T19:40:00Z", 10, now), true);

  assert.equal(shouldSuppressAutoReply("NO_REPLY"), true);
  assert.equal(shouldSuppressAutoReply("Hello"), false);
});

test("owner DM spawns hidden Sandbox thread with configured permissionMode and posts reply back", async () => {
  const store = createStore();
  const { sdk, spawned } = makeMockSdk({ withSandbox: true });
  const posted: Array<{ body: Record<string, unknown>; key: string | null }> = [];

  const bridge = new AndoBridge({
    store,
    getApiKey: async () => "ando_key",
    getSdk: () => sdk,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => Date.parse("2026-12-17T20:00:00Z"),
    fetchImpl: async (url, init) => {
      if (init?.method === "GET") {
        return new Response(
          JSON.stringify({
            id: "msg_1",
            conversation_id: "conv_dm",
            author_workspace_membership_id: "mem_owner",
            author_name: "Hemanth",
            content: "Check status please",
            created_at: "2026-12-17T19:59:50Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      posted.push({
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        key: new Headers(init?.headers).get("idempotency-key"),
      });
      return new Response(JSON.stringify({ id: "msg_out_1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  await bridge.handleRealtimeEvent(
    {
      envelopeId: "env_1",
      deliveryContext: { wake_reason: "direct_message" },
      payload: {
        id: "evt_owner_dm",
        type: "message.created",
        related: { conversation_id: "conv_dm", message_id: "msg_1", thread_root_message_id: null },
        data: { object: { id: "msg_1", conversation_id: "conv_dm", author_workspace_membership_id: "mem_owner" } },
      },
    },
    new AbortController().signal,
  );

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]!.visibility, "hidden");
  assert.equal(spawned[0]!.permissionMode, "auto");
  assert.deepEqual(spawned[0]!.environment, {
    type: "provider",
    environmentProviderId: "sandbox-daytona-personal",
    inputs: null,
  });

  await bridge.handleThreadSettled({
    outcome: "completed",
    thread: { id: "thr_1" } as PluginThreadSettledEvent["thread"],
    lastAssistantText: "All checks green!",
  });
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.body.markdown_content, "All checks green!");
  assert.equal(posted[0]!.key, "bb-ando:reply:evt_owner_dm");
});

test("teammate mention goes to Approval Queue, supports approve with owner addendum, and stages channel reply as Outbox draft", async () => {
  const store = createStore();
  store.savePreferences({ integrations: { projects: true, projectsGroupId: null, pushNotifications: false } });
  const { sdk, spawned } = makeMockSdk({ withSandbox: true, suggestProjectId: "proj_monorepo" });

  const bridge = new AndoBridge({
    store,
    getApiKey: async () => "ando_key",
    getSdk: () => sdk,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => Date.parse("2026-12-17T20:00:00Z"),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          id: "msg_team",
          conversation_id: "conv_edge",
          conversation_name: "#f-edge",
          author_workspace_membership_id: "mem_teammate",
          author_name: "Alex",
          content: "@Hemanth BB can you check why the edge worker retries failed in monorepo?",
          created_at: "2026-12-17T19:59:55Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  await bridge.handleRealtimeEvent(
    {
      envelopeId: "env_team",
      deliveryContext: { wake_reason: "direct_mention" },
      payload: {
        id: "evt_team_1",
        type: "message.created",
        related: { conversation_id: "conv_edge", message_id: "msg_team", thread_root_message_id: null },
        data: { object: { id: "msg_team", conversation_id: "conv_edge", author_workspace_membership_id: "mem_teammate" } },
      },
    },
    new AbortController().signal,
  );

  // Must NOT auto-spawn for teammate!
  assert.equal(spawned.length, 0);
  const queued = store.listApprovalQueue({ status: "pending" });
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.suggestedProjectId, "proj_monorepo");

  // Approve with an owner addendum -> spawns in monorepo Sandbox!
  const approved = await bridge.approveQueueItem({
    id: "evt_team_1",
    addendum: "Only check the staging branch and keep the reply to 2 lines.",
  });
  assert.equal(approved.bbThreadId, "thr_1");
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]!.projectId, "proj_monorepo");
  assert.deepEqual(spawned[0]!.environment, {
    type: "provider",
    environmentProviderId: "sandbox-daytona",
    inputs: null,
  });
  assert.match(String(spawned[0]!.prompt), /Owner approval addendum/);
  assert.match(String(spawned[0]!.prompt), /Only check the staging branch/);

  // Team channel settled reply goes to Outbox Draft (not posted directly!).
  await bridge.handleThreadSettled({
    outcome: "completed",
    thread: { id: "thr_1" } as PluginThreadSettledEvent["thread"],
    lastAssistantText: "Found the backoff bug in staging.",
  });
  const drafts = store.listOutbox({ status: "draft" });
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.draftText, "Found the backoff bug in staging.");
});

test("fail-closed: when no Sandbox provider is available, even owner message stages in Approval Queue instead of running locally", async () => {
  const store = createStore();
  const { sdk, spawned } = makeMockSdk({ withSandbox: false });

  const bridge = new AndoBridge({
    store,
    getApiKey: async () => "ando_key",
    getSdk: () => sdk,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => Date.parse("2026-12-17T20:00:00Z"),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          id: "msg_nosb",
          conversation_id: "conv_dm",
          author_workspace_membership_id: "mem_owner",
          author_name: "Hemanth",
          content: "Run something",
          created_at: "2026-12-17T19:59:55Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  await bridge.handleRealtimeEvent(
    {
      envelopeId: "env_nosb",
      deliveryContext: { wake_reason: "direct_message" },
      payload: {
        id: "evt_nosb",
        type: "message.created",
        related: { conversation_id: "conv_dm", message_id: "msg_nosb", thread_root_message_id: null },
        data: { object: { id: "msg_nosb", conversation_id: "conv_dm", author_workspace_membership_id: "mem_owner" } },
      },
    },
    new AbortController().signal,
  );

  assert.equal(spawned.length, 0);
  const queued = store.listApprovalQueue({ status: "pending" });
  assert.equal(queued.length, 1);
  assert.match(queued[0]!.reason, /No Sandbox provider/i);
});

test("attachQueueItemToThread ties an existing BB thread in manual-pull mode without spawning a sandbox", async () => {
  const store = createStore();
  const { sdk, spawned, sent } = makeMockSdk({ withSandbox: true });
  store.enqueueApproval({
    id: "evt_attach",
    eventType: "message.created",
    wakeReason: "direct_mention",
    conversationId: "conv_prod",
    conversationName: "#f-product",
    messageId: "msg_p1",
    threadRootMessageId: "msg_p1",
    authorId: "mem_teammate",
    authorName: "Alex",
    content: "Any update on the pricing change?",
    reason: "Awaiting approval",
    suggestedProjectId: null,
    suggestedProjectName: null,
    suggestedReason: null,
  });

  const bridge = new AndoBridge({
    store,
    getApiKey: async () => "ando_key",
    getSdk: () => sdk,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const res = await bridge.attachQueueItemToThread({
    id: "evt_attach",
    bbThreadId: "thr_existing_local",
    addendum: "Summarize what we changed on this branch.",
    sendMessageNow: true,
  });

  assert.equal(spawned.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.threadId, "thr_existing_local");
  assert.equal(res.link.linkMode, "attached");
  assert.equal(res.link.syncMode, "manual-pull");
});

test("partial updatePreferences patches preserve unrelated fields and sibling integrations", () => {
  const store = createStore();
  store.savePreferences(
    preferencesPatchSchema.parse({
      providerId: "codex",
      model: "gpt-6.3-astra",
      reasoningLevel: "medium",
      defaultProjectId: "proj_monorepo",
    }),
  );

  const toggleProjectsPatch = preferencesPatchSchema.parse({
    integrations: { projects: true },
  });
  assert.deepEqual(toggleProjectsPatch, { integrations: { projects: true } });

  const afterProjects = store.savePreferences(toggleProjectsPatch);
  assert.equal(afterProjects.integrations.projects, true);
  assert.equal(afterProjects.integrations.pushNotifications, false);
  assert.equal(afterProjects.providerId, "codex");
  assert.equal(afterProjects.model, "gpt-6.3-astra");
  assert.equal(afterProjects.defaultProjectId, "proj_monorepo");

  const afterGroup = store.savePreferences(
    preferencesPatchSchema.parse({
      integrations: { projectsGroupId: "grp_work" },
    }),
  );
  assert.equal(afterGroup.integrations.projects, true);
  assert.equal(afterGroup.integrations.projectsGroupId, "grp_work");
  assert.equal(afterGroup.defaultProjectId, "proj_monorepo");

  const afterFallbackSwitch = store.savePreferences(
    preferencesPatchSchema.parse({
      defaultProjectId: "proj_other",
    }),
  );
  assert.equal(afterFallbackSwitch.defaultProjectId, "proj_other");
  assert.equal(afterFallbackSwitch.integrations.projects, true);
  assert.equal(afterFallbackSwitch.integrations.projectsGroupId, "grp_work");
  assert.equal(afterFallbackSwitch.providerId, "codex");
});

test("Jev-first routing auto-runs high-confidence multi-topic messages and pauses ambiguous ones with top-3 picks", async () => {
  const store = createStore();
  store.savePreferences({ integrations: { projects: true } });

  // Case 1: High-confidence Jev match in #f-product routes straight to site Sandbox.
  const highSdk = makeMockSdk({
    withSandbox: true,
    suggestResponse: {
      suggestion: {
        id: "proj_site",
        name: "site",
        repository: "goldsky-io/website",
        summary: "Goldsky website",
        probability: 0.96,
      },
      alternatives: [
        { id: "proj_monorepo", name: "monorepo", repository: "goldsky-io/goldsky", summary: "Core app", probability: 0.03 },
      ],
      noProject: null,
      confidence: 0.96,
      autoApply: true,
    },
  });

  const highBridge = new AndoBridge({
    store,
    getApiKey: async () => "ando_key",
    getSdk: () => highSdk.sdk,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => Date.parse("2026-12-17T20:00:00Z"),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          id: "msg_site",
          conversation_id: "conv_product",
          conversation_name: "#f-product",
          author_workspace_membership_id: "mem_owner",
          author_name: "Hemanth",
          content: "Update the pricing copy on goldsky.io website",
          created_at: "2026-12-17T19:59:55Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  await highBridge.handleRealtimeEvent(
    {
      envelopeId: "env_high",
      deliveryContext: { wake_reason: "direct_mention" },
      payload: {
        id: "evt_high",
        type: "message.created",
        related: { conversation_id: "conv_product", message_id: "msg_site", thread_root_message_id: "msg_site" },
        data: { object: { id: "msg_site", conversation_id: "conv_product", author_workspace_membership_id: "mem_owner" } },
      },
    },
    new AbortController().signal,
  );

  assert.equal(highSdk.spawned.length, 1);
  assert.equal(highSdk.spawned[0]!.projectId, "proj_site");
  const suggestCall = highSdk.rpcCalls.find((c) => c.method === "suggestProject");
  assert.match(String((suggestCall?.input as { prompt?: string })?.prompt), /#f-product/);

  // Case 2: Ambiguous Jev result (autoApply=false) without channel hint pauses in Approval Queue with top picks.
  const ambigSdk = makeMockSdk({
    withSandbox: true,
    suggestResponse: {
      suggestion: {
        id: "proj_site",
        name: "site",
        repository: "goldsky-io/website",
        summary: "Goldsky website",
        probability: 0.44,
      },
      alternatives: [
        { id: "proj_monorepo", name: "monorepo", repository: "goldsky-io/goldsky", summary: "Core app", probability: 0.35 },
        { id: "proj_gtm", name: "gtm", repository: "goldsky-io/gtm-monorepo", summary: "GTM tools", probability: 0.18 },
      ],
      noProject: null,
      confidence: 0.44,
      autoApply: false,
    },
  });

  const ambigBridge = new AndoBridge({
    store,
    getApiKey: async () => "ando_key",
    getSdk: () => ambigSdk.sdk,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => Date.parse("2026-12-17T20:00:00Z"),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          id: "msg_ambig",
          conversation_id: "conv_product",
          conversation_name: "#f-product",
          author_workspace_membership_id: "mem_owner",
          author_name: "Hemanth",
          content: "Can we update the launch flow for enterprise?",
          created_at: "2026-12-17T19:59:55Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  await ambigBridge.handleRealtimeEvent(
    {
      envelopeId: "env_ambig",
      deliveryContext: { wake_reason: "direct_mention" },
      payload: {
        id: "evt_ambig",
        type: "message.created",
        related: { conversation_id: "conv_product", message_id: "msg_ambig", thread_root_message_id: "msg_ambig" },
        data: { object: { id: "msg_ambig", conversation_id: "conv_product", author_workspace_membership_id: "mem_owner" } },
      },
    },
    new AbortController().signal,
  );

  assert.equal(ambigSdk.spawned.length, 0);
  const queued = store.listApprovalQueue({ status: "pending" });
  assert.equal(queued.length, 1);
  assert.match(queued[0]!.reason, /Ambiguous target repository/i);
  assert.deepEqual(
    queued[0]!.suggestedCandidates.map((c) => c.id),
    ["proj_site", "proj_monorepo", "proj_gtm"],
  );
});

test("channel rules support hint fallback on ambiguity, fixed pin bypassing Jev, and ignore for all senders", async () => {
  const store = createStore();
  store.savePreferences({ integrations: { projects: true } });

  // 1) Hint rule on #f-edge falls back to monorepo when Jev is ambiguous.
  store.upsertChannelRoute({
    conversationId: "conv_edge",
    conversationName: "#f-edge",
    projectId: "proj_monorepo",
    projectMode: "hint",
    sandboxProviderId: null,
    inboundMode: "inherit",
    outboundMode: "inherit",
  });

  // 2) Fixed rule pins to proj_gtm without needing Jev.
  store.upsertChannelRoute({
    conversationId: "conv_gtm",
    conversationName: "#gtm",
    projectId: "proj_gtm",
    projectMode: "fixed",
    sandboxProviderId: null,
    inboundMode: "inherit",
    outboundMode: "inherit",
  });

  // 3) Ignore rule skips even owner mentions in #ando-feedback.
  store.upsertChannelRoute({
    conversationId: "conv_bridge",
    conversationName: "#ando-feedback",
    projectId: null,
    projectMode: "hint",
    sandboxProviderId: null,
    inboundMode: "ignore",
    outboundMode: "inherit",
  });

  const { sdk, spawned, rpcCalls } = makeMockSdk({
    withSandbox: true,
    suggestResponse: {
      suggestion: { id: "proj_site", name: "site", repository: null, summary: "site", probability: 0.4 },
      alternatives: [],
      noProject: null,
      confidence: 0.4,
      autoApply: false,
    },
  });

  const bridge = new AndoBridge({
    store,
    getApiKey: async () => "ando_key",
    getSdk: () => sdk,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => Date.parse("2026-12-17T20:00:00Z"),
    fetchImpl: async (url) => {
      const u = String(url);
      const convId = u.includes("msg_edge")
        ? "conv_edge"
        : u.includes("msg_gtm")
          ? "conv_gtm"
          : "conv_bridge";
      return new Response(
        JSON.stringify({
          id: u.split("/").pop(),
          conversation_id: convId,
          author_workspace_membership_id: "mem_owner",
          author_name: "Hemanth",
          content: "Please check this issue right away",
          created_at: "2026-12-17T19:59:55Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  // Ignore bridge channel
  await bridge.handleRealtimeEvent(
    {
      envelopeId: "env_ig",
      deliveryContext: { wake_reason: "direct_mention" },
      payload: {
        id: "evt_ig",
        type: "message.created",
        related: { conversation_id: "conv_bridge", message_id: "msg_bridge", thread_root_message_id: null },
        data: { object: { id: "msg_bridge", conversation_id: "conv_bridge", author_workspace_membership_id: "mem_owner" } },
      },
    },
    new AbortController().signal,
  );
  assert.equal(spawned.length, 0);

  // Fixed channel bypasses Jev
  await bridge.handleRealtimeEvent(
    {
      envelopeId: "env_fix",
      deliveryContext: { wake_reason: "direct_mention" },
      payload: {
        id: "evt_fix",
        type: "message.created",
        related: { conversation_id: "conv_gtm", message_id: "msg_gtm", thread_root_message_id: "msg_gtm" },
        data: { object: { id: "msg_gtm", conversation_id: "conv_gtm", author_workspace_membership_id: "mem_owner" } },
      },
    },
    new AbortController().signal,
  );
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]!.projectId, "proj_gtm");
  assert.equal(rpcCalls.filter((c) => c.method === "suggestProject").length, 0);

  // Hint channel tries Jev first; since Jev is ambiguous, falls back to monorepo
  await bridge.handleRealtimeEvent(
    {
      envelopeId: "env_hint",
      deliveryContext: { wake_reason: "direct_mention" },
      payload: {
        id: "evt_hint",
        type: "message.created",
        related: { conversation_id: "conv_edge", message_id: "msg_edge", thread_root_message_id: "msg_edge" },
        data: { object: { id: "msg_edge", conversation_id: "conv_edge", author_workspace_membership_id: "mem_owner" } },
      },
    },
    new AbortController().signal,
  );
  assert.equal(spawned.length, 2);
  assert.equal(spawned[1]!.projectId, "proj_monorepo");
  assert.equal(rpcCalls.filter((c) => c.method === "suggestProject").length, 1);
});
