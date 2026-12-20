import type { AndoIdentity } from "../contract.js";

export const DEFAULT_CONNECT_URL = "https://agents.ando.so/connect";
export const DEFAULT_MCP_URL = "https://mcp.ando.so/mcp";
export const DEFAULT_API_BASE_URL = "https://api.ando.so/v1";

export type FetchLike = typeof fetch;

export interface AndoPreflightResult {
  ok: boolean;
  mcpStatus: number | null;
  wwwAuthenticate: string | null;
  error: string | null;
}

export interface AndoRedemptionResult {
  apiKey: string;
  identity: AndoIdentity;
}

export interface AndoMessageDetail {
  id: string;
  conversationId: string;
  conversationName: string | null;
  authorWorkspaceMembershipId: string | null;
  authorName: string | null;
  content: string;
  threadRootId: string | null;
  createdAt: string | null;
  raw: Record<string, unknown>;
}

export interface AndoRealtimeTicket {
  url: string;
  connectionId: string | null;
  resumeCursor: string;
  effectiveWakePolicy: string | null;
  heartbeatIntervalSeconds: number | null;
}

export function extractPasscode(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Passcode or invitation URL is empty.");
  }
  const inviteMatch = trimmed.match(/\/invite\/([A-Za-z0-9_-]+)/);
  if (inviteMatch?.[1]) {
    return inviteMatch[1];
  }
  if (/^https?:\/\//i.test(trimmed)) {
    throw new Error("URL does not look like an Ando invitation link (/invite/<passcode>).");
  }
  return trimmed;
}

