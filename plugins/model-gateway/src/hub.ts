// Ported from the core Account Pooler (account-pool), MIT, Michael Yong 2026.
import { promisify } from "node:util";
import { CapacityCircuits } from "./capacity.js";
import { gateResponsesPrelude } from "./responses-prelude.js";
import { CODEX_MODELS, COMPATIBLE_KEY_MODELS, gatewayModelDetails } from "./model-catalog.js";
import { zstdDecompress } from "node:zlib";
import type {
  Account,
  AccountQuota,
  AccountSecret,
  ApiSpend,
  ModelFamily,
  PoolProvider,
  PoolStatus,
} from "./contracts.js";

import { createClaudeAdapter } from "./upstreams/claude-adapter.js";
import { GROK_BUILD_CREDENTIAL, GROK_BUILD_URL, grokBuildHeaders } from "./upstreams/grok-build.js";
import { CURSOR_COMPOSER_CREDENTIAL, CURSOR_COMPOSER_URL, cursorComposerResponse } from "./upstreams/cursor-composer.js";
import { fetchApiSpend, supportsApiSpend } from "./upstreams/api-spend.js";
import {
  fetchOpenAiCreditGrants,
  OpenAiBillingSessionError,
  supportsOpenAiCredits,
} from "./upstreams/openai-credit-grants.js";
import {
  createCodexAdapter,
  DEFAULT_CODEX_REFRESH_URL,
  DEFAULT_CODEX_USAGE_URL,
} from "./upstreams/codex-adapter.js";
import type { ProviderAdapter } from "./upstreams/provider-adapter.js";
import type { ImportedProviderAccount } from "./upstreams/provider-adapter.js";
import {
  CREDIT_BENCH_MS,
  createKeyAdapter,
  isCreditExhausted,
  isPlanModelMissing,
} from "./upstreams/apikey-adapter.js";
import { TransientOAuthRefreshError } from "./upstreams/provider-adapter.js";
import type {
  ImportedClaudeCredentials,
  ImportedCodexCredentials,
} from "./upstreams/credentials.js";
import {
  accountStatus,
  governingWeeklyResetAt,
  hasUsableOverageCredits,
  isQuotaExhausted,
  modelFamily,
  isSharedQuotaExhausted,
  retryAfterMilliseconds,
} from "./upstreams/quota.js";
import {
  EMPTY_QUOTA,
  type AccountBinding,
  type FallbackCause,
  type AccountStore,
  type HubTokenStore,
  type PoolAffinityStore,
  type QuotaStore,
  type ThreadRoute,
  type ThreadRouteStore,
} from "./upstreams/store.js";
import { askJev, JEV_TIMEOUT_MS, lastUserText, type JevPick } from "./jev.js";
import {
  apiKeyUpstreamMessage,
  autoLadder,
  CHATGPT_OVERAGE_ENTRY,
  contextExceededResponse,
  contextWindow,
  exhaustedUntil,
  expandChain,
  modelChain,
  fitForChatGpt,
  fitForCompatibleResponses,
  gatewayModel,
  harnessSchema,
  hasClientTools,
  isLegalUpstream,
  isNewUserTurn,
  isRecord,
  isResponsesCompactionRequest,
  mapModel,
  type ModelRoutes,
  needsApiKeyUpstream,
  ompModels,
  onAutoLadder,
  orderEntries,
  replayIdentity,
  responseExhaustion,
  routePath,
  upstreamKind,
  type AutoSettings,
  type Chains,
  type ThreadChains,
  chainFor,
  type Harness,
  type ModelMap,
  type ThreadIdentity,
  type UpstreamKind,
} from "./chain.js";
import {
  ANTHROPIC_REPLAY,
  CHATGPT_REPLAY,
  estimateTokens,
  fitReplay,
  messagesJsonToResponses,
  messagesStreamToResponses,
  messagesToResponses,
  responsesJsonToMessages,
  responsesStreamToMessages,
  responsesToMessages,
  TranslateError,
  wrapKeyOutput,
  wrapKeySse,
} from "./translate/index.js";

import { bindNativeAccount, prepareNativeClaude, remapNativeResponse, NativeClaudeError } from "./native-claude.js";
const decompressZstd = promisify(zstdDecompress);
const ROUTE = "/api/v1/plugins/model-gateway/http";
/** FX cannot send a header, and core routes plugin paths exactly, so its hub token rides in the query. */
export const TOKEN_QUERY = "gateway_token";
const DEFAULT_REFRESH_URL = "https://platform.claude.com/v1/oauth/token";
const DEFAULT_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const DEFAULT_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const DEFAULT_USAGE_REFRESH_INTERVAL_MS = 5 * 60 * 1_000;
// BB gives a service 5s to stop and loads the new plugin instance only after
// it has. New requests get 503 until then, so a long drain is a long outage.
const DEFAULT_DRAIN_TIMEOUT_MS = 4_000;
// Tells clients to retry once the reloaded instance is serving.
const STOPPING_RETRY_AFTER = { "retry-after": "5" };
const MAX_INLINE_HOLD_MS = 20_000;
// Node's timer can fire a few ms before the wall clock reaches `heldUntil`, which
// would make a finished hold look active on the recheck.
const HOLD_WAKE_PAD_MS = 10;
const TRANSIENT_RETRY_DELAY_MS = 250;
const MAX_TRANSIENT_RETRY_DELAY_MS = 1_000;
const HTML_ERROR_HOLD_MS = 60_000;
const HTML_ERROR_PAGE = /^\s*(?:<!doctype\s+html\b|<html\b)/iu;
const MAX_REFRESH_BACKOFF_MS = 60_000;
const MAX_REFRESH_BACKOFFS = 1_024;
const MAX_FAILURE_DETAIL_BYTES = 1_024;
const FAILURE_DISPOSAL_TIMEOUT_MS = 250;
const AFFINITY_IDLE_TTL_MS = 30 * 60 * 1_000;
const MAX_AFFINITY_BINDINGS = 4_096;
const THREAD_ROUTE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
/** A thread routed within this window counts for the `Gateway: on fallback` label. */
const RECENT_ROUTE_MS = 30 * 60 * 1_000;
const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export interface HubSettings {
  allowClaudeOAuthAcrossHarnesses?: boolean;
  openaiCreditReserveUsd?: number;
  useCodexOverageCredits?: boolean;
  anthropicUpstreamBaseUrl: string;
  codexUpstreamBaseUrl: string;
  switchThreshold: number;
  chains: Chains;
  threadChains?: ThreadChains;
  modelMap: ModelMap;
  modelRoutes?: ModelRoutes;
  auto: AutoSettings;
}

/** One chain entry, narrowed to the accounts that may serve this request. */
export interface ChainCandidate {
  kind: UpstreamKind;
  /** Replay identity (`replayIdentity`): who may see this request's thinking again. */
  replay: string;
  accounts: Account[];
  client: ProviderAdapter;
  upstream: ProviderAdapter;
  /** The model-map target for this upstream, or null when nothing matches. */
  model: string | null;
  /** True for the dedicated ChatGPT overage credits chain entry (`chatgpt-oauth:overage`). */
  allowOverage?: boolean;
}

export interface TranslateRequest {
  request: Request;
  body: Uint8Array;
  json: unknown;
}

/** How a vendor-mismatched candidate is served inside the hub's account loop. */
export interface Translation {
  /** Upstream-shaped request: its URL, headers and signal feed the upstream adapter. */
  request: Request;
  /** Upstream request body, in the upstream vendor's protocol. */
  body: Uint8Array;
  /** Turns the upstream response into the client's protocol. */
  toClient: (upstream: Response) => Promise<Response>;
  /** Request parts with no form in the upstream protocol, left out (plan 9, P4 risk c). */
  dropped?: string[];
  /** Estimated input tokens of the translated body: what the fallback will actually see. */
  estimate: () => number;
}

/**
 * Cross-vendor seam (plan 4.3 step 4). Messages clients (Claude Code) behind a
 * Responses upstream (ChatGPT, a Responses key), and Responses clients (Codex,
 * omp, FX, nanocodex, Pi) behind a Messages key (P4). The upstream fetch follows
 * the client's abort signal. Returning a Response ends the request with it (no
 * failover): the request itself is unsupported.
 */
export function translateFor(
  candidate: ChainCandidate,
  { request, json }: TranslateRequest,
): Translation | Response {
  const { client } = candidate;
  const clientModel = requestModel(json) ?? "unknown";
  if (candidate.model === null)
    return client.errorResponse(
      400,
      `Gateway: no ${candidate.kind} model is mapped for ${clientModel}. Add one with bb gateway model-map set ${candidate.kind} <pattern> <model>.`,
    );
  const upstreamModel = candidate.model;
  // Key upstreams answer under their label (for example "kimi"), the rest under the vendor.
  const name =
    candidate.accounts[0]?.kind === "api-key" && candidate.accounts[0].baseUrl !== undefined
      ? candidate.accounts[0].label
      : candidate.upstream.upstreamName;
  const streaming =
    isRecord(json) &&
    (json.stream === true ||
      // The Codex WebSocket route asks for SSE through the accept header.
      (client.provider === "codex" &&
        json.stream !== false &&
        request.headers.get("accept")?.includes("text/event-stream") === true));
  const sse = { "content-type": "text/event-stream", "cache-control": "no-cache" };
  if (client.provider === "codex") {
    let translated: ReturnType<typeof responsesToMessages>;
    try {
      translated = responsesToMessages(json, {
        model: upstreamModel,
        stream: streaming,
        upstream: candidate.replay,
      });
    } catch (error) {
      if (error instanceof TranslateError) return client.errorResponse(400, error.message);
      throw error;
    }
    const options = {
      requestModel: clientModel,
      upstreamModel,
      upstream: candidate.replay,
      tools: translated.tools,
    };
    return {
      dropped: translated.dropped,
      estimate: () => estimateTokens(translated.body),
      request: new Request(new URL(`${ROUTE}/v1/messages`, request.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: streaming ? "text/event-stream" : "application/json",
          "anthropic-version": "2023-06-01",
          ...(translated.body.speed === "fast" && !/^claude-opus-5-5(?:-\d{8})?$/.test(upstreamModel)
            ? { "anthropic-beta": "fast-mode-2026-02-01" } : {}),
        },
        signal: request.signal,
      }),
      body: new TextEncoder().encode(JSON.stringify(translated.body)),
      toClient: async (upstream) => {
        if (!upstream.ok || upstream.body === null)
          return translatedError(client, upstream, name);
        if (streaming)
          return new Response(
            streamFrom(
              messagesStreamToResponses(
                upstream.body as unknown as AsyncIterable<Uint8Array>,
                options,
              ),
            ),
            { headers: sse },
          );
        return Response.json(
          messagesJsonToResponses(await upstream.json().catch(() => null), options),
        );
      },
    };
  }
  let body: unknown;
  try {
    const translated = messagesToResponses(json, {
      model: upstreamModel,
      keepSampling: candidate.kind !== "chatgpt-oauth",
      upstream: candidate.replay,
    });
    body = candidate.kind === "responses-compatible-key"
      ? fitForCompatibleResponses({ ...translated }, upstreamModel)
      : translated;
  } catch (error) {
    if (error instanceof TranslateError)
      return Response.json(error.body, { status: error.status });
    throw error;
  }
  // What the ported Codex adapter forwards; it adds the bearer and account id.
  const headers = new Headers({
    "content-type": "application/json",
    accept: "text/event-stream",
    originator: "bb",
  });
  const session = request.headers.get("x-claude-code-session-id");
  if (session !== null) headers.set("session_id", session);
  return {
    estimate: () => estimateTokens(body),
    request: new Request(new URL(`${ROUTE}/v1/responses`, request.url), {
      method: "POST",
      headers,
      signal: request.signal,
    }),
    body: new TextEncoder().encode(JSON.stringify(body)),
    toClient: async (upstream) => {
      if (!upstream.ok || upstream.body === null)
        return translatedError(client, upstream, name);
      if (streaming)
        return new Response(
          streamFrom(
            responsesStreamToMessages(
              // Node's ReadableStream is async-iterable; the DOM typings lag.
              upstream.body as unknown as AsyncIterable<Uint8Array>,
              { requestModel: clientModel, upstream: candidate.replay },
            ),
          ),
          { headers: sse },
        );
      const completed = await completedResponse(upstream.body);
      if (completed === null)
        return client.errorResponse(
          502,
          `Gateway: the ${name} stream ended before a terminal event.`,
        );
      const message = responsesJsonToMessages(completed, {
        requestModel: clientModel,
        upstream: candidate.replay,
      });
      const errorType =
        message.type === "error" &&
        typeof message.error === "object" &&
        message.error !== null &&
        "type" in message.error
          ? message.error.type
          : null;
      return Response.json(message, {
        status:
          errorType === null
            ? 200
            : errorType === "invalid_request_error"
              ? 400
              : errorType === "rate_limit_error"
                ? 429
                : 529,
      });
    },
  };
}

