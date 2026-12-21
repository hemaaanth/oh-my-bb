import { z } from "zod";
import type { Account, ApiCreditGrant } from "../contracts.js";

export const OPENAI_API_BASE_URL = "https://api.openai.com/v1";
export const OPENAI_CREDIT_GRANTS_URL = "https://api.openai.com/dashboard/billing/credit_grants";

const grantRowSchema = z.object({
  grant_amount: z.number().nonnegative(),
  used_amount: z.number().nonnegative(),
  effective_at: z.number().nullish(),
  expires_at: z.number().nullish(),
}).passthrough();

const creditGrantsPayloadSchema = z.object({
  grants: z.object({
    data: z.array(z.unknown()),
  }).passthrough(),
}).passthrough();

export class OpenAiBillingSessionError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "OpenAiBillingSessionError";
  }
}

export function supportsOpenAiCredits(account: Pick<Account, "kind" | "baseUrl">): boolean {
  return account.kind === "api-key" && account.baseUrl === OPENAI_API_BASE_URL;
}

function toUnixMs(timestamp: number | null | undefined): number | null {
  if (timestamp === null || timestamp === undefined || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  return timestamp < 1_000_000_000_000 ? Math.round(timestamp * 1_000) : Math.round(timestamp);
}

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Parses active OpenAI credit grants from /dashboard/billing/credit_grants, oldest expiry first. */
export function parseOpenAiCreditGrants(payload: unknown, now = Date.now()): ApiCreditGrant[] | null {
  const parsed = creditGrantsPayloadSchema.safeParse(payload);
  if (!parsed.success) return null;
  const grants: ApiCreditGrant[] = [];
  for (const raw of parsed.data.grants.data) {
    const row = grantRowSchema.safeParse(raw);
    if (!row.success) return null;
    const { grant_amount, used_amount } = row.data;
    if (grant_amount <= 0) continue;
    const effectiveAt = toUnixMs(row.data.effective_at);
    if (effectiveAt !== null && effectiveAt > now) continue;
    const expiresAt = toUnixMs(row.data.expires_at);
    if (expiresAt !== null && expiresAt <= now) continue;
    const remainingUsd = roundUsd(Math.max(0, Math.min(grant_amount, grant_amount - used_amount)));
    // Inactive historical rows have no expiry date and $0.00 remaining; omit them from active grants.
    if (expiresAt === null && remainingUsd <= 0) continue;
    grants.push({
      grantedUsd: roundUsd(grant_amount),
      remainingUsd,
      expiresAt,
    });
  }
  return grants.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
}

export async function fetchOpenAiCreditGrants(
  fetcher: typeof fetch,
  sessionKey: string,
  organizationId?: string,
  now = Date.now(),
): Promise<ApiCreditGrant[] | null> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${sessionKey}`,
    accept: "application/json",
  };
  if (organizationId !== undefined) headers["openai-organization"] = organizationId;
  const response = await fetcher(OPENAI_CREDIT_GRANTS_URL, {
    headers,
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new OpenAiBillingSessionError(
      response.status,
      `OpenAI Billing session expired or rejected (HTTP ${response.status}). Renew with bb gateway account billing-connect.`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`OpenAI Billing request failed (HTTP ${response.status}).`);
  }
  return parseOpenAiCreditGrants(await response.json(), now);
}
