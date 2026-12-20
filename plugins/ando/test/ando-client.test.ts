import assert from "node:assert/strict";
import test from "node:test";
import {
  callMcpTool,
  extractPasscode,
  listConversationsMcp,
  parseMcpResponseBody,
  parseRedemptionPayload,
  preflightNetwork,
  redeemInvite,
  verifyAndoIdentity,
} from "../server/ando-client.js";

test("extractPasscode handles raw passcode and invite URLs", () => {
  assert.equal(extractPasscode("zaf8zb4rpt"), "zaf8zb4rpt");
  assert.equal(extractPasscode("https://agents.ando.so/invite/zaf8zb4rpt"), "zaf8zb4rpt");
  assert.equal(extractPasscode("  https://agents.ando.so/invite/abc_123-XYZ?foo=1  "), "abc_123-XYZ");
  assert.throws(() => extractPasscode("https://example.com/nope"));
});

test("preflightNetwork passes only on 401 with Bearer challenge", async () => {
  const ok = await preflightNetwork({
    fetchImpl: async () =>
      new Response('{"error":"invalid_token"}', {
        status: 401,
        headers: { "www-authenticate": 'Bearer realm="OAuth"' },
      }),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.mcpStatus, 401);

  const badStatus = await preflightNetwork({
    fetchImpl: async () => new Response("ok", { status: 200 }),
  });
  assert.equal(badStatus.ok, false);

  const missingHeader = await preflightNetwork({
    fetchImpl: async () => new Response("unauth", { status: 401 }),
  });
  assert.equal(missingHeader.ok, false);
});

test("parseMcpResponseBody handles plain JSON and SSE frames", () => {
  const json = parseMcpResponseBody(
    "application/json",
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
  );
  assert.deepEqual(json.result, { ok: true });

  const sse = parseMcpResponseBody(
    "text/event-stream",
    'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"ok\\":true}"}]}}\n\n',
  );
  assert.ok(sse.result);
});

test("redeemInvite and parseRedemptionPayload extract api_key and identity", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  const result = await redeemInvite({
    passcodeOrUrl: "https://agents.ando.so/invite/testcode99",
    name: "Hemanth BB",
    harness: "custom",
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          contract_version: "1",
          api_key: "ando_secret_key_123",
          mcp_url: "https://mcp.ando.so/mcp",
          workspace_id: "ws_1",
          workspace_name: "Acme",
          agent_membership_id: "mem_agent_1",
          connected_by_membership_id: "mem_human_1",
          connected_by_name: "Hemanth",
          display_name: "Hemanth BB",
          chats: [{ id: "conv_1" }],
          next_steps: ["verify", "introduce"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  assert.deepEqual(capturedBody, {
    passcode: "testcode99",
    name: "Hemanth BB",
    harness: "custom",
  });
  assert.equal(result.apiKey, "ando_secret_key_123");
  assert.equal(result.identity.displayName, "Hemanth BB");
  assert.equal(result.identity.workspaceId, "ws_1");
  assert.equal(result.identity.agentMembershipId, "mem_agent_1");
  assert.equal(result.identity.nextSteps.length, 2);

  assert.throws(() => parseRedemptionPayload({ workspace_id: "ws_1" }));
});

test("callMcpTool parses text JSON content and verifyAndoIdentity checks mismatches", async () => {
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                workspace_id: "ws_1",
                workspace_name: "Acme",
                joined_as: { workspace_membership_id: "mem_agent_1", display_name: "Hemanth BB" },
              }),
            },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const toolRes = await callMcpTool({
    apiKey: "k",
    name: "get_workspace_overview",
    fetchImpl,
  });
  assert.equal(toolRes.isError, false);
  assert.equal((toolRes.parsed as Record<string, unknown>).workspace_id, "ws_1");

  const okVerify = await verifyAndoIdentity({
    apiKey: "k",
    expected: { workspaceId: "ws_1", agentMembershipId: "mem_agent_1" },
    fetchImpl,
  });
  assert.equal(okVerify.ok, true);
  assert.equal(okVerify.displayName, "Hemanth BB");

  const badVerify = await verifyAndoIdentity({
    apiKey: "k",
    expected: { workspaceId: "ws_other", agentMembershipId: "mem_agent_1" },
    fetchImpl,
  });
  assert.equal(badVerify.ok, false);
});

test("listConversationsMcp returns human-readable channel and DM names sorted with channels first", async () => {
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                items: [
                  {
                    conversation_id: "dm_1",
                    name: "Hemanth",
                    kind: "direct_message",
                    joined: true,
                    is_bridge: false,
                    archived: false,
                  },
                  {
                    conversation_id: "ch_prod",
                    name: "f-product",
                    kind: "channel",
                    joined: false,
                    is_bridge: false,
                    archived: false,
                  },
                  {
                    conversation_id: "ch_bridge",
                    name: "ando-feedback",
                    kind: "channel",
                    joined: false,
                    is_bridge: true,
                    archived: false,
                  },
                  {
                    conversation_id: "ch_old",
                    name: "archived-room",
                    kind: "channel",
                    archived: true,
                  },
                ],
              }),
            },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const chats = await listConversationsMcp({ apiKey: "k", fetchImpl });
  assert.deepEqual(
    chats.map((c) => ({ id: c.id, name: c.name, isBridge: c.isBridge })),
    [
      { id: "ch_bridge", name: "#ando-feedback", isBridge: true },
      { id: "ch_prod", name: "#f-product", isBridge: false },
      { id: "dm_1", name: "DM · Hemanth", isBridge: false },
    ],
  );
});
