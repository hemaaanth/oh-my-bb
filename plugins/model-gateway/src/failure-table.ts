// One table for every upstream failure the hub handles. classifyResponse names
// the failure; FAILURE_TABLE says what the hub does about it. A new upstream
// quirk is one match line plus one row, not another branch in forwardEntry.
import type { Account, PoolProvider } from "./contracts.js";
import type { FallbackCause } from "./upstreams/store.js";

export type FailureClass =
  | "credit"
  | "quota"
  | "rate-limit"
  | "edge-html"
  | "auth-refresh"
  | "auth"
  | "transient"
  | "unavailable"
  | "plan-model"
  | "capacity"
  | "stall"
  | "connection"
  | "unreachable"
  | "native"
  | "refresh";

/** How long the account sits out. Stage 2 folds these into one Rest store. */
export type FailureHold = "credit-bench" | "quota-reset" | "retry-after" | "edge-page" | null;

export interface FailureRule {
  /** Whose fault: this account, the model on every account, or this request. */
  scope: "account" | "model" | "request";
  /** Recorded as the fallback cause. Null records none. */
  category: FallbackCause["category"] | null;
  /** Status the harness sees. Null passes the upstream status through. */
  status: number | null;
  hold: FailureHold;
  /** Leave the account out of this entry's reset-time estimate. */
  rejects: boolean;
  /** One in-place retry on the same account before moving on. */
  retry: "pace" | "once" | "refresh" | null;
  /** "always" ends this chain entry. "pinned" ends it when the account is pinned. */
  endsEntry: "always" | "pinned" | "never";
  /** Read the upstream error body for the message. */
  readDetail: boolean;
  /** Mark the account's credentials as rejected when no retry fixed it. */
  marksAuth: boolean;
  message: (facts: MessageFacts) => string;
}

export interface MessageFacts {
  detail: string;
  label: string;
  upstreamName: string;
  status: number | null;
  model: string | null;
}

const upstreamHttp = (f: MessageFacts) =>
  f.detail || `${f.upstreamName} returned HTTP ${f.status}.`;
const unreachable = (f: MessageFacts) => `Model Gateway could not reach ${f.upstreamName}.`;

const rule = (overrides: Partial<FailureRule> & Pick<FailureRule, "message">): FailureRule => ({
  scope: "account",
  category: "availability",
  status: null,
  hold: null,
  rejects: false,
  retry: null,
  endsEntry: "never",
  readDetail: true,
  marksAuth: false,
  ...overrides,
});

export const FAILURE_TABLE: Readonly<Record<FailureClass, FailureRule>> = {
  // API key with no money left: sit out 30 minutes.
  credit: rule({ category: null, status: 429, hold: "credit-bench", rejects: true,
    message: (f) => f.detail || `${f.label} is out of credit.` }),
  // 429 whose quota headers say the window is used up: sit out until reset.
  quota: rule({ category: "rate-limit", status: 429, hold: "quota-reset", rejects: true, readDetail: false,
    message: (f) => `${f.label} is out of quota.` }),
  // Any other 429: hold for retry-after, wait once inline when short.
  "rate-limit": rule({ category: "rate-limit", status: 429, hold: "retry-after", retry: "pace", endsEntry: "pinned",
    message: (f) => f.detail || `${f.label} is rate limited.` }),
  // An edge proxy's HTML 401/403 is an outage, not bad credentials.
  "edge-html": rule({ status: 503, hold: "edge-page",
    message: (f) => `${f.upstreamName} returned an HTML HTTP ${f.status} error page; retry after the temporary hold.` }),
  // OAuth 401: refresh the token once, then mark the account.
  "auth-refresh": rule({ category: "authentication", retry: "refresh", marksAuth: true, message: upstreamHttp }),
  auth: rule({ category: "authentication", marksAuth: true, message: upstreamHttp }),
  // Subscription 408/5xx/529: retry once after a short pause.
  transient: rule({ retry: "once", message: upstreamHttp }),
  unavailable: rule({ message: upstreamHttp }),
  // A ChatGPT plan without this model: the next account may have it.
  "plan-model": rule({ message: upstreamHttp }),
  // A Responses stream at capacity: every account of this model is out.
  capacity: rule({ scope: "model", status: 503, endsEntry: "always",
    message: (f) => `${f.model ?? "Selected model"} is at capacity.` }),
  stall: rule({ status: 503,
    message: () => "Upstream Responses stream stalled or disconnected before output." }),
  // No HTTP answer at all. Subscriptions retry once.
  connection: rule({ category: "transport", status: 502, retry: "once", message: unreachable }),
  unreachable: rule({ category: "transport", status: 502, message: unreachable }),
  // The native Claude binary failed to prepare the request.
  native: rule({ scope: "request", category: "transport", status: 503, message: (f) => f.detail }),
  // An OAuth refresh failed for a temporary reason.
  refresh: rule({ status: 503, message: (f) => f.detail }),
};