function matchChainEntryIndex(
  chain: readonly string[],
  expanded: readonly Account[][],
  route: Pick<ThreadRoute, "upstreamId" | "chainEntry">,
): number {
  if (route.chainEntry != null) {
    const exact = expanded.findIndex(
      (entry, index) =>
        chain[index] === route.chainEntry &&
        entry.some((account) => account.id === route.upstreamId),
    );
    if (exact >= 0) return exact;
  }
  return expanded.findIndex((entry) =>
    entry.some((account) => account.id === route.upstreamId),
  );
}

export interface ThreadRouteStatus extends ThreadRoute {
  harness: Harness;
  /** Position of the bound upstream in the harness chain; -1 when it left the chain. */
  entryIndex: number;
  entry: string | null;
  chain: string[];
  upstreamLabel: string | null;
  upstreamKind: UpstreamKind | null;
}

type EntryResult =
  | { kind: "response"; response: Response; account: Account | null }
  | { kind: "failed"; failure: FailureSummary | null };

interface HubOptions {
  accounts: AccountStore;
  quotas: QuotaStore;
  affinity: PoolAffinityStore;
  routes: ThreadRouteStore;
  hubTokens: HubTokenStore;
  getSettings: () => HubSettings;
  adapters: ReadonlyMap<PoolProvider, ProviderAdapter>;
  /** API-key upstreams with a base URL, by wire protocol (P4). */
  keyAdapters: ReadonlyMap<PoolProvider, ProviderAdapter>;
  fetch: typeof fetch;
  now: () => number;
  usageRefreshIntervalMs: number;
  drainTimeoutMs: number;
  onAccountsChanged: () => void;
  onUpstreamError: (provider: PoolProvider, error: unknown) => void;
  onRouteChanged: (threadId: string) => void;
  /** Once per thread and kind: what a translation left out. Never body content. */
  onDropped: (threadId: string, dropped: string[], upstream: UpstreamKind) => void;
  jevTimeoutMs: number;
  nativeClaudeCommand?: string;
}

interface SelectedAccount {
  account: Account;
  quota: AccountQuota;
  keepAffinity: boolean;
  accept: () => void;
}

interface ActiveAccount {
  accountId: string;
}

interface RoutingAttempt {
  binding: AccountBinding | null;
  active: ActiveAccount | null;
  pinnedAccountId: string | null;
  /** Background calls go in priority order and never read or move the shared active account. */
  background: boolean;
}
interface UpstreamResult {
  response: Response;
  controller: AbortController;
  release: () => void;
}

interface RefreshBackoff {
  kind: "proactive" | "rejected";
  accessToken: string;
  retryAt: number;
  delayMs: number;
  error: TransientOAuthRefreshError;
}

type SecretUse = { kind: "normal" } | { kind: "rejected"; accessToken: string };

type SecretFlight =
  | { kind: "refresh"; use: SecretUse; result: Promise<AccountSecret> }
  | { kind: "rejection-check"; result: Promise<void> };

interface FailureSummary {
  status: number;
  message: string;
  headers: Record<string, string>;
  cause?: FallbackCause;
}

class UpstreamConnectionError extends Error {}

/** What one thread-free subscription call came to (inference.ts maps it). */
export type BackgroundResult =
  | { kind: "response"; response: Response }
  | { kind: "failed"; status: number; retryAfter: string | null }
  | { kind: "none" }
  | { kind: "stopped" }
  | { kind: "aborted" };

export interface BackgroundReadiness {
  accepting: boolean;
  /** Enabled ChatGPT OAuth accounts (plus Claude OAuth when cross-harness opt-in is enabled). */
  configured: number;
  /** Ready ChatGPT OAuth accounts. */
  ready: Account[];
  /** Ready Claude OAuth accounts when allowClaudeOAuthAcrossHarnesses is enabled. */
  claudeReady: Account[];
  /** Earliest time a configured account frees up, when none is ready. */
  retryAt: number | null;
}

export class AccountPoolHub {
  private accepting = false;
  private stopped = new AbortController();
  private readonly capacity = new CapacityCircuits();
  private readonly inFlightByAccount = new Map<string, number>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly refreshes = new Map<string, SecretFlight>();
  private readonly refreshBackoffs = new Map<string, RefreshBackoff>();
  private affinityBindings = new Map<string, AccountBinding>();
  private activeAccounts = new Map<PoolProvider, ActiveAccount>();
  private readonly usageRefreshes = new Map<string, Promise<void>>();
  private readonly lastUsageRefreshAt = new Map<string, number>();
  private readonly apiSpend = new Map<string, ApiSpend>();
  private readonly drainWaiters = new Set<() => void>();
  /** `threadId|kind` pairs already reported through onDropped. */
  private readonly droppedNoted = new Set<string>();

  constructor(private readonly options: HubOptions) {
  }

  async start(signal: AbortSignal): Promise<void> {
    this.affinityBindings = this.options.affinity.loadBindings(
      this.options.now() - AFFINITY_IDLE_TTL_MS,
      MAX_AFFINITY_BINDINGS,
    );
    this.activeAccounts = this.options.affinity.loadActiveAccounts();
    this.options.routes.prune(this.options.now() - THREAD_ROUTE_TTL_MS);
    this.stopped = new AbortController();
    // Recover HTML pages persisted as terminal auth errors by older versions.
    for (const account of await this.options.accounts.list()) {
      const quota = this.options.quotas.get(account.id);
      if (quota.error !== null && HTML_ERROR_PAGE.test(quota.error)) {
        this.options.quotas.put({
          ...quota,
          error: null,
          heldUntil: Math.max(quota.heldUntil ?? 0, this.options.now() + HTML_ERROR_HOLD_MS),
        });
      }
    }
    this.accepting = true;
    while (!signal.aborted) {
      await this.refreshUsage();
      await waitForDelay(this.options.usageRefreshIntervalMs, signal);
    }
    await this.stop();
  }

  async authenticate(request: Request): Promise<ThreadIdentity | null> {
    // Codex sends x-bb-account-pool-token (core's pool config); FX sends a
    // ChatGPT bearer of its own, so the query token wins over any bearer.
    const token =
      request.headers.get("x-bb-model-gateway-token") ??
      request.headers.get("x-bb-account-pool-token") ??
      new URL(request.url).searchParams.get(TOKEN_QUERY) ??
      readBearer(request.headers.get("authorization"));
    return this.options.hubTokens.authenticate(token);
  }

  async importAccount(
    provider: PoolProvider,
  ): Promise<ImportedProviderAccount> {
    return this.adapter(provider).importAccount();
  }

  async handle(request: Request, provider: PoolProvider): Promise<Response> {
    const adapter = this.adapter(provider);
    const identity = await this.authenticate(request);
    if (identity === null) {
      return adapter.errorResponse(401, "Invalid Model Gateway bearer token.");
    }
    if (identity.harness === "acp-fx" && request.method === "GET" && routePath(request.url) === "/v1/models") {
      const { modelMap, modelRoutes = {} } = this.options.getSettings();
      const ids = new Set([
        "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra",
        ...Object.keys(CODEX_MODELS),
        ...Object.values(modelMap["chatgpt-oauth"] ?? {}),
        ...Object.keys(modelRoutes),
      ]);
      return Response.json({
        models: [...ids].map((slug) => {
          const { contextWindow, input } = gatewayModelDetails(slug);
          const efforts = COMPATIBLE_KEY_MODELS[slug]?.reasoningEfforts ?? ["low", "medium", "high"];
          return {
            slug, visibility: "list", supported_in_api: true, context_window: contextWindow,
            input_modalities: input,
            supported_reasoning_levels: efforts.map((effort) => ({ effort })),
          };
        }),
      });
    }
    if (
      identity.harness === "acp-omp" &&
      routePath(request.url) === "/v1/models"
    )
      return Response.json({
        object: "list",
        data: ompModels(this.options.getSettings().modelMap, this.options.getSettings().modelRoutes).map((id) => ({
          id,
          object: "model",
          owned_by: "model-gateway",
          // omp labels a discovered model by `name`, so the friendly label must travel here.
          name: gatewayModelDetails(id).name,
          context_length: gatewayModelDetails(id).contextWindow,
          max_output_tokens: gatewayModelDetails(id).maxTokens,
          input: gatewayModelDetails(id).input,
        })),
      });
    const cleaned = await withoutClientCredentials(request, identity.harness);
    if (routePath(request.url) === "/v1/alpha/search")
      return this.search(cleaned, identity);
    return this.handleAuthenticated(cleaned, provider, identity);
  }

  /**
   * Codex web search: the request goes unchanged to a ChatGPT OAuth account in
   * the thread's chain. No model, translation, key fallback or thread route.
   */
  private async search(request: Request, identity: ThreadIdentity): Promise<Response> {
    const adapter = this.adapter("codex");
    if (!this.accepting)
      return adapter.errorResponse(503, "Model Gateway is not accepting requests.", STOPPING_RETRY_AFTER);
    const now = this.options.now();
    // Chain entries stay in operator order; each entry keeps its own priority pool.
    const entries = expandChain(
      chainFor(this.options.getSettings(), identity.harness, identity.threadId),
      await this.options.accounts.list(),
    ).map((entry) => entry.filter((account) => upstreamKind(account) === "chatgpt-oauth" && account.codexAccountId !== undefined))
      .filter((entry) => entry.length > 0);
    if (entries.length === 0)
      return adapter.errorResponse(503, "Web search needs a ChatGPT subscription account in this harness's chain.");
    const signal = AbortSignal.any([request.signal, this.stopped.signal]);
    try {
      const body = new Uint8Array(await request.arrayBuffer());
      const parsed = adapter.parseRequest(body, request.headers);
      let failure: FailureSummary | null = null;
      for (const entry of entries) {
        const accounts = entry.filter((account) => (this.options.routes.holdUntil(account.id) ?? 0) <= now);
        if (accounts.length === 0) continue;
        const result = await this.forwardEntry(
          request,
          parsed,
          { kind: "chatgpt-oauth", replay: CHATGPT_REPLAY, accounts, client: adapter, upstream: adapter, model: null },
          null,
          identity,
          new Map(),
          signal,
        );
        if (result.kind === "response") return result.response;
        failure = result.failure ?? failure;
      }
      signal.throwIfAborted();
      if (failure !== null)
        return adapter.errorResponse(failure.status, failure.message, failure.headers);
      // Nothing was tried: answer with the earliest route hold, quota reset or rate-limit hold.
      const chatgpt = entries.flat();
      const until = this.entryResetAt(chatgpt, new Map(), "other", undefined, true);
      return until === null
        ? this.noEligibleResponse(chatgpt, "other", adapter)
        : adapter.errorResponse(429, "No Model Gateway account is currently eligible.", {
            "retry-after": String(Math.max(1, Math.ceil((until - this.options.now()) / 1_000))),
          });
    } catch (error) {
      if (!signal.aborted) throw error;
      return adapter.errorResponse(
        request.signal.aborted ? 499 : 503,
        request.signal.aborted ? "Model Gateway request was canceled." : "Model Gateway stopped accepting requests.",
        request.signal.aborted ? undefined : STOPPING_RETRY_AFTER,
      );
    }
  }