export async function preflightNetwork(options?: {
  mcpUrl?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}): Promise<AndoPreflightResult> {
  const mcpUrl = options?.mcpUrl ?? DEFAULT_MCP_URL;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 10_000;

  let res: Response;
  try {
    res = await fetchImpl(mcpUrl, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "bb-plugin-ando", version: "0.1.0" },
        },
      }),
    });
  } catch (error) {
    return {
      ok: false,
      mcpStatus: null,
      wwwAuthenticate: null,
      error: `Network error reaching ${mcpUrl}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const wwwAuth = res.headers.get("www-authenticate");
  if (res.status === 401 && wwwAuth && /bearer/i.test(wwwAuth)) {
    return { ok: true, mcpStatus: res.status, wwwAuthenticate: wwwAuth, error: null };
  }

  return {
    ok: false,
    mcpStatus: res.status,
    wwwAuthenticate: wwwAuth,
    error: `Unexpected preflight response from ${mcpUrl}: HTTP ${res.status} (expected 401 with WWW-Authenticate Bearer challenge).`,
  };
}

export function parseRedemptionPayload(
  raw: unknown,
  options?: { apiBaseUrl?: string; fallbackMcpUrl?: string },
): AndoRedemptionResult {
  if (!raw || typeof raw !== "object") {
    throw new Error("Ando connect response is not a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  const apiKey = typeof obj.api_key === "string" ? obj.api_key.trim() : "";
  if (!apiKey) {
    throw new Error("Ando connect response did not include api_key.");
  }
  const workspaceId = typeof obj.workspace_id === "string" ? obj.workspace_id : "";
  const agentMembershipId =
    typeof obj.agent_membership_id === "string" ? obj.agent_membership_id : "";
  if (!workspaceId || !agentMembershipId) {
    throw new Error("Ando connect response is missing workspace_id or agent_membership_id.");
  }

  const mcpUrl =
    typeof obj.mcp_url === "string" && obj.mcp_url.trim()
      ? obj.mcp_url.trim()
      : (options?.fallbackMcpUrl ?? DEFAULT_MCP_URL);

  const chatsSource = Array.isArray(obj.chats)
    ? obj.chats
    : Array.isArray(obj.conversations)
      ? obj.conversations
      : [];

  const chats = chatsSource.filter(
    (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object",
  );

  const publicChannels = Array.isArray(obj.public_channels)
    ? obj.public_channels.filter(
        (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object",
      )
    : [];

  const nextSteps = Array.isArray(obj.next_steps) ? obj.next_steps : [];

  const identity: AndoIdentity = {
    contractVersion: typeof obj.contract_version === "string" ? obj.contract_version : null,
    mcpUrl,
    apiBaseUrl: options?.apiBaseUrl ?? DEFAULT_API_BASE_URL,
    workspaceId,
    workspaceName: typeof obj.workspace_name === "string" ? obj.workspace_name : null,
    agentMembershipId,
    connectedByMembershipId:
      typeof obj.connected_by_membership_id === "string" ? obj.connected_by_membership_id : null,
    connectedByName: typeof obj.connected_by_name === "string" ? obj.connected_by_name : null,
    displayName: typeof obj.display_name === "string" ? obj.display_name : "Ando Agent",
    connectedAt: new Date().toISOString(),
    verifiedAt: null,
    chats,
    publicChannels,
    nextSteps,
  };

  return { apiKey, identity };
}

export async function redeemInvite(options: {
  passcodeOrUrl: string;
  name?: string;
  harness?: string;
  connectUrl?: string;
  mcpUrl?: string;
  apiBaseUrl?: string;
  fetchImpl?: FetchLike;
}): Promise<AndoRedemptionResult> {
  const passcode = extractPasscode(options.passcodeOrUrl);
  const connectUrl = options.connectUrl ?? DEFAULT_CONNECT_URL;
  const fetchImpl = options.fetchImpl ?? fetch;

  const body: Record<string, string> = { passcode };
  if (options.name?.trim()) body.name = options.name.trim();
  if (options.harness?.trim()) body.harness = options.harness.trim();

  const res = await fetchImpl(connectUrl, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Ando invite redemption failed (HTTP ${res.status}): ${text.slice(0, 400)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Ando invite redemption returned non-JSON response.");
  }

  return parseRedemptionPayload(parsed, {
    apiBaseUrl: options.apiBaseUrl,
    fallbackMcpUrl: options.mcpUrl,
  });
}

export function parseMcpResponseBody(contentType: string, bodyText: string): Record<string, unknown> {
  const trimmed = bodyText.trim();
  if (!trimmed) {
    throw new Error("Ando MCP returned an empty response body.");
  }

  if (contentType.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const chunk = line.slice(5).trim();
        if (chunk && chunk !== "[DONE]") dataLines.push(chunk);
      }
    }
    if (dataLines.length === 0) {
      throw new Error("Ando MCP SSE stream did not contain a data frame.");
    }
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(dataLines[i]) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && ("result" in parsed || "error" in parsed)) {
          return parsed;
        }
      } catch {
        // Keep scanning for a complete JSON-RPC message.
      }
    }
    return JSON.parse(dataLines[dataLines.length - 1]) as Record<string, unknown>;
  }

  return JSON.parse(trimmed) as Record<string, unknown>;
}

export async function callMcp(options: {
  apiKey: string;
  mcpUrl?: string;
  method: string;
  params?: Record<string, unknown>;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<unknown> {
  const mcpUrl = options.mcpUrl ?? DEFAULT_MCP_URL;
  const fetchImpl = options.fetchImpl ?? fetch;

  const res = await fetchImpl(mcpUrl, {
    method: "POST",
    signal: options.signal ?? AbortSignal.timeout(30_000),
    headers: {
      authorization: `Bearer ${options.apiKey}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: options.method,
      ...(options.params !== undefined ? { params: options.params } : {}),
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Ando MCP ${options.method} failed (HTTP ${res.status}): ${text.slice(0, 400)}`);
  }

  const envelope = parseMcpResponseBody(res.headers.get("content-type") ?? "", text);
  if (envelope.error && typeof envelope.error === "object") {
    const err = envelope.error as Record<string, unknown>;
    throw new Error(
      `Ando MCP error (${String(err.code ?? "unknown")}): ${String(err.message ?? JSON.stringify(err))}`,
    );
  }
  return envelope.result;
}

export async function callMcpTool(options: {
  apiKey: string;
  mcpUrl?: string;
  name: string;
  arguments?: Record<string, unknown>;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<{ raw: unknown; parsed: unknown; isError: boolean }> {
  const raw = await callMcp({
    apiKey: options.apiKey,
    mcpUrl: options.mcpUrl,
    method: "tools/call",
    params: {
      name: options.name,
      arguments: options.arguments ?? {},
    },
    signal: options.signal,
    fetchImpl: options.fetchImpl,
  });

  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    const isError = rec.isError === true;
    if (rec.structuredContent !== undefined) {
      return { raw, parsed: rec.structuredContent, isError };
    }
    if (Array.isArray(rec.content)) {
      const textParts = rec.content
        .filter(
          (item): item is { type: string; text: string } =>
            Boolean(item) &&
            typeof item === "object" &&
            (item as Record<string, unknown>).type === "text" &&
            typeof (item as Record<string, unknown>).text === "string",
        )
        .map((item) => item.text);
      const joined = textParts.join("\n").trim();
      if (joined) {
        try {
          return { raw, parsed: JSON.parse(joined), isError };
        } catch {
          return { raw, parsed: joined, isError };
        }
      }
    }
  }
  return { raw, parsed: raw, isError: false };
}

export async function listMcpTools(options: {
  apiKey: string;
  mcpUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
  const result = await callMcp({
    apiKey: options.apiKey,
    mcpUrl: options.mcpUrl,
    method: "tools/list",
    params: {},
    signal: options.signal,
    fetchImpl: options.fetchImpl,
  });
  if (result && typeof result === "object" && Array.isArray((result as Record<string, unknown>).tools)) {
    return (result as { tools: Array<{ name: string; description?: string; inputSchema?: unknown }> }).tools;
  }
  return [];
}

export async function verifyAndoIdentity(options: {
  apiKey: string;
  mcpUrl?: string;
  expected?: Pick<AndoIdentity, "workspaceId" | "agentMembershipId"> | null;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<{
  ok: boolean;
  toolUsed: string;
  data: Record<string, unknown>;
  workspaceId: string | null;
  agentMembershipId: string | null;
  displayName: string | null;
  workspaceName: string | null;
  detail: string | null;
}> {
  let toolUsed = "get_workspace_overview";
  let result: { raw: unknown; parsed: unknown; isError: boolean };
  try {
    result = await callMcpTool({
      apiKey: options.apiKey,
      mcpUrl: options.mcpUrl,
      name: "get_workspace_overview",
      arguments: {},
      signal: options.signal,
      fetchImpl: options.fetchImpl,
    });
    if (result.isError) {
      throw new Error("get_workspace_overview returned error");
    }
  } catch {
    toolUsed = "get_current_identity";
    result = await callMcpTool({
      apiKey: options.apiKey,
      mcpUrl: options.mcpUrl,
      name: "get_current_identity",
      arguments: {},
      signal: options.signal,
      fetchImpl: options.fetchImpl,
    });
  }

  const data =
    result.parsed && typeof result.parsed === "object"
      ? (result.parsed as Record<string, unknown>)
      : { text: String(result.parsed ?? "") };

  const joinedAs =
    data.joined_as && typeof data.joined_as === "object"
      ? (data.joined_as as Record<string, unknown>)
      : null;
  const workspace =
    data.workspace && typeof data.workspace === "object"
      ? (data.workspace as Record<string, unknown>)
      : null;
  const identityObj =
    data.identity && typeof data.identity === "object"
      ? (data.identity as Record<string, unknown>)
      : null;

  const workspaceId = firstString(
    data.workspace_id,
    workspace?.id,
    identityObj?.workspace_id,
  );
  const agentMembershipId = firstString(
    data.agent_membership_id,
    data.workspace_membership_id,
    data.membership_id,
    joinedAs?.workspace_membership_id,
    joinedAs?.membership_id,
    joinedAs?.id,
    identityObj?.workspace_membership_id,
    identityObj?.membership_id,
    identityObj?.id,
  );
  const displayName = firstString(
    data.display_name,
    data.name,
    joinedAs?.display_name,
    joinedAs?.name,
    identityObj?.display_name,
    identityObj?.name,
  );
  const workspaceName = firstString(
    data.workspace_name,
    workspace?.name,
    identityObj?.workspace_name,
  );

  if (result.isError) {
    return {
      ok: false,
      toolUsed,
      data,
      workspaceId,
      agentMembershipId,
      displayName,
      workspaceName,
      detail: `MCP ${toolUsed} returned an error.`,
    };
  }

  if (options.expected) {
    if (workspaceId && workspaceId !== options.expected.workspaceId) {
      return {
        ok: false,
        toolUsed,
        data,
        workspaceId,
        agentMembershipId,
        displayName,
        workspaceName,
        detail: `Workspace mismatch: expected ${options.expected.workspaceId}, got ${workspaceId}.`,
      };
    }
    if (agentMembershipId && agentMembershipId !== options.expected.agentMembershipId) {
      return {
        ok: false,
        toolUsed,
        data,
        workspaceId,
        agentMembershipId,
        displayName,
        workspaceName,
        detail: `Membership mismatch: expected ${options.expected.agentMembershipId}, got ${agentMembershipId}.`,
      };
    }
  }

  return {
    ok: true,
    toolUsed,
    data,
    workspaceId,
    agentMembershipId,
    displayName,
    workspaceName,
    detail: null,
  };
}

export async function openRealtimeConnection(options: {
  apiKey: string;
  apiBaseUrl?: string;
  resumeCursor?: string | null;
  events?: string[];
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<{
  status: number;
  retryAfterSeconds: number | null;
  ticket: AndoRealtimeTicket | null;
  errorCode: string;
  errorMessage: string;
}> {
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const events = options.events ?? ["message.created", "message.updated", "message.reaction.created"];

  const body: Record<string, unknown> = {
    subscriptions: [
      {
        target: "self",
        delivery: "messages",
        events,
      },
    ],
  };
  if (options.resumeCursor) {
    body.resume_from = { cursor: options.resumeCursor };
  }

  const res = await fetchImpl(`${apiBaseUrl}/realtime/connections`, {
    method: "POST",
    signal: options.signal ?? AbortSignal.timeout(15_000),
    headers: {
      "x-api-key": options.apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const retryHeader = res.headers.get("retry-after");
  const retryNum = retryHeader ? Number(retryHeader) : NaN;
  const retryAfterSeconds = Number.isFinite(retryNum) && retryNum > 0 ? retryNum : null;

  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const details = extractErrorDetails(parsed ?? { error: text.slice(0, 300) });
    return {
      status: res.status,
      retryAfterSeconds,
      ticket: null,
      errorCode: details.code,
      errorMessage: details.message || text.slice(0, 300),
    };
  }

  const rec = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const url = typeof rec.url === "string" ? rec.url : "";
  const resumeCursor = typeof rec.resume_cursor === "string" ? rec.resume_cursor : "";
  if (!url || !resumeCursor) {
    throw new Error("Ando realtime connection response was missing url or resume_cursor.");
  }

  return {
    status: res.status,
    retryAfterSeconds,
    ticket: {
      url,
      connectionId: typeof rec.connection_id === "string" ? rec.connection_id : null,
      resumeCursor,
      effectiveWakePolicy:
        typeof rec.effective_wake_policy === "string" ? rec.effective_wake_policy : null,
      heartbeatIntervalSeconds:
        typeof rec.heartbeat_interval_seconds === "number" ? rec.heartbeat_interval_seconds : null,
    },
    errorCode: "",
    errorMessage: "",
  };
}

export async function fetchMessage(options: {
  apiKey: string;
  apiBaseUrl?: string;
  messageId: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<AndoMessageDetail> {
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  const res = await fetchImpl(
    `${apiBaseUrl}/conversation-messages/${encodeURIComponent(options.messageId)}`,
    {
      method: "GET",
      signal: options.signal ?? AbortSignal.timeout(15_000),
      headers: { "x-api-key": options.apiKey },
    },
  );
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Fetch Ando message ${options.messageId} failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  const raw = JSON.parse(text) as Record<string, unknown>;
  const inner =
    raw.data && typeof raw.data === "object" ? (raw.data as Record<string, unknown>) : raw;

  return {
    id: firstString(inner.id, raw.id) ?? options.messageId,
    conversationId: firstString(inner.conversation_id, raw.conversation_id) ?? "",
    conversationName: firstString(inner.conversation_name, raw.conversation_name),
    authorWorkspaceMembershipId: firstString(
      inner.author_workspace_membership_id,
      inner.authorWorkspaceMembershipId,
      raw.author_workspace_membership_id,
      raw.authorWorkspaceMembershipId,
    ),
    authorName: firstString(inner.author_name, raw.author_name),
    content: firstString(inner.content, inner.markdown_content, raw.content, raw.markdown_content) ?? "",
    threadRootId: firstString(
      inner.thread_root_id,
      inner.thread_root_message_id,
      raw.thread_root_id,
      raw.thread_root_message_id,
    ),
    createdAt: firstString(inner.created_at, raw.created_at),
    raw,
  };
}

export async function postMessage(options: {
  apiKey: string;
  apiBaseUrl?: string;
  conversationId: string;
  markdownContent: string;
  threadRootId?: string | null;
  repliedToMessageId?: string | null;
  idempotencyKey?: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<{ messageId: string | null; raw: Record<string, unknown> }> {
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  const body: Record<string, unknown> = {
    markdown_content: options.markdownContent,
  };
  if (options.threadRootId) {
    body.thread_root_id = options.threadRootId;
  }
  if (options.repliedToMessageId && options.repliedToMessageId !== options.threadRootId) {
    body.replied_to_message_id = options.repliedToMessageId;
  }

  const headers: Record<string, string> = {
    "x-api-key": options.apiKey,
    "content-type": "application/json",
  };
  if (options.idempotencyKey) {
    headers["idempotency-key"] = options.idempotencyKey;
  }

  const res = await fetchImpl(
    `${apiBaseUrl}/conversations/${encodeURIComponent(options.conversationId)}/messages`,
    {
      method: "POST",
      signal: options.signal ?? AbortSignal.timeout(20_000),
      headers,
      body: JSON.stringify(body),
    },
  );

  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `Post Ando message to ${options.conversationId} failed (HTTP ${res.status}): ${text.slice(0, 300)}`,
    );
  }
  const raw = JSON.parse(text) as Record<string, unknown>;
  const data = raw.data && typeof raw.data === "object" ? (raw.data as Record<string, unknown>) : raw;
  const messageId = firstString(data.id, data.message_id, raw.id, raw.message_id);
  return { messageId, raw };
}

export async function openDirectConversation(options: {
  apiKey: string;
  apiBaseUrl?: string;
  memberIds: string[];
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<{ conversationId: string; raw: Record<string, unknown> }> {
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  const res = await fetchImpl(`${apiBaseUrl}/direct-conversations`, {
    method: "POST",
    signal: options.signal ?? AbortSignal.timeout(15_000),
    headers: {
      "x-api-key": options.apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify({ member_ids: options.memberIds }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Open Ando DM failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  const raw = JSON.parse(text) as Record<string, unknown>;
  const data = raw.data && typeof raw.data === "object" ? (raw.data as Record<string, unknown>) : raw;
  const conversationId = firstString(data.id, data.conversation_id, raw.id, raw.conversation_id);
  if (!conversationId) {
    throw new Error("Open Ando DM response did not include conversation id.");
  }
  return { conversationId, raw };
}

export async function fetchConversationMessages(options: {
  apiKey: string;
  apiBaseUrl?: string;
  conversationId: string;
  limit?: number;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<
  Array<{
    id: string;
    authorName: string | null;
    content: string;
    createdAt: string | null;
  }>
> {
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const limit = Math.min(50, Math.max(1, options.limit ?? 20));

  const res = await fetchImpl(
    `${apiBaseUrl}/conversations/${encodeURIComponent(options.conversationId)}/messages?limit=${limit}`,
    {
      method: "GET",
      signal: options.signal ?? AbortSignal.timeout(15_000),
      headers: { "x-api-key": options.apiKey },
    },
  );
  if (!res.ok) {
    throw new Error(`Fetch Ando conversation messages failed (HTTP ${res.status})`);
  }
  const raw = (await res.json()) as Record<string, unknown>;
  const list = Array.isArray(raw.data)
    ? raw.data
    : Array.isArray(raw.messages)
      ? raw.messages
      : Array.isArray(raw.items)
        ? raw.items
        : [];

  return list
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    .map((m) => ({
      id: firstString(m.id, m.message_id) ?? "",
      authorName: firstString(m.author_name, m.authorName, m.author_workspace_membership_id),
      content: firstString(m.content, m.markdown_content) ?? "",
      createdAt: firstString(m.created_at, m.createdAt),
    }))
    .filter((m) => Boolean(m.id));
}

export function formatAndoChatDisplayName(raw: {
  name?: string | null;
  kind?: string | null;
  id: string;
}): string {
  const base = raw.name?.trim() || raw.id;
  if (raw.kind === "channel") {
    return base.startsWith("#") ? base : `#${base}`;
  }
  if (raw.kind === "direct_message" || raw.kind === "dm") {
    return base.startsWith("DM · ") ? base : `DM · ${base}`;
  }
  return base;
}