export interface ResponseFacts {
  status: number;
  headers: Headers;
  /** The first 4 KiB of the body when bodyNeeded said so, else "". */
  body: string;
  accountKind: Account["kind"];
  provider: PoolProvider;
  /** The adapter's quota headers say the window is used up. */
  quotaRejected: boolean;
}

const TRANSIENT_STATUSES = new Set([408, 500, 502, 503, 504, 529]);

// Error bodies that mean "this key has no money left", across vendors:
// OpenAI `insufficient_quota` and `credit_balance_exhausted`, Anthropic "credit balance is too low", Moonshot
// `exceeded_current_quota_error`, and the generic balance/billing wording.
const CREDIT_EXHAUSTED =
  /insufficient_quota|credit_balance_exhausted|exceeded_current_quota|credit balance|insufficient (?:balance|credits?|funds)|balance is (?:too low|insufficient)|payment required|billing/iu;
const PLAN_MODEL_MISSING = /model_not_found|model is not supported when using Codex with a ChatGPT account/u;
const HTML_PAGE = /^\s*(?:<!doctype\s+html\b|<html\b)/iu;

/** Whether classifyResponse reads the body for this status. */
export function bodyNeeded(status: number, accountKind: Account["kind"], provider: PoolProvider): boolean {
  return status === 401 || status === 403 ||
    (status === 400 && (provider === "codex" || accountKind === "api-key")) ||
    (status === 429 && accountKind === "api-key");
}

/** The failure an error response is, in match order. Null passes it to the harness. */
export function classifyResponse(f: ResponseFacts): FailureClass | null {
  if (f.accountKind === "api-key" &&
    (f.status === 402 || ([400, 403, 429].includes(f.status) && CREDIT_EXHAUSTED.test(f.body)))) return "credit";
  if (f.status === 429) return f.quotaRejected ? "quota" : "rate-limit";
  if (f.status === 401 || f.status === 403) {
    if (f.headers.get("content-type")?.toLowerCase().includes("text/html") || HTML_PAGE.test(f.body)) return "edge-html";
    return f.status === 401 && f.accountKind === "oauth" ? "auth-refresh" : "auth";
  }
  if (TRANSIENT_STATUSES.has(f.status)) return f.accountKind === "oauth" ? "transient" : "unavailable";
  if (f.status === 404 && f.accountKind === "api-key") return "unavailable";
  if (f.status === 400 && f.provider === "codex" && PLAN_MODEL_MISSING.test(f.body)) return "plan-model";
  return null;
}

export function isHtmlErrorPage(text: string): boolean {
  return HTML_PAGE.test(text);
}

export interface FailureSummary {
  status: number;
  message: string;
  headers: Record<string, string>;
  cause?: FallbackCause;
}

export interface FailureFacts {
  account: Account;
  upstreamName: string;
  model: string | null;
  /** The upstream's HTTP status, or null when no response came. */
  upstreamStatus: number | null;
  detail: string;
  /** When the account (or model) is usable again, or null when unknown. */
  until: number | null;
  /** The upstream's retry-after header, used when `until` is null. */
  retryAfter: string | null;
  now: number;
}

/** The failure the harness sees when no later account or entry serves the request. */
export function buildFailure(failureClass: FailureClass, f: FailureFacts): FailureSummary {
  const row = FAILURE_TABLE[failureClass];
  const status = row.status ?? f.upstreamStatus ?? 502;
  const message = row.message({
    detail: f.detail,
    label: f.account.label,
    upstreamName: f.upstreamName,
    status: f.upstreamStatus,
    model: f.model,
  });
  const retryAfter = f.until !== null
    ? String(Math.max(0, Math.ceil((f.until - f.now) / 1_000)))
    : f.retryAfter;
  return {
    status,
    message,
    headers: retryAfter === null ? {} : { "retry-after": retryAfter },
    cause: row.category === null
      ? undefined
      : fallbackCause(f.account, row.category, f.upstreamStatus ?? status, message, f.now),
  };
}

export function fallbackCause(
  account: Account,
  category: FallbackCause["category"],
  status: number,
  message: string,
  at: number,
): FallbackCause {
  return { upstreamId: account.id, upstreamLabel: account.label, category, status, message, at };
}

const PEEK_TIMEOUT_MS = 1_000;

/** The first 4 KiB of the body, read from a clone within a short timeout. */
export async function peekBody(response: Response): Promise<string> {
  // Always cancel the clone: an unread tee branch keeps the upstream open.
  const reader = response.clone().body?.getReader();
  if (reader === undefined) return "";
  const decoder = new TextDecoder();
  let text = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), PEEK_TIMEOUT_MS);
  });
  try {
    while (text.length < 4_096) {
      const chunk = await Promise.race([reader.read(), timeout]);
      if (chunk === null || chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    // An unreadable body matches nothing.
  } finally {
    clearTimeout(timer);
    // Not awaited: a tee branch's cancel settles only once the other branch cancels too.
    void reader.cancel().catch(() => undefined);
  }
  return text;
}