  /** `provider` is the client protocol: claude = Messages, codex = Responses. */
  async handleAuthenticated(
    request: Request,
    provider: PoolProvider,
    identity: ThreadIdentity | null = null,
  ): Promise<Response> {
    const adapter = this.adapter(provider);
    if (!this.accepting)
      return adapter.errorResponse(
        503,
        "Model Gateway is not accepting requests.",
        STOPPING_RETRY_AFTER,
      );
    let body = new Uint8Array(await request.arrayBuffer());
    // Codex compresses requests; routing and model mapping need the JSON body.
    if (request.headers.get("content-encoding")?.toLowerCase() === "zstd") {
      try {
        body = await decompressZstd(body, { maxOutputLength: 64 * 1024 * 1024 });
      } catch {
        return adapter.errorResponse(400, "Invalid or oversized zstd request body.");
      }
      const headers = new Headers(request.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      request = new Request(request.url, { method: request.method, headers, signal: request.signal });
    }
    return this.forward(request, body, adapter, identity);
  }

  /**
   * Test hook for the P1 acceptance run: treat an account as exhausted until
   * `until`. Null clears it, and also the hub's own hold (rate limit, key credit).
   */
  hold(accountId: string, until: number | null): void {
    this.options.routes.setHold(accountId, until);
    if (until !== null) return;
    const quota = this.options.quotas.get(accountId);
    if (quota.heldUntil !== null)
      this.options.quotas.put({ ...quota, heldUntil: null });
  }

  /** Accounts held now: the later of the test-hook hold and the hub's own hold. */
  async holds(): Promise<Array<{ account: Account; until: number }>> {
    const now = this.options.now();
    const hooks = new Map(
      this.options.routes.holds().map((hold) => [hold.accountId, hold.until]),
    );
    return (await this.options.accounts.list()).flatMap((account) => {
      const until = Math.max(
        hooks.get(account.id) ?? 0,
        this.options.quotas.get(account.id).heldUntil ?? 0,
      );
      return until > now ? [{ account, until }] : [];
    });
  }

  async threadStatus(threadId: string): Promise<ThreadRouteStatus | null> {
    const route = this.options.routes.get(threadId);
    if (route === null) return null;
    const harness = harnessSchema.parse(route.harness);
    const accounts = await this.options.accounts.list();
    const settings = this.options.getSettings();
    const chain = modelChain(harness, chainFor(settings, harness, threadId), accounts, route.requestedModel ?? null, settings.modelRoutes);
    const expanded = expandChain(chain, accounts);
    const entryIndex = matchChainEntryIndex(chain, expanded, route);
    const account = accounts.find(({ id }) => id === route.upstreamId);
    return {
      ...route,
      harness,
      entryIndex,
      entry: chain[entryIndex] ?? null,
      chain,
      upstreamLabel: account?.label ?? null,
      upstreamKind: account === undefined ? null : upstreamKind(account),
    };
  }

  /** Recently routed threads. */
  async recentRoutes(harness?: Harness): Promise<ThreadRouteStatus[]> {
    const since = this.options.now() - RECENT_ROUTE_MS;
    const found: ThreadRouteStatus[] = [];
    for (const route of this.options.routes.usedSince(since)) {
      if (harness !== undefined && route.harness !== harness) continue;
      const status = await this.threadStatus(route.threadId);
      if (status !== null) found.push(status);
    }
    return found;
  }

  /** Recently routed threads bound past chain entry 0. */
  async fallbacks(harness?: Harness): Promise<ThreadRouteStatus[]> {
    return (await this.recentRoutes(harness)).filter(({ entryIndex }) => entryIndex > 0);
  }

  /** Clears fallback pinning and loop affinity on one thread so an updated thread chain takes effect on the next request. */
  unstickThread(threadId: string): void {
    const route = this.options.routes.get(threadId);
    if (route !== null) {
      this.options.routes.delete(threadId);
      this.options.onRouteChanged(threadId);
    }
  }

  /** True when a recently routed thread of this harness is bound past chain entry 0. */
  async onFallback(harness: Harness): Promise<boolean> {
    return (await this.fallbacks(harness)).length > 0;
  }

  async refreshUsage(accountId?: string, force = false): Promise<void> {
    const accounts = (await this.options.accounts.list()).filter(
      (account) =>
        account.enabled &&
        (account.kind === "oauth" ||
          supportsApiSpend(account) ||
          supportsOpenAiCredits(account)) &&
        (accountId === undefined || account.id === accountId),
    );
    await Promise.all(
      accounts.map((account) => this.refreshAccountUsage(account, force)),
    );
  }

  private async refreshAccountUsage(
    account: Account,
    force: boolean,
  ): Promise<void> {
    const adapter = this.adapter(account.provider);
    if (
      (account.kind === "oauth" && adapter.refreshUsage === undefined) ||
      (this.inFlightByAccount.get(account.id) ?? 0) > 0
    )
      return;
    const now = this.options.now();
    const last = this.lastUsageRefreshAt.get(account.id);
    if (
      !force &&
      last !== undefined &&
      now - last < this.options.usageRefreshIntervalMs
    )
      return;
    const running = this.usageRefreshes.get(account.id);
    if (running !== undefined) return running;
    this.lastUsageRefreshAt.set(account.id, now);
    const refresh = (account.kind === "api-key"
      ? supportsApiSpend(account)
        ? this.refreshApiSpend(account)
        : this.refreshOpenAiCredits(account)
      : adapter.refreshUsage!({
        account,
        freshSecret: () =>
          this.freshSecret(account, adapter, { kind: "normal" }),
        accounts: this.options.accounts,
        quotas: this.options.quotas,
        fetch: this.options.fetch,
        now: this.options.now,
      }))
      .catch(() => undefined)
      .finally(() => this.usageRefreshes.delete(account.id));
    this.usageRefreshes.set(account.id, refresh);
    return refresh;
  }

  private async refreshApiSpend(account: Account): Promise<void> {
    const secret = await this.options.accounts.readSecret(account.id);
    if (secret.kind !== "api-key") return;
    const spend = await fetchApiSpend(this.options.fetch, secret.apiKey, this.options.now);
    if (spend !== null) {
      this.apiSpend.set(account.id, spend);
      this.options.onAccountsChanged();
    }
  }

  private maybeRefreshActiveOpenAiCredits(account: Account): void {
    const now = this.options.now();
    const last = this.lastUsageRefreshAt.get(account.id) ?? 0;
    if (now - last < 30_000 || this.usageRefreshes.has(account.id)) return;
    this.lastUsageRefreshAt.set(account.id, now);
    const task = this.refreshOpenAiCredits(account)
      .catch(() => undefined)
      .finally(() => this.usageRefreshes.delete(account.id));
    this.usageRefreshes.set(account.id, task);
  }

  private async refreshOpenAiCredits(account: Account): Promise<void> {
    const secret = await this.options.accounts.readSecret(account.id);
    if (secret.kind !== "api-key" || secret.billingSessionKey === undefined) return;
    const existing = this.options.quotas.creditSnapshot(account.id);
    try {
      const grants = await fetchOpenAiCreditGrants(
        this.options.fetch,
        secret.billingSessionKey,
        secret.billingOrganizationId,
        this.options.now(),
      );
      if (grants === null) return;
      this.options.quotas.putCreditSnapshot(account.id, {
        organizationName: existing?.organizationName ?? "OpenAI API",
        ...(existing?.ownerAccountId === undefined ? {} : { ownerAccountId: existing.ownerAccountId }),
        observedAt: this.options.now(),
        source: "billing",
        grants,
      });
      this.options.onAccountsChanged();
    } catch (cause) {
      if (cause instanceof OpenAiBillingSessionError && existing !== undefined) {
        this.options.quotas.putCreditSnapshot(account.id, {
          ...existing,
          source: "billing",
          error: cause.message,
        });
        this.options.onAccountsChanged();
      }
    }
  }

  async stop(): Promise<void> {
    this.accepting = false;
    this.stopped.abort(new Error("Model Gateway stopped accepting requests."));
    if (this.inFlightCount() === 0) return;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      new Promise<void>((resolve) => this.drainWaiters.add(resolve)),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, this.options.drainTimeoutMs);
      }),
    ]);
    if (timeout !== null) clearTimeout(timeout);
    if (this.inFlightCount() === 0) return;
    for (const controller of this.activeControllers) {
      controller.abort(
        new Error(
          "Model Gateway stopped before the upstream response completed.",
        ),
      );
    }
  }

  get acceptingRequests(): boolean {
    return this.accepting;
  }

  /** Aborts when the hub stops; background readers stop with it. */
  get stoppedSignal(): AbortSignal {
    return this.stopped.signal;
  }

  /**
   * Subscription-only accounts for background inference: enabled ChatGPT
   * OAuth first, and Claude OAuth fallback when allowClaudeOAuthAcrossHarnesses
   * is enabled. Never API keys, compatible keys, or thread chains.
   */
  async backgroundReadiness(): Promise<BackgroundReadiness> {
    const now = this.options.now();
    const settings = this.options.getSettings();
    const threshold = settings.switchThreshold;
    const all = await this.options.accounts.list();
    const configuredChatGpt = all
      .filter(
        (account) =>
          account.enabled &&
          upstreamKind(account) === "chatgpt-oauth" &&
          account.codexAccountId !== undefined,
      )
      .sort((left, right) => left.priority - right.priority);
    const configuredClaude = settings.allowClaudeOAuthAcrossHarnesses
      ? all
          .filter(
            (account) =>
              account.enabled && upstreamKind(account) === "claude-oauth",
          )
          .sort((left, right) => left.priority - right.priority)
      : [];
    const ready: Account[] = [];
    const claudeReady: Account[] = [];
    let retryAt: number | null = null;
    const evaluate = (accounts: Account[], target: Account[], family: ModelFamily) => {
      for (const account of accounts) {
        const quota = this.options.quotas.get(account.id);
        if (quota.error !== null) continue;
        const useOverage = this.useOverage(account);
        const until = Math.max(
          this.options.routes.holdUntil(account.id) ?? 0,
          quota.heldUntil ?? 0,
          isSharedQuotaExhausted(quota, threshold, now, useOverage) ||
            isQuotaExhausted(quota, family, threshold, now, useOverage)
            ? (exhaustedUntil(quota, family, threshold, now)?.resetAt ?? Infinity)
            : 0,
        );
        if (until <= now) target.push(account);
        else if (Number.isFinite(until)) retryAt = Math.min(retryAt ?? until, until);
      }
    };
    evaluate(configuredChatGpt, ready, "other");
    evaluate(configuredClaude, claudeReady, "sonnet");
    return {
      accepting: this.accepting,
      configured: configuredChatGpt.length + configuredClaude.length,
      ready,
      claudeReady,
      retryAt: ready.length > 0 || claudeReady.length > 0 ? null : retryAt,
    };
  }

  /**
   * One thread-free Anthropic Messages call on ready Claude OAuth accounts
   * when ChatGPT OAuth is unavailable and cross-harness Claude OAuth is enabled.
   */
  async backgroundClaudeMessages(
    model: string,
    makeBody: (upstreamModel: string) => Uint8Array,
    signal: AbortSignal,
  ): Promise<BackgroundResult> {
    if (!this.accepting) return { kind: "stopped" };
    const { claudeReady } = await this.backgroundReadiness();
    const first = claudeReady[0];
    if (first === undefined) return { kind: "none" };
    const upstreamModel =
      mapModel(this.options.getSettings().modelMap, "claude-oauth", model) ??
      "claude-sonnet-5-5";
    const body = makeBody(upstreamModel);
    const run = AbortSignal.any([signal, this.stopped.signal]);
    const request = new Request(`http://model-gateway.invalid${ROUTE}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      signal: run,
    });
    const claudeAdapter = this.adapter("claude");
    const codexAdapter = this.adapter("codex");
    try {
      const result = await this.forwardEntry(
        request,
        claudeAdapter.parseRequest(body, request.headers),
        {
          kind: "claude-oauth",
          replay: replayIdentity(first),
          accounts: claudeReady,
          client: codexAdapter,
          upstream: claudeAdapter,
          model: upstreamModel,
        },
        {
          request,
          body,
          toClient: async (response) => response,
          estimate: () => 0,
        },
        null,
        new Map(),
        run,
        true,
      );
      if (result.kind === "response") return { kind: "response", response: result.response };
      return result.failure === null
        ? { kind: "none" }
        : {
            kind: "failed",
            status: result.failure.status,
            retryAfter: result.failure.headers["retry-after"] ?? null,
          };
    } catch (error) {
      if (!run.aborted) throw error;
      return this.accepting ? { kind: "aborted" } : { kind: "stopped" };
    }
  }

  /**
   * One thread-free Responses call on the ready ChatGPT accounts. It reuses
   * the account loop (priority, refresh, quota headers, 429 holds) but no
   * chain, model map, model route, auto pick, affinity or thread route.
   */
  async backgroundResponses(
    model: string,
    body: Uint8Array,
    signal: AbortSignal,
  ): Promise<BackgroundResult> {
    if (!this.accepting) return { kind: "stopped" };
    const { ready } = await this.backgroundReadiness();
    const first = ready[0];
    if (first === undefined) return { kind: "none" };
    const run = AbortSignal.any([signal, this.stopped.signal]);
    const request = new Request(`http://model-gateway.invalid${ROUTE}/v1/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        originator: "bb",
      },
      signal: run,
    });
    const adapter = this.adapter("codex");
    try {
      const result = await this.forwardEntry(
        request,
        adapter.parseRequest(body, request.headers),
        {
          kind: "chatgpt-oauth",
          replay: replayIdentity(first),
          accounts: ready,
          client: adapter,
          upstream: adapter,
          model,
        },
        null,
        null,
        new Map(),
        run,
        true,
      );
      if (result.kind === "response") return { kind: "response", response: result.response };
      return result.failure === null
        ? { kind: "none" }
        : {
            kind: "failed",
            status: result.failure.status,
            retryAfter: result.failure.headers["retry-after"] ?? null,
          };
    } catch (error) {
      if (!run.aborted) throw error;
      return signal.aborted ? { kind: "aborted" } : { kind: "stopped" };
    }
  }

  private useOverage(account: Account): boolean {
    return (
      account.provider === "codex" &&
      account.kind === "oauth" &&
      this.options.getSettings().useCodexOverageCredits === true
    );
  }

  private isOpenAiCreditReserved(account: Account, now: number): boolean {
    const reserve = this.options.getSettings().openaiCreditReserveUsd ?? 0;
    if (reserve <= 0 || !supportsOpenAiCredits(account)) return false;
    const snapshot = this.options.quotas.creditSnapshot(account.id);
    if (snapshot === undefined) return false;
    const remaining = snapshot.grants
      .filter((grant) => grant.expiresAt === null || grant.expiresAt > now)
      .reduce((sum, grant) => sum + grant.remainingUsd, 0);
    return remaining <= reserve;
  }

  async status(): Promise<
    Omit<PoolStatus, "routedThreadsWithoutLocalLogin" | "routing">
  > {
    const settings = this.options.getSettings();
    const now = this.options.now();
    const accounts = (await this.options.accounts.list()).sort(
      (left, right) => left.priority - right.priority,
    );
    return {
      route: ROUTE,
      enabledAccountCount: accounts.filter((account) => account.enabled).length,
      inFlight: this.inFlightCount(),
      accepting: this.accepting,
      capacityCooldowns: this.capacity.status(),
      hosts: await this.options.hubTokens.list(),
      accounts: accounts.map((account) => {
        const quota = this.options.quotas.get(account.id);
        return {
          ...account,
          lastUsedHostName: null,
          fiveHourUtilization: quota.fiveHourUtilization,
          fiveHourResetAt: quota.fiveHourResetAt,
          fiveHourStatus: quota.fiveHourStatus,
          sevenDayUtilization: quota.sevenDayUtilization,
          sevenDayResetAt: quota.sevenDayResetAt,
          sevenDayStatus: quota.sevenDayStatus,
          representativeClaim: quota.representativeClaim,
          familyWeekly: quota.familyWeekly,
          limitWindows: quota.limitWindows,
          resetCredits: quota.resetCredits,
          overageCredits: quota.overageCredits,
          apiCreditBenefit: quota.apiCreditBenefit,
          ...(supportsApiSpend(account) ? { apiSpend: this.apiSpend.get(account.id) ?? null } : {}),
          observedAt: quota.observedAt,
          heldUntil: quota.heldUntil,
          error: quota.error,
          inFlight: this.inFlightByAccount.get(account.id) ?? 0,
          status: this.isOpenAiCreditReserved(account, now)
            ? "exhausted"
            : accountStatus(account, quota, settings.switchThreshold, now, this.useOverage(account)),
        };
      }),
    };
  }

  private async forward(
    request: Request,
    body: Uint8Array,
    client: ProviderAdapter,
    identity: ThreadIdentity | null,
  ): Promise<Response> {
    const signal = AbortSignal.any([request.signal, this.stopped.signal]);
    const settings = this.options.getSettings();
    const now = this.options.now();
    const harness =
      identity?.harness ?? (client.provider === "claude" ? "claude-code" : "codex");
    const path = routePath(request.url);
    const countTokens = path === "/v1/messages/count_tokens";
    // omp, FX and nanocodex speak Responses but not the Codex backend's dialect.
    const fitResponses = client.provider === "codex" && harness !== "codex";
    let apiKeyOnly: string | null = null;
    const allAccounts = await this.options.accounts.list();
    let json = parseJson(body);
    const threadChain = chainFor(settings, harness, identity?.threadId);
    let entries = expandChain(threadChain, allAccounts).map(
      (accounts) =>
        accounts.filter((account) =>
          isLegalUpstream(upstreamKind(account), identity?.harness ?? null, path, settings.allowClaudeOAuthAcrossHarnesses),
        ),
    );
    const route =
      identity === null ? null : this.options.routes.get(identity.threadId);
    // P5: Jev's pick replaces the client model; the chain then routes it as usual.
    const pinned = settings.modelRoutes?.[requestModel(json)?.replace(/^gw-/u, "") ?? ""];
    if (harness === "acp-nanocodex" && path === "/v1/messages" &&
        pinned === undefined && !requestModel(json)?.startsWith("claude-")) {
      return client.errorResponse(404, "This Nano Codex model needs an active Model Gateway model route.");
    }
    const auto = countTokens || pinned !== undefined
      ? null
      : await this.autoPick(harness, json, route, entries, allAccounts, signal);
    if (
      auto?.model != null &&
      isRecord(json) &&
      json.model !== auto.model &&
      onAutoLadder(harness, autoLadder(harness, settings.modelMap), requestModel(json))
    ) {
      json = { ...json, model: auto.model };
      body = new TextEncoder().encode(JSON.stringify(json));
    }
    const parsed = client.parseRequest(body, request.headers);
    const requestedModel = requestModel(json);
    const model = requestedModel?.replace(/^gw-/u, "") ?? null;
    const family = modelFamily(model);
    const chain = modelChain(harness, threadChain, allAccounts, model, settings.modelRoutes);
    entries = expandChain(chain, allAccounts).map((accounts) => accounts.filter((account) =>
      isLegalUpstream(upstreamKind(account), identity?.harness ?? null, path, settings.allowClaudeOAuthAcrossHarnesses),
    ));
    const boundIndex =
      route === null || (route.requestedModel != null && route.requestedModel !== model)
        ? -1
        : matchChainEntryIndex(chain, entries, route);
    const rejected = new Map<string, number | null>();
    const modelFor = (account: Account) => this.candidateModel(account, client, fitResponses, model);
    const compactionRequest =
      client.provider === "codex" && isResponsesCompactionRequest(json);
    const loopAccount = boundIndex > 0 && !isNewUserTurn(json) && !compactionRequest
      ? allAccounts.find((account) => account.id === route?.upstreamId)
      : undefined;
    // A primary that reset early (hold cleared, usage refreshed) ends stickiness.
    const primaryBlocked =
      boundIndex > 0 &&
      this.entryResetAt(entries[0] ?? [], rejected, family, modelFor) !== null;
    const { order, sticky } = orderEntries(
      entries.length,
      boundIndex,
      primaryBlocked ? (route?.stickyUntil ?? null) : null,
      isNewUserTurn(json) || compactionRequest,
      now,
    );
    let estimate: number | null = null;
    // The first translated fallback that could not fit, and whether a route was
    // skipped only because it is waiting (route hold, cached quota or rate-limit
    // hold): then its retry, not compaction, is the honest answer.
    let blocked: { model: string; tokens: number; window: number } | null = null;
    let unavailable = false;
    let waitUntil: number | null = null;
    const waiting = (accounts: readonly Account[], entryModel: string | null) => {
      const entryFamily = modelFamily(entryModel);
      const hasWaitingAccount = accounts.some((account) => {
        if (!account.enabled) return false;
        const quota = this.options.quotas.get(account.id);
        if (quota.error !== null) return false;
        const hold = this.options.routes.holdUntil(account.id);
        return (
          (hold !== null && hold > now) ||
          (quota.heldUntil !== null && quota.heldUntil > now) ||
          isSharedQuotaExhausted(quota, settings.switchThreshold, now) ||
          isQuotaExhausted(quota, entryFamily, settings.switchThreshold, now) ||
          (this.capacity.get(this.capacityProvider(account), modelFor(account))?.retryAt ?? 0) > now
        );
      });
      if (!hasWaitingAccount) return;
      unavailable = true;
      const until = this.entryResetAt(accounts, rejected, entryFamily, modelFor, true);
      if (until !== null) waitUntil = Math.min(waitUntil ?? until, until);
    };
    let served = false;
    let compactionCrossSkipped = false;
    let failure: FailureSummary | null = null;
    try {
      for (const index of order) {
        for (const accounts of candidateGroups(entries[index] ?? [])) {
          const first = accounts[0];
          if (first === undefined) continue;
          // Once on fallback, tool results stay with the provider that emitted the tools —
          // unless that fallback is out of credit/exhausted, in which case auto-heal forward.
          const loopExhausted =
            loopAccount !== undefined &&
            (rejected.has(loopAccount.id) || this.isOpenAiCreditReserved(loopAccount, now));
          if (
            loopAccount &&
            this.capacityProvider(first) !== this.capacityProvider(loopAccount) &&
            !(loopExhausted && index > boundIndex)
          ) continue;
          const upstream = this.upstreamAdapter(first);
          const kind = upstreamKind(first);
          const cross = upstream.provider !== client.provider;
          // Codex remote compaction v2 requires a Responses upstream that emits a
          // `compaction` output item; Anthropic translation drops `compaction_trigger`.
          if (compactionRequest && cross) {
            compactionCrossSkipped = true;
            continue;
          }
          const isKey = first.kind === "api-key";
          // A compatible key's `<kind>:<label>` map wins over its kind's map.
          const candidate: ChainCandidate = {
            kind,
            replay: replayIdentity(first),
            accounts: accounts.filter((account) => {
              const held = this.options.routes.holdUntil(account.id);
              return held === null || held <= now;
            }),
            client,
            upstream,
            model: modelFor(first),
            allowOverage: chain[index] === CHATGPT_OVERAGE_ENTRY,
          };
          if (cross && model !== null && candidate.model === null) continue;
          // ChatGPT cannot serve these; a later key entry can.
          if (
            kind === "chatgpt-oauth" &&
            fitResponses &&
            needsApiKeyUpstream(candidate.model)
          ) {
            apiKeyOnly ??= candidate.model;
            continue;
          }
          if (candidate.accounts.length === 0) {
            waiting(accounts, candidate.model);
            continue;
          }
          served = true;
          let translation: Translation | null = null;
          // Same protocol: thinking and reasoning go only to the upstream that minted them.
          let replay = cross ? json : fitReplay(json, candidate.replay);
          if (kind === "responses-compatible-key" && isRecord(replay))
            replay = fitForCompatibleResponses(replay, candidate.model ?? model);
          let entryParsed = parsed;
          if (countTokens && (cross || first.baseUrl !== undefined)) {
            // Only Anthropic counts tokens; answer the other vendors locally.
            estimate ??= estimateTokens(json);
            return Response.json({ input_tokens: estimate });
          }
          if (cross) {
            const translated = translateFor(candidate, { request, body, json });
            if (!("toClient" in translated)) return translated;
            // Same protocol: the upstream knows its real window and answers with
            // its own too-long error, which the harness compacts on. Guess only for
            // translated fallbacks, from the body they would receive: foreign
            // reasoning and compaction items are already gone, media is flat-priced.
            const window = contextWindow(candidate.model, request.headers);
            if (window !== null && candidate.model !== null) {
              const tokens = translated.estimate();
              if (tokens > window) {
                blocked ??= { model: candidate.model, tokens, window };
                continue;
              }
            }
            translation = translated;
            if (identity !== null && translated.dropped !== undefined)
              this.noteDropped(identity.threadId, translated.dropped, candidate.kind);
          } else if (isRecord(replay) && candidate.model !== null) {
            // Same protocol: ChatGPT gets the Codex backend's dialect; a key gets
            // its mapped model and keeps every other field.
            const fitted =
              kind === "chatgpt-oauth" && fitResponses
                ? fitForChatGpt(replay, candidate.model)
                : isKey && candidate.model !== requestedModel
                  ? { ...replay, model: candidate.model }
                  : replay !== json
                    ? replay
                    : null;
            if (fitted !== null)
              entryParsed = client.parseRequest(
                new TextEncoder().encode(JSON.stringify(fitted)),
                request.headers,
              );
          }
          const result = await this.forwardEntry(
            request,
            entryParsed,
            candidate,
            translation,
            identity,
            rejected,
            signal,
          );
          if (result.kind === "failed") {
            failure = result.failure ?? failure;
            // No attempt made: every account was filtered as exhausted or held.
            if (result.failure === null) waiting(accounts, candidate.model);
            continue;
          }
          // Catalog and other auxiliary calls must not replace the inference route.
          if (identity !== null && result.account !== null && request.method === "POST" &&
              (path === "/v1/messages" || path === "/v1/responses")) {
            this.bindThread(identity, route, {
              index,
              chainEntry: chain[index] ?? null,
              boundIndex,
              sticky,
              account: result.account,
              model: candidate.model,
              requestedModel: model,
              auto,
              primary: entries[0] ?? [],
              rejected,
              family,
              modelFor,
              fallbackCause: failure?.cause ?? null,
            });
          }
          if (result.account !== null && supportsOpenAiCredits(result.account)) {
            this.maybeRefreshActiveOpenAiCredits(result.account);
          }
          // A compatible key's own thinking and reasoning go back wrapped (fitReplay).
          return cross ||
            candidate.replay ===
              (client.provider === "claude" ? ANTHROPIC_REPLAY : CHATGPT_REPLAY)
            ? result.response
            : await wrapKeyResponse(result.response, candidate.replay);
        }
      }
      signal.throwIfAborted();
      // A fallback that could not fit is the reason only when nothing else failed or
      // waited; otherwise the primary's failure and its retry-after stand.
      if (blocked !== null && failure === null && !unavailable)
        return contextExceededResponse(client.provider, blocked.model, blocked.tokens, blocked.window);
      if (apiKeyOnly !== null && !served)
        return client.errorResponse(400, apiKeyUpstreamMessage(apiKeyOnly));
      if (failure === null && waitUntil !== null)
        return client.errorResponse(429, "No Model Gateway account is currently eligible.", {
          "retry-after": String(Math.max(1, Math.ceil((waitUntil - this.options.now()) / 1_000))),
        });
      if (failure === null && compactionCrossSkipped && !served)
        return client.errorResponse(
          400,
          "Codex remote compaction requires a Responses upstream and cannot run on a cross-protocol Anthropic fallback.",
        );
      return failure === null
        ? this.noEligibleResponse(entries.flat(), family, client)
        : client.errorResponse(
            failure.status,
            failure.message,
            failure.headers,
          );
    } catch (error) {
      if (!signal.aborted) throw error;
      return client.errorResponse(
        request.signal.aborted ? 499 : 503,
        request.signal.aborted
          ? "Model Gateway request was canceled."
          : "Model Gateway stopped accepting requests.",
        request.signal.aborted ? undefined : STOPPING_RETRY_AFTER,
      );
    }
  }

  /**
   * Records the thread's chain binding (plan 4.5). A new binding past entry 0
   * is sticky until the primary entry resets; a sticky thread keeps its time.
   */
  private bindThread(
    identity: ThreadIdentity,
    route: ThreadRoute | null,
    served: {
      index: number;
      chainEntry: string | null;
      boundIndex: number;
      sticky: boolean;
      account: Account;
      model: string | null;
      requestedModel: string | null;
      auto: JevPick | null;
      primary: readonly Account[];
      rejected: ReadonlyMap<string, number | null>;
      family: ModelFamily;
      modelFor: (account: Account) => string | null;
      fallbackCause: FallbackCause | null;
    },
  ): void {
    const now = this.options.now();
    const same = route !== null && served.index === served.boundIndex;
    const stickyUntil =
      served.index === 0
        ? null
        : same && served.sticky
          ? route.stickyUntil
          : this.entryResetAt(served.primary, served.rejected, served.family, served.modelFor);
    const recordedCause =
      served.index === 0
        ? null
        : served.fallbackCause ?? (same ? route.fallbackCause : null);
    this.options.routes.put({
      threadId: identity.threadId,
      harness: identity.harness,
      upstreamId: served.account.id,
      boundAt: same ? route.boundAt : now,
      stickyUntil,
      reason:
        served.index === 0
          ? "primary"
          : stickyUntil === null
            ? "fallback"
            : "primary exhausted",
      usedAt: now,
      model: served.model,
      requestedModel: served.requestedModel,
      chainEntry: served.chainEntry,
      autoModel: served.auto?.model ?? null,
      autoReason: served.auto?.reason ?? null,
      fallbackCause: recordedCause,
    });
    if (
      route?.upstreamId !== served.account.id ||
      route.model !== served.model ||
      route.autoReason !== (served.auto?.reason ?? null) ||
      route.fallbackCause?.at !== recordedCause?.at
    )
      this.options.onRouteChanged(identity.threadId);
  }

  /**
   * The thread's Jev pick (plan WP5.1): asked on a new user turn that carries
   * client tools, else the stored pick. Null when auto is off for the harness.
   * Candidates are ladder models some legal, unheld, unexhausted account can serve.
   */
  private async autoPick(
    harness: Harness,
    json: unknown,
    route: ThreadRoute | null,
    entries: readonly Account[][],
    accounts: readonly Account[],
    signal: AbortSignal,
  ): Promise<JevPick | null> {
    const settings = this.options.getSettings();
    if (!settings.auto.harnesses.includes(harness)) return null;
    const ladder = autoLadder(harness, settings.modelMap);
    if (
      !isNewUserTurn(json) ||
      !hasClientTools(json) ||
      !onAutoLadder(harness, ladder, requestModel(json))
    )
      return route?.autoReason == null
        ? null
        : { model: route.autoModel, reason: route.autoReason };
    const now = this.options.now();
    const candidates = ladder.filter((model) =>
      entries.flat().some((account) => {
        const held = this.options.routes.holdUntil(account.id);
        const quota = this.options.quotas.get(account.id);
        return (
          (held === null || held <= now) &&
          quota.error === null &&
          !isQuotaExhausted(quota, modelFamily(model), settings.switchThreshold, now)
        );
      }),
    );
    if (candidates.length === 0)
      return { model: null, reason: "fail open: no candidate available" };
    if (candidates.length === 1)
      return { model: candidates[0] ?? null, reason: "only candidate" };
    const key = accounts.find(
      (account) =>
        upstreamKind(account) === "responses-compatible-key" &&
        account.label === settings.auto.key,
    );
    if (!key?.enabled || key.baseUrl === undefined)
      return { model: null, reason: "fail open: no Jev key" };
    const secret = await this.options.accounts.readSecret(key.id).catch(() => null);
    if (secret?.kind !== "api-key")
      return { model: null, reason: "fail open: no Jev key" };
    return askJev({
      fetch: this.options.fetch,
      baseUrl: key.baseUrl,
      apiKey: secret.apiKey,
      model: settings.auto.model,
      prompt: lastUserText(json),
      candidates,
      signal,
      timeoutMs: this.options.jevTimeoutMs,
    });
  }

  private noteDropped(
    threadId: string,
    dropped: readonly string[],
    upstream: UpstreamKind,
  ): void {
    const fresh = dropped.filter(
      (kind) => !this.droppedNoted.has(`${threadId}|${kind}`),
    );
    if (fresh.length === 0) return;
    // ponytail: cleared wholesale at the cap; a busy host may log a thread twice.
    if (this.droppedNoted.size > MAX_AFFINITY_BINDINGS) this.droppedNoted.clear();
    for (const kind of fresh) this.droppedNoted.add(`${threadId}|${kind}`);
    this.options.onDropped(threadId, fresh, upstream);
  }

  private capacityProvider(account: Account): string {
    const settings = this.options.getSettings();
    return `${account.provider}:${account.baseUrl ?? (account.provider === "codex" ? settings.codexUpstreamBaseUrl : settings.anthropicUpstreamBaseUrl)}`;
  }

  private candidateModel(account: Account, client: ProviderAdapter, fitResponses: boolean, model: string | null): string | null {
    const settings = this.options.getSettings();
    const kind = upstreamKind(account);
    const mapKey = account.baseUrl === undefined ? kind : account;
    const isKey = account.kind === "api-key";
    return account.provider !== client.provider
      ? (mapModel(settings.modelMap, mapKey, model) ?? (isKey || (account.provider === "claude" && model?.startsWith("claude-")) ? model : null))
      : isKey || fitResponses ? gatewayModel(settings.modelMap, mapKey, model) : model;
  }

  /** Earliest time any account of the entry is usable again; null if unknown. */
  private entryResetAt(
    accounts: readonly Account[],
    rejected: ReadonlyMap<string, number | null>,
    family: ModelFamily,
    modelFor?: (account: Account) => string | null,
    /** Also count the hub's own plain rate-limit holds. */
    quotaHolds = false,
  ): number | null {
    const settings = this.options.getSettings();
    const now = this.options.now();
    let earliest: number | null = null;
    for (const account of accounts) {
      const hold = this.options.routes.holdUntil(account.id);
      const quota = rejected.has(account.id)
        ? (rejected.get(account.id) ?? null)
        : (exhaustedUntil(
            this.options.quotas.get(account.id),
            family,
            settings.switchThreshold,
            now,
          )?.resetAt ?? null);
      const until = Math.max(
        hold !== null && hold > now ? hold : 0,
        quota ?? 0,
        quotaHolds ? (this.options.quotas.get(account.id).heldUntil ?? 0) : 0,
        modelFor ? (this.capacity.get(this.capacityProvider(account), modelFor(account))?.retryAt ?? 0) : 0,
      );
      if (until <= now) return null;
      earliest = Math.min(earliest ?? until, until);
    }
    return earliest;
  }

  private async forwardEntry(
    request: Request,
    parsed: ReturnType<ProviderAdapter["parseRequest"]>,
    candidate: ChainCandidate,
    translation: Translation | null,
    identity: ThreadIdentity | null,
    rejected: Map<string, number | null>,
    signal: AbortSignal,
    /** Background: no inline hold waits and no shared active-account state. */
    background = false,
  ): Promise<EntryResult> {
    const maxInlineHoldMs = background ? 0 : MAX_INLINE_HOLD_MS;
    const hostId = identity?.hostId ?? null;
    const adapter = candidate.upstream;
    const attempted = new Set<string>();
    const waited = new Set<string>();
    const routing: RoutingAttempt = {
      binding: null,
      active: null,
      pinnedAccountId: null,
      background,
    };
    let previousAccountId: string | null = null;
    let failure: FailureSummary | null = null;
    const candidateIds = new Set(
      candidate.accounts.map((account) => account.id),
    );
    const family = modelFamily(candidate.model);
    const first = candidate.accounts[0];
    const provider = first === undefined ? candidate.kind : this.capacityProvider(first);
    const blocked = background ? undefined : this.capacity.get(provider, candidate.model);
    if (blocked && blocked.retryAt > this.options.now()) {
      const message = `${candidate.model} is at capacity; retry after cooldown.`;
      return { kind: "failed", failure: {
        status: 503, message,
        headers: { "retry-after": String(Math.ceil((blocked.retryAt - this.options.now()) / 1000)) },
        cause: first === undefined ? undefined : fallbackCause(first, "availability", 503, message, this.options.now()),
      } };
    }
    const affinityKey =
      hostId === null || parsed.affinityId === null
        ? null
        : JSON.stringify([adapter.provider, hostId, parsed.affinityId]);
    const parentAffinityKey =
      affinityKey === null || parsed.parentAffinityId === null
        ? null
        : JSON.stringify([adapter.provider, hostId, parsed.parentAffinityId]);
    {
      while (attempted.size < candidateIds.size) {
        signal.throwIfAborted();
        const selected = await this.select(
          adapter.provider,
          candidateIds,
          attempted,
          family,
          affinityKey,
          parentAffinityKey,
          previousAccountId,
          routing,
          signal,
          candidate.allowOverage === true,
        );
        if (selected === null) break;
        const heldMs = (selected.quota.heldUntil ?? 0) - this.options.now();
        if (heldMs > 0) {
          if (heldMs > maxInlineHoldMs || waited.has(selected.account.id)) {
            const message =
              "The current Model Gateway account is temporarily rate limited.";
            failure = {
              status: 429,
              message,
              headers: { "retry-after": String(Math.ceil(heldMs / 1_000)) },
              cause: fallbackCause(
                selected.account,
                "rate-limit",
                429,
                message,
                this.options.now(),
              ),
            };
            // A pinned account on a long hold moves on to the next chain entry.
            if (selected.keepAffinity) return { kind: "failed", failure };
            attempted.add(selected.account.id);
            previousAccountId = selected.account.id;
            continue;
          }
          waited.add(selected.account.id);
          await waitForDelay(heldMs + HOLD_WAKE_PAD_MS, signal);
          continue;
        }
        previousAccountId = selected.account.id;
        attempted.add(selected.account.id);
        if (identity !== null) {
          const changed = await this.options.accounts.recordUsed(
            selected.account.id,
            this.options.now(),
            identity.hostId,
          );
          if (changed) this.options.onAccountsChanged();
        }
        let secret: AccountSecret;
        try {
          signal.throwIfAborted();
          secret = await abortable(
            this.freshSecret(selected.account, adapter, { kind: "normal" }),
            signal,
          );
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof TransientOAuthRefreshError) {
            failure = {
              status: 503,
              message: error.message,
              headers: {},
              cause: fallbackCause(
                selected.account,
                "availability",
                503,
                error.message,
                this.options.now(),
              ),
            };
          } else {
            this.markError(selected.account.id, errorMessage(error));
          }
          continue;
        }
        let authRetried = false;
        let transientRetried = false;
        let paced = waited.has(selected.account.id);
        while (true) {
          signal.throwIfAborted();
          let upstream: UpstreamResult;
          let nativeNames: ReadonlyMap<string, string> | null = null;
          try {
            const translatedClaude = candidate.client.provider === "codex" ? translation : null;
            const nanoClaude = identity?.harness === "acp-nanocodex" && routePath(request.url) === "/v1/messages";
            if (candidate.kind === "claude-oauth" && candidate.model !== null && (translatedClaude !== null || nanoClaude)) {
              const inbound = translatedClaude?.request ?? request;
              const native = await prepareNativeClaude({
                body: translatedClaude?.body ?? parsed.forAccount(selected.account),
                model: candidate.model,
                streaming: translatedClaude === null ? undefined : inbound.headers.get("accept")?.includes("text/event-stream") === true,
                signal,
                command: this.options.nativeClaudeCommand,
              });
              nativeNames = native.names;
              const fastBeta = translatedClaude?.request.headers.get("anthropic-beta");
              if (fastBeta) native.headers.set("anthropic-beta", [native.headers.get("anthropic-beta"), fastBeta].filter(Boolean).join(","));
              const nativeRequest = new Request(inbound.url, { method: inbound.method, headers: native.headers, signal });
              upstream = await this.fetchUpstream(
                nativeRequest,
                adapter.parseRequest(bindNativeAccount(native.body, selected.account.accountUuid ?? null), native.headers).forAccount(selected.account),
                selected.account,
                secret,
                adapter,
              );
            } else {
              upstream = await this.fetchUpstream(
                translation?.request ?? request,
                translation?.body ?? parsed.forAccount(selected.account),
                selected.account,
                secret,
                adapter,
              );
            }
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof UpstreamConnectionError) && !(error instanceof NativeClaudeError)) throw error;
            if (error instanceof NativeClaudeError) {
              failure = {
                status: 503,
                message: error.message,
                headers: {},
                cause: fallbackCause(selected.account, "transport", 503, error.message, this.options.now()),
              };
              break;
            }
            if (
              (adapter.provider === "claude" || adapter.provider === "codex") &&
              selected.account.kind === "oauth" &&
              !transientRetried
            ) {
              transientRetried = true;
              await waitForDelay(TRANSIENT_RETRY_DELAY_MS, signal);
              continue;
            }
            const message =
              "Model Gateway could not reach " + adapter.upstreamName + ".";
            failure = {
              status: 502,
              message,
              headers: {},
              cause: fallbackCause(
                selected.account,
                "transport",
                502,
                message,
                this.options.now(),
              ),
            };
            break;
          }
          if (request.signal.aborted) {
            await this.discardUpstream(upstream, false);
            signal.throwIfAborted();
          }
          const { response } = upstream;
          const observed = adapter.quotaFromHeaders(
            selected.account.id,
            response.headers,
            this.options.quotas.get(selected.account.id),
            family,
            this.options.now(),
          );
          this.options.quotas.put(observed);
          // A key out of credit sits out for a while; the chain moves on.
          if (
            selected.account.kind === "api-key" &&
            !response.ok &&
            (await isCreditExhausted(response))
          ) {
            const until = this.options.now() + CREDIT_BENCH_MS;
            this.options.quotas.put({ ...observed, heldUntil: until });
            rejected.set(selected.account.id, until);
            if (supportsOpenAiCredits(selected.account)) {
              void this.refreshOpenAiCredits(selected.account).catch(() => undefined);
            }
            failure = {
              status: 429,
              message:
                (await this.discardUpstream(upstream, true)) ||
                `${selected.account.label} is out of credit.`,
              headers: { "retry-after": String(CREDIT_BENCH_MS / 1_000) },
            };
            break;
          }
          if (response.status === 429) {
            const exhausted = responseExhaustion(
              adapter,
              response.status,
              response.headers,
              family,
              { accountId: selected.account.id, ...EMPTY_QUOTA },
              this.options.now(),
            );
            if (exhausted !== null) {
              rejected.set(selected.account.id, exhausted.resetAt);
              await this.discardUpstream(upstream, false);
              failure = {
                status: 429,
                message: `${selected.account.label} is out of quota.`,
                headers:
                  exhausted.resetAt === null
                    ? {}
                    : {
                        "retry-after": String(
                          Math.max(
                            0,
                            Math.ceil(
                              (exhausted.resetAt - this.options.now()) / 1_000,
                            ),
                          ),
                        ),
                      },
                cause: fallbackCause(
                  selected.account,
                  "rate-limit",
                  429,
                  `${selected.account.label} is out of quota.`,
                  this.options.now(),
                ),
              };
              break;
            }
            const waitMs = retryAfterMilliseconds(
              response.headers.get("retry-after"),
              this.options.now(),
            );
            this.options.quotas.put({
              ...observed,
              heldUntil: this.options.now() + waitMs,
            });
            if (!paced && waitMs <= maxInlineHoldMs) {
              paced = true;
              await this.discardUpstream(upstream, false);
              await waitForDelay(waitMs, signal);
              continue;
            }
            // A pinned account gets one short pacing retry before chain failover.
            const message = await this.discardUpstream(upstream, true);
            failure = {
              status: 429,
              message,
              headers: { "retry-after": String(Math.ceil(waitMs / 1_000)) },
              cause: fallbackCause(
                selected.account,
                "rate-limit",
                429,
                message || `${selected.account.label} is rate limited.`,
                this.options.now(),
              ),
            };
            if (selected.keepAffinity) return { kind: "failed", failure };
            break;
          }
          if (
            response.status === 401 ||
            response.status === 403 ||
            (response.status === 404 && selected.account.kind === "api-key") ||
            response.status === 408 ||
            response.status === 500 ||
            response.status === 502 ||
            response.status === 503 ||
            response.status === 504 ||
            response.status === 529
          ) {
            const retryAfter = response.headers.get("retry-after");
            const detail = await this.discardUpstream(upstream, true);
            signal.throwIfAborted();
            // Edge HTML is an availability failure, not proof of invalid credentials.
            if (
              (response.status === 401 || response.status === 403) &&
              (response.headers.get("content-type")?.toLowerCase().includes("text/html") ||
                HTML_ERROR_PAGE.test(detail))
            ) {
              const waitMs = Math.max(HTML_ERROR_HOLD_MS, retryAfter === null ? 0 : retryAfterMilliseconds(retryAfter, this.options.now()));
              const message = `${adapter.upstreamName} returned an HTML HTTP ${response.status} error page; retry after the temporary hold.`;
              this.options.quotas.put({ ...observed, heldUntil: this.options.now() + waitMs });
              failure = {
                status: 503,
                message,
                headers: { "retry-after": String(Math.ceil(waitMs / 1_000)) },
                cause: fallbackCause(selected.account, "availability", response.status, message, this.options.now()),
              };
              break;
            }
            const message =
              detail ||
              adapter.upstreamName +
                " returned HTTP " +
                response.status +
                ".";
            if (
              (adapter.provider === "claude" || adapter.provider === "codex") &&
              selected.account.kind === "oauth" &&
              !transientRetried &&
              [408, 500, 502, 503, 504, 529].includes(response.status)
            ) {
              transientRetried = true;
              const delay = Math.min(
                retryAfter === null
                  ? TRANSIENT_RETRY_DELAY_MS
                  : retryAfterMilliseconds(retryAfter, this.options.now()),
                MAX_TRANSIENT_RETRY_DELAY_MS,
              );
              await waitForDelay(delay, signal);
              continue;
            }
            failure = {
              status: response.status,
              message,
              headers: retryAfter === null ? {} : { "retry-after": retryAfter },
              cause: fallbackCause(
                selected.account,
                response.status === 401 || response.status === 403
                  ? "authentication"
                  : "availability",
                response.status,
                message,
                this.options.now(),
              ),
            };
            if (
              response.status === 401 &&
              secret.kind === "oauth" &&
              !authRetried
            ) {
              authRetried = true;
              try {
                secret = await abortable(
                  this.freshSecret(selected.account, adapter, {
                    kind: "rejected",
                    accessToken: secret.accessToken,
                  }),
                  signal,
                );
              } catch (error) {
                signal.throwIfAborted();
                if (error instanceof TransientOAuthRefreshError) {
                  failure = {
                    status: 503,
                    message: error.message,
                    headers: {},
                  };
                } else {
                  await this.markAuthError(
                    selected.account,
                    secret,
                    errorMessage(error),
                    signal,
                  );
                }
                break;
              }
              continue;
            }
            if (response.status === 401 || response.status === 403) {
              await this.markAuthError(
                selected.account,
                secret,
                failure.message,
                signal,
              );
            }
            break;
          }
          // A ChatGPT plan without this model: try the next account, and keep an
          // earlier account's real failure, which the harness can retry.
          // shortcut: re-probes the account on every request; remember per account+model if that shows up in traffic.
          if (adapter.provider === "codex" && (await isPlanModelMissing(response))) {
            const message = await this.discardUpstream(upstream, true);
            failure ??= {
              status: 400,
              message,
              headers: {},
              cause: fallbackCause(selected.account, "availability", 400, message, this.options.now()),
            };
            break;
          }
          // Inspect Responses before translation or accepting affinity, and only before output.
          if (!background && adapter.provider === "codex" && response.ok) {
            let prelude;
            try {
              prelude = await gateResponsesPrelude(response, AbortSignal.any([signal, upstream.controller.signal]));
            } catch (error) {
              upstream.controller.abort();
              upstream.release();
              throw error;
            }
            if (prelude.kind !== "committed") {
              upstream.controller.abort();
              upstream.release();
              signal.throwIfAborted();
              const circuit = prelude.kind === "capacity" && candidate.model !== null
                ? this.capacity.fail(provider, candidate.model, this.options.now()) : null;
              const message = prelude.kind === "capacity"
                ? `${candidate.model ?? "Selected model"} is at capacity.`
                : "Upstream Responses stream stalled or disconnected before output.";
              failure = {
                status: 503, message,
                headers: circuit ? { "retry-after": String(Math.ceil((circuit.retryAt - this.options.now()) / 1000)) } : {},
                cause: fallbackCause(selected.account, "availability", 503, message, this.options.now()),
              };
              // Capacity affects every account of this provider+model, not its quota.
              if (circuit) return { kind: "failed", failure };
              break;
            }
            upstream.response = prelude.response;
            if (prelude.success) this.capacity.clear(provider, candidate.model);
          }
          if (response.ok) selected.accept();
          if (nativeNames !== null) upstream.response = remapNativeResponse(upstream.response, nativeNames);
          const passthrough = this.clientResponse(upstream);
          return {
            kind: "response",
            response:
              translation === null
                ? passthrough
                : await translation.toClient(passthrough),
            account: response.ok ? selected.account : null,
          };
        }
      }
      signal.throwIfAborted();
      return { kind: "failed", failure };
    }
  }

  private async discardUpstream(
    upstream: UpstreamResult,
    readDetail: boolean,
  ): Promise<string> {
    const reader = upstream.response.body?.getReader();
    if (reader === undefined) {
      upstream.controller.abort();
      upstream.release();
      return "";
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<string>((resolve) => {
      timeout = setTimeout(() => resolve(""), FAILURE_DISPOSAL_TIMEOUT_MS);
    });
    let detail = "";
    try {
      if (!readDetail) return detail;
      return await Promise.race([
        (async () => {
          const decoder = new TextDecoder();
          let bytes = 0;
          while (bytes < MAX_FAILURE_DETAIL_BYTES) {
            const chunk = await reader.read();
            if (chunk.done) break;
            const part = chunk.value.subarray(
              0,
              MAX_FAILURE_DETAIL_BYTES - bytes,
            );
            bytes += part.byteLength;
            detail += decoder.decode(part, { stream: true });
          }
          return (detail + decoder.decode()).trim();
        })().catch(() => detail.trim()),
        deadline,
      ]);
    } finally {
      upstream.controller.abort();
      await Promise.race([reader.cancel().catch(() => undefined), deadline]);
      clearTimeout(timeout);
      upstream.release();
    }
  }

  private async markAuthError(
    account: Account,
    rejected: AccountSecret,
    message: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (rejected.kind !== "oauth") {
      this.markError(account.id, message);
      return;
    }
    while (true) {
      signal.throwIfAborted();
      const existing = this.refreshes.get(account.id);
      if (existing !== undefined) {
        await abortable(
          existing.result.then(
            () => undefined,
            () => undefined,
          ),
          signal,
        );
        continue;
      }
      const flight: SecretFlight = {
        kind: "rejection-check",
        result: this.options.accounts
          .readSecret(account.id)
          .then((current) => {
            const backoff = this.refreshBackoffs.get(account.id);
            if (
              !signal.aborted &&
              current.kind === "oauth" &&
              current.accessToken === rejected.accessToken &&
              !(
                backoff?.kind === "rejected" &&
                backoff.accessToken === current.accessToken
              )
            ) {
              this.markError(account.id, message);
            }
          })
          .finally(() => {
            if (this.refreshes.get(account.id) === flight)
              this.refreshes.delete(account.id);
          }),
      };
      this.refreshes.set(account.id, flight);
      await abortable(flight.result, signal);
      return;
    }
  }

  private async select(
    provider: PoolProvider,
    candidateIds: ReadonlySet<string>,
    attempted: ReadonlySet<string>,
    family: ModelFamily,
    affinityKey: string | null,
    parentAffinityKey: string | null,
    previousAccountId: string | null,
    routing: RoutingAttempt,
    signal: AbortSignal,
    allowOverage = false,
  ): Promise<SelectedAccount | null> {
    const accounts = (await this.options.accounts.list()).sort(
      (left, right) => left.priority - right.priority,
    );
    signal.throwIfAborted();
    const now = this.options.now();
    const threshold = this.options.getSettings().switchThreshold;
    const available = accounts
      .filter((account) => account.provider === provider && account.enabled)
      .filter((account) => !this.isOpenAiCreditReserved(account, now))
      .map((account) => ({
        account,
        quota: this.options.quotas.get(account.id),
      }))
      .filter(({ quota }) => quota.error === null)
      .filter(({ quota }) => !allowOverage || hasUsableOverageCredits(quota))
      .filter(({ account, quota }) => !isSharedQuotaExhausted(quota, threshold, now, allowOverage || this.useOverage(account)));
    const eligible = available.filter(
      ({ account, quota }) => !isQuotaExhausted(quota, family, threshold, now, allowOverage || this.useOverage(account)),
    );
    const unattempted = eligible.filter(
      ({ account }) =>
        candidateIds.has(account.id) && !attempted.has(account.id),
    );
    const candidates = unattempted.filter(
      ({ quota }) => quota.heldUntil === null || quota.heldUntil <= now,
    );
    let binding =
      affinityKey === null ? undefined : this.affinityBindings.get(affinityKey);
    const boundAccountId =
      binding !== undefined && now - binding.lastUsedAt < AFFINITY_IDLE_TTL_MS
        ? binding.accountId
        : null;
    const bound =
      boundAccountId !== null
        ? eligible.find(({ account }) => account.id === boundAccountId)
        : undefined;
    let inherited: (typeof candidates)[number] | undefined;
    if (bound === undefined && parentAffinityKey !== null) {
      const parent = this.affinityBindings.get(parentAffinityKey);
      if (
        parent !== undefined &&
        now - parent.lastUsedAt < AFFINITY_IDLE_TTL_MS
      ) {
        inherited = unattempted.find(
          ({ account }) => account.id === parent.accountId,
        );
      }
    }
    let active = routing.background ? undefined : this.activeAccounts.get(provider);
    const activeAccount = eligible.find(
      ({ account }) => account.id === active?.accountId,
    );
    const anchorId = previousAccountId ?? boundAccountId ?? active?.accountId;
    const anchorIndex = accounts.findIndex(
      (account) => account.id === anchorId,
    );
    const ordered = [
      ...accounts.slice(anchorIndex + 1),
      ...accounts.slice(0, anchorIndex + 1),
    ];
    const next = ordered
      .map((account) =>
        candidates.find((candidate) => candidate.account.id === account.id),
      )
      .find((candidate) => candidate !== undefined);
    const selected =
      bound !== undefined && unattempted.includes(bound)
        ? bound
        : (inherited ??
          (boundAccountId === null &&
          previousAccountId === null &&
          activeAccount !== undefined &&
          unattempted.includes(activeAccount)
            ? activeAccount
            : next) ??
          null);
    if (selected === null) return null;
    if (routing.active === null)
      routing.pinnedAccountId = boundAccountId ?? inherited?.account.id ?? null;
    if (affinityKey !== null && binding === undefined) {
      binding = { accountId: selected.account.id, lastUsedAt: now };
      this.affinityBindings.set(affinityKey, binding);
    }
    if (binding !== undefined && binding.accountId === selected.account.id) {
      binding.lastUsedAt = now;
      if (affinityKey !== null) {
        this.affinityBindings.delete(affinityKey);
        this.affinityBindings.set(affinityKey, binding);
      }
    }
    while (this.affinityBindings.size > MAX_AFFINITY_BINDINGS) {
      const oldest = this.affinityBindings.keys().next();
      if (!oldest.done) {
        this.affinityBindings.delete(oldest.value);
        this.options.affinity.removeBinding(oldest.value);
      }
    }
    if (active === undefined && !routing.background) {
      active = { accountId: selected.account.id };
      this.activeAccounts.set(provider, active);
    }
    const shared = active;
    routing.binding ??= binding ?? null;
    routing.active ??= shared ?? null;
    const familyDetour = (accountId: string | null) =>
      available.some(({ account }) => account.id === accountId) &&
      !eligible.some(({ account }) => account.id === accountId);
    const rebind =
      affinityKey !== null &&
      !familyDetour(boundAccountId) &&
      (bound === undefined ||
        bound.account.id === selected.account.id ||
        (binding === routing.binding && attempted.has(bound.account.id)));
    const advance =
      shared !== undefined &&
      !familyDetour(shared.accountId) &&
      (activeAccount === undefined ||
        shared.accountId === selected.account.id ||
        (shared === routing.active && attempted.has(shared.accountId)));
    return {
      ...selected,
      keepAffinity: selected.account.id === routing.pinnedAccountId,
      accept: () => {
        if (rebind && this.affinityBindings.get(affinityKey) === binding) {
          const accepted = {
            accountId: selected.account.id,
            lastUsedAt: this.options.now(),
          };
          this.options.affinity.putBinding(affinityKey, accepted);
          this.affinityBindings.delete(affinityKey);
          this.affinityBindings.set(affinityKey, accepted);
        }
        if (advance && this.activeAccounts.get(provider) === shared) {
          this.options.affinity.putActiveAccount(provider, selected.account.id);
          this.activeAccounts.set(provider, { accountId: selected.account.id });
        }
      },
    };
  }

  private async freshSecret(
    account: Account,
    adapter: ProviderAdapter,
    use: SecretUse,
  ): Promise<AccountSecret> {
    while (true) {
      const existing = this.refreshes.get(account.id);
      if (existing !== undefined) {
        if (existing.kind === "rejection-check") {
          await existing.result;
          continue;
        }
        let secret: AccountSecret;
        try {
          secret = await existing.result;
        } catch (error) {
          const current = this.refreshes.get(account.id);
          if (current !== undefined && current !== existing) continue;
          throw error;
        }
        const current = this.refreshes.get(account.id);
        if (current !== undefined && current !== existing) continue;
        const backoff = this.refreshBackoffs.get(account.id);
        if (
          secret.kind === "oauth" &&
          backoff?.accessToken === secret.accessToken &&
          backoff.kind === "rejected"
        )
          continue;
        if (
          use.kind === "normal" ||
          secret.kind !== "oauth" ||
          secret.accessToken !== use.accessToken ||
          (existing.use.kind === "rejected" &&
            existing.use.accessToken === use.accessToken)
        ) {
          return secret;
        }
        continue;
      }
      const flight: Extract<SecretFlight, { kind: "refresh" }> = {
        kind: "refresh",
        use,
        result: this.options.accounts
          .readSecret(account.id)
          .then(async (secret) => {
            let backoff = this.refreshBackoffs.get(account.id);
            if (
              secret.kind !== "oauth" ||
              backoff?.accessToken !== secret.accessToken
            ) {
              this.refreshBackoffs.delete(account.id);
              backoff = undefined;
            }
            const explicitlyRejected =
              secret.kind === "oauth" &&
              use.kind === "rejected" &&
              secret.accessToken === use.accessToken;
            const forceRefresh =
              explicitlyRejected || backoff?.kind === "rejected";
            if (forceRefresh && secret.kind === "oauth") {
              flight.use = {
                kind: "rejected",
                accessToken: secret.accessToken,
              };
            }
            const error = this.options.quotas.get(account.id).error;
            if (error !== null) throw new Error(error);
            if (
              backoff !== undefined &&
              this.options.now() < backoff.retryAt &&
              (!explicitlyRejected || backoff.kind === "rejected")
            ) {
              if (
                !forceRefresh &&
                secret.kind === "oauth" &&
                secret.expiresAt !== null &&
                secret.expiresAt > this.options.now()
              ) {
                return secret;
              }
              throw backoff.error;
            }
            try {
              const result = await adapter.refreshSecret({
                account,
                secret,
                accounts: this.options.accounts,
                quotas: this.options.quotas,
                fetch: this.options.fetch,
                now: this.options.now,
                forceRefresh,
              });
              this.refreshBackoffs.delete(account.id);
              if (result.refreshed) {
                const quota = this.options.quotas.get(account.id);
                this.options.quotas.put({ ...quota, error: null });
              }
              return result.secret;
            } catch (error) {
              if (
                !(error instanceof TransientOAuthRefreshError) ||
                secret.kind !== "oauth"
              ) {
                this.refreshBackoffs.delete(account.id);
                throw error;
              }
              const delayMs = Math.min(
                MAX_REFRESH_BACKOFF_MS,
                Math.max(
                  backoff === undefined ? 1_000 : backoff.delayMs * 2,
                  error.retryAfterMs,
                ),
              );
              this.refreshBackoffs.delete(account.id);
              this.refreshBackoffs.set(account.id, {
                kind: forceRefresh ? "rejected" : "proactive",
                accessToken: secret.accessToken,
                retryAt: this.options.now() + delayMs,
                delayMs,
                error,
              });
              while (this.refreshBackoffs.size > MAX_REFRESH_BACKOFFS) {
                const oldest = this.refreshBackoffs.keys().next();
                if (!oldest.done) this.refreshBackoffs.delete(oldest.value);
              }
              if (
                !forceRefresh &&
                secret.expiresAt !== null &&
                secret.expiresAt > this.options.now()
              ) {
                return secret;
              }
              throw error;
            }
          })
          .finally(() => {
            if (this.refreshes.get(account.id) === flight)
              this.refreshes.delete(account.id);
          }),
      };
      this.refreshes.set(account.id, flight);
      return flight.result;
    }
  }

  private async fetchUpstream(
    request: Request,
    body: Uint8Array,
    account: Account,
    secret: AccountSecret,
    adapter: ProviderAdapter,
  ): Promise<UpstreamResult> {
    const controller = new AbortController();
    const abortFromRequest = () => controller.abort(request.signal.reason);
    this.activeControllers.add(controller);
    this.increment(account.id);
    if (request.signal.aborted) abortFromRequest();
    else
      request.signal.addEventListener("abort", abortFromRequest, {
        once: true,
      });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      request.signal.removeEventListener("abort", abortFromRequest);
      this.activeControllers.delete(controller);
      this.decrement(account.id);
    };
    try {
      const upstreamBody = new ArrayBuffer(body.byteLength);
      new Uint8Array(upstreamBody).set(body);
      const url = adapter.upstreamUrl(
        request,
        this.options.getSettings(),
        account,
      );
      const headers = adapter.requestHeaders(request.headers, account, secret);
      const localCursor = account.baseUrl === CURSOR_COMPOSER_URL && secret.kind === "api-key" && secret.apiKey === CURSOR_COMPOSER_CREDENTIAL;
      if (localCursor) {
        if (request.method !== "POST" || url.href !== `${CURSOR_COMPOSER_URL}/responses`)
          throw new UpstreamConnectionError("Cursor Composer only accepts the Responses endpoint.");
        const response = await cursorComposerResponse(body, controller.signal).catch((cause: unknown) => {
          throw new UpstreamConnectionError("Cursor Composer local sign-in is unavailable.", { cause });
        });
        return { response, controller, release };
      }
      const localGrok = account.baseUrl === GROK_BUILD_URL && secret.kind === "api-key" && secret.apiKey === GROK_BUILD_CREDENTIAL;
      if (localGrok) {
        if (request.method !== "POST" || url.href !== `${GROK_BUILD_URL}/responses`)
          throw new UpstreamConnectionError("Grok Build only accepts the Responses endpoint.");
        const native = await grokBuildHeaders().catch((cause: unknown) => {
          throw new UpstreamConnectionError("Grok Build local sign-in is unavailable.", { cause });
        });
        controller.signal.throwIfAborted();
        for (const [name, value] of Object.entries(native)) headers.set(name, value);
      }
      const response = await this.options
        .fetch(url, {
          ...(localGrok ? { redirect: "error" as const } : {}),
          method: request.method,
          headers,
          ...(request.method === "GET" || request.method === "HEAD"
            ? {}
            : { body: upstreamBody }),
          signal: controller.signal,
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted)
            this.options.onUpstreamError(adapter.provider, cause);
          throw new UpstreamConnectionError("Upstream connection failed.", {
            cause,
          });
        });
      return { response, controller, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  private clientResponse(upstream: UpstreamResult): Response {
    const headers = new Headers();
    for (const [name, value] of upstream.response.headers) {
      if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase()))
        headers.append(name, value);
    }
    if (upstream.response.body === null) {
      upstream.release();
      return new Response(null, {
        status: upstream.response.status,
        statusText: upstream.response.statusText,
        headers,
      });
    }
    const reader = upstream.response.body.getReader();
    const eventStream =
      upstream.response.headers
        .get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase() === "text/event-stream";
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            upstream.release();
            controller.close();
          } else controller.enqueue(chunk.value);
        } catch (error) {
          upstream.release();
          if (!eventStream) {
            controller.error(
              error instanceof Error ? error : new Error(String(error)),
            );
            return;
          }
          controller.enqueue(
            new TextEncoder().encode(
              `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: errorMessage(error) } })}\n\n`,
            ),
          );
          controller.close();
        }
      },
      async cancel() {
        upstream.controller.abort();
        await reader.cancel().catch(() => undefined);
        upstream.release();
      },
    });
    return new Response(body, {
      status: upstream.response.status,
      statusText: upstream.response.statusText,
      headers,
    });
  }

  private noEligibleResponse(
    accounts: readonly Account[],
    family: ModelFamily,
    adapter: ProviderAdapter,
  ): Response {
    if (!accounts.some((account) => account.enabled)) {
      return adapter.errorResponse(
        503,
        "Model Gateway has no enabled account",
      );
    }
    const now = this.options.now();
    const next = accounts
      .filter((account) => account.enabled)
      .flatMap((account) => {
        const quota = this.options.quotas.get(account.id);
        return [
          quota.heldUntil,
          quota.fiveHourResetAt,
          quota.sevenDayResetAt,
          ...quota.limitWindows.map((window) => window.resetAt),
          governingWeeklyResetAt(quota, family),
        ].filter((value): value is number => value !== null && value > now);
      })
      .sort((left, right) => left - right)[0];
    const retryAfter = Math.max(
      1,
      Math.ceil(((next ?? now + 1_000) - now) / 1_000),
    );
    return adapter.errorResponse(
      429,
      "No Model Gateway account is currently eligible.",
      { "retry-after": String(retryAfter) },
    );
  }

  private markError(accountId: string, message: string): void {
    const quota = this.options.quotas.get(accountId);
    this.options.quotas.put({ ...quota, error: message.slice(0, 1_000) });
  }

  private adapter(provider: PoolProvider): ProviderAdapter {
    const adapter = this.options.adapters.get(provider);
    if (adapter === undefined)
      throw new Error(`Missing ${provider} Model Gateway adapter.`);
    return adapter;
  }

  /** The adapter that talks to this account: API keys with a base URL use the key adapter. */
  private upstreamAdapter(account: Account): ProviderAdapter {
    if (account.baseUrl === undefined) return this.adapter(account.provider);
    const adapter = this.options.keyAdapters.get(account.provider);
    if (adapter === undefined)
      throw new Error(`Missing ${account.provider} key adapter.`);
    return adapter;
  }

  private increment(accountId: string): void {
    this.inFlightByAccount.set(
      accountId,
      (this.inFlightByAccount.get(accountId) ?? 0) + 1,
    );
  }

  private decrement(accountId: string): void {
    const next = Math.max(0, (this.inFlightByAccount.get(accountId) ?? 1) - 1);
    if (next === 0) this.inFlightByAccount.delete(accountId);
    else this.inFlightByAccount.set(accountId, next);
    if (this.inFlightCount() !== 0) return;
    for (const resolve of this.drainWaiters) resolve();
    this.drainWaiters.clear();
  }

  private inFlightCount(): number {
    let total = 0;
    for (const count of this.inFlightByAccount.values()) total += count;
    return total;
  }
}