export async function listConversationsMcp(options: {
  apiKey: string;
  mcpUrl?: string;
  query?: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<
  Array<{ id: string; name: string; kind: string | null; joined?: boolean; isBridge?: boolean }>
> {
  const res = await callMcpTool({
    apiKey: options.apiKey,
    mcpUrl: options.mcpUrl,
    name: "list_conversations",
    arguments: options.query?.trim() ? { query: options.query.trim() } : {},
    signal: options.signal,
    fetchImpl: options.fetchImpl,
  });
  if (res.isError || !res.parsed || typeof res.parsed !== "object") {
    throw new Error("Ando MCP list_conversations returned an error or empty payload.");
  }
  const rec = res.parsed as Record<string, unknown>;
  const list = Array.isArray(rec.items)
    ? rec.items
    : Array.isArray(rec.conversations)
      ? rec.conversations
      : Array.isArray(rec.data)
        ? rec.data
        : [];

  const chats = list
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    .filter((c) => c.archived !== true)
    .map((c) => {
      const id = firstString(c.conversation_id, c.id) ?? "";
      const kind = firstString(c.kind, c.type);
      const rawName = firstString(c.name, c.canonical_name, c.title, c.display_name, id) ?? id;
      return {
        id,
        name: formatAndoChatDisplayName({ id, name: rawName, kind }),
        kind,
        joined: typeof c.joined === "boolean" ? c.joined : undefined,
        isBridge: typeof c.is_bridge === "boolean" ? c.is_bridge : undefined,
      };
    })
    .filter((c) => Boolean(c.id));

  return chats.sort((a, b) => {
    const aRank = a.kind === "channel" ? 0 : 1;
    const bRank = b.kind === "channel" ? 0 : 1;
    if (aRank !== bRank) return aRank - bRank;
    return a.name.localeCompare(b.name);
  });
}

export async function listConversationsRest(options: {
  apiKey: string;
  apiBaseUrl?: string;
  query?: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<Array<{ id: string; name: string; kind: string | null }>> {
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const qs = options.query?.trim()
    ? `?q=${encodeURIComponent(options.query.trim())}&limit=50`
    : "?limit=50";

  const res = await fetchImpl(`${apiBaseUrl}/conversations${qs}`, {
    method: "GET",
    signal: options.signal ?? AbortSignal.timeout(15_000),
    headers: { "x-api-key": options.apiKey },
  });
  if (!res.ok) {
    throw new Error(`List Ando conversations failed (HTTP ${res.status})`);
  }
  const raw = (await res.json()) as Record<string, unknown>;
  const list = Array.isArray(raw.data)
    ? raw.data
    : Array.isArray(raw.conversations)
      ? raw.conversations
      : Array.isArray(raw.items)
        ? raw.items
        : [];

  return list
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    .map((c) => ({
      id: firstString(c.id, c.conversation_id) ?? "",
      name: firstString(c.name, c.title, c.display_name, c.id) ?? "Conversation",
      kind: firstString(c.kind, c.type),
    }))
    .filter((c) => Boolean(c.id));
}

export function extractErrorDetails(body: unknown): { code: string; message: string } {
  if (!body || typeof body !== "object") return { code: "", message: "" };
  const record = body as Record<string, unknown>;
  const nested = record.error;
  if (nested && typeof nested === "object") {
    const errObj = nested as Record<string, unknown>;
    return {
      code: String(errObj.code ?? ""),
      message: String(errObj.message ?? ""),
    };
  }
  return {
    code: String(record.error_code ?? ""),
    message: String(nested ?? record.message ?? ""),
  };
}

function firstString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return null;
}