export function createHub(options: {
  accounts: AccountStore;
  quotas: QuotaStore;
  affinity: PoolAffinityStore;
  routes: ThreadRouteStore;
  hubTokens: HubTokenStore;
  getSettings: () => HubSettings;
  fetch?: typeof fetch;
  now?: () => number;
  refreshUrl?: string;
  codexRefreshUrl?: string;
  codexUsageUrl?: string;
  importClaudeCredentials?: () => Promise<ImportedClaudeCredentials>;
  importCodexCredentials?: () => Promise<ImportedCodexCredentials>;
  usageUrl?: string;
  profileUrl?: string;
  usageRefreshIntervalMs?: number;
  drainTimeoutMs?: number;
  onAccountsChanged?: () => void;
  onUpstreamError?: (provider: PoolProvider, error: unknown) => void;
  onRouteChanged?: (threadId: string) => void;
  onDropped?: (threadId: string, dropped: string[], upstream: UpstreamKind) => void;
  jevTimeoutMs?: number;
  nativeClaudeCommand?: string;
}): AccountPoolHub {
  const adapters: ReadonlyMap<PoolProvider, ProviderAdapter> = new Map([
    [
      "claude",
      createClaudeAdapter({
        refreshUrl: options.refreshUrl ?? DEFAULT_REFRESH_URL,
        usageUrl: options.usageUrl ?? DEFAULT_USAGE_URL,
        profileUrl: options.profileUrl ?? DEFAULT_PROFILE_URL,
        importCredentials: options.importClaudeCredentials,
      }),
    ],
    [
      "codex",
      createCodexAdapter({
        refreshUrl: options.codexRefreshUrl ?? DEFAULT_CODEX_REFRESH_URL,
        usageUrl: options.codexUsageUrl ?? DEFAULT_CODEX_USAGE_URL,
        importCredentials: options.importCodexCredentials,
      }),
    ],
  ]);
  return new AccountPoolHub({
    accounts: options.accounts,
    quotas: options.quotas,
    affinity: options.affinity,
    routes: options.routes,
    hubTokens: options.hubTokens,
    getSettings: options.getSettings,
    adapters,
    keyAdapters: new Map(
      [...adapters].map(([provider, base]) => [
        provider,
        createKeyAdapter(provider, base),
      ]),
    ),
    fetch: options.fetch ?? fetch,
    now: options.now ?? Date.now,
    usageRefreshIntervalMs:
      options.usageRefreshIntervalMs ?? DEFAULT_USAGE_REFRESH_INTERVAL_MS,
    drainTimeoutMs: options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS,
    onAccountsChanged: options.onAccountsChanged ?? (() => {}),
    onUpstreamError: options.onUpstreamError ?? (() => {}),
    onRouteChanged: options.onRouteChanged ?? (() => {}),
    onDropped: options.onDropped ?? (() => {}),
    jevTimeoutMs: options.jevTimeoutMs ?? JEV_TIMEOUT_MS,
    nativeClaudeCommand: options.nativeClaudeCommand,
  });
}

/**
 * One chain entry's accounts, split into what one request body can serve. A
 * compatible key (one with a base URL) is its own group: it has its own vendor
 * and its own `<kind>:<label>` model map. The rest rotate as the Pooler did.
 */
function candidateGroups(accounts: readonly Account[]): Account[][] {
  const pooled = accounts.filter((account) => account.baseUrl === undefined);
  return [
    ...(pooled.length > 0 ? [pooled] : []),
    ...accounts
      .filter((account) => account.baseUrl !== undefined)
      .map((account) => [account]),
  ];
}

function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
}

function requestModel(json: unknown): string | null {
  return typeof json === "object" &&
    json !== null &&
    "model" in json &&
    typeof json.model === "string"
    ? json.model
    : null;
}

/**
 * Drops the query token and, for FX, its own ChatGPT login headers (S2) before
 * anything reaches the upstream. The upstream adapter then sets its own
 * authorization and chatgpt-account-id; FX's originator is replaced here.
 */
async function withoutClientCredentials(
  request: Request,
  harness: Harness,
): Promise<Request> {
  const url = new URL(request.url);
  if (!url.searchParams.has(TOKEN_QUERY) && harness !== "acp-fx")
    return request;
  url.searchParams.delete(TOKEN_QUERY);
  const headers = new Headers(request.headers);
  headers.delete("authorization");
  headers.delete("chatgpt-account-id");
  if (harness === "acp-fx") headers.set("originator", "bb");
  return new Request(url, {
    method: request.method,
    headers,
    signal: request.signal,
    body:
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : await request.arrayBuffer(),
  });
}

function readBearer(value: string | null): string | null {
  if (value === null) return null;
  return /^Bearer\s+(.+)$/iu.exec(value)?.[1] ?? null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fallbackCause(
  account: Account,
  category: FallbackCause["category"],
  status: number,
  message: string,
  at: number,
): FallbackCause {
  return {
    upstreamId: account.id,
    upstreamLabel: account.label,
    category,
    status,
    message,
    at,
  };
}

function waitForDelay(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    timeout.unref();
    const abort = () => {
      clearTimeout(timeout);
      resolve();
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    operation.then(
      (result) => {
        signal.removeEventListener("abort", abort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/** Pull-based stream over a generator; canceling it returns the generator. */
function streamFrom(
  chunks: AsyncGenerator<Uint8Array>,
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
}

/** Wraps a compatible key's thinking and reasoning for its client (fitReplay unwraps). */
async function wrapKeyResponse(response: Response, up: string): Promise<Response> {
  if (!response.ok || response.body === null) return response;
  const init = {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  };
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("text/event-stream"))
    return new Response(
      streamFrom(
        wrapKeySse(response.body as unknown as AsyncIterable<Uint8Array>, up),
      ),
      init,
    );
  if (!type.includes("json")) return response;
  const text = await response.text();
  const json = parseJson(new TextEncoder().encode(text));
  return new Response(wrapKeyOutput(json, up) ? JSON.stringify(json) : text, init);
}

/** The `response` of the terminal Responses event in a finished SSE body. */
async function completedResponse(
  body: ReadableStream<Uint8Array>,
): Promise<unknown> {
  const text = await new Response(body).text();
  for (const frame of text.replace(/\r\n?/gu, "\n").split("\n\n")) {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /u, ""))
      .join("\n");
    try {
      const event: unknown = JSON.parse(data);
      if (
        typeof event === "object" &&
        event !== null &&
        "type" in event &&
        "response" in event &&
        (event.type === "response.completed" ||
          event.type === "response.failed" ||
          event.type === "response.incomplete")
      )
        return event.response;
    } catch {
      // Not a JSON data frame.
    }
  }
  return null;
}

/** An upstream error response, re-shaped as the client protocol's error body. */
async function translatedError(
  client: ProviderAdapter,
  upstream: Response,
  name: string,
): Promise<Response> {
  const text = (await upstream.text().catch(() => "")).slice(
    0,
    MAX_FAILURE_DETAIL_BYTES,
  );
  let message = text.trim();
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      const error = "error" in parsed ? parsed.error : null;
      const detail =
        typeof error === "object" && error !== null && "message" in error
          ? error.message
          : "detail" in parsed
            ? parsed.detail
            : null;
      if (typeof detail === "string" && detail.length > 0) message = detail;
    }
  } catch {
    // Keep the raw text.
  }
  const retryAfter = upstream.headers.get("retry-after");
  return client.errorResponse(
    upstream.status,
    `${name}: ${message || `HTTP ${upstream.status}`}`,
    retryAfter === null ? {} : { "retry-after": retryAfter },
  );
}
