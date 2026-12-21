// Ported from the core Account Pooler (account-pool), MIT, Michael Yong 2026.
import { z } from "zod";
import {
  autoSchema,
  chainsSchema,
  threadChainsSchema,
  DEFAULT_AUTO,
  DEFAULT_CHAINS,
  DEFAULT_MODEL_MAP,
  KEY_LABEL,
  modelMapSchema,
  modelRoutesSchema,
} from "./chain.js";

export const DEFAULT_MODEL_GATEWAY_CONFIG = {
  anthropicUpstreamBaseUrl: "https://api.anthropic.com",
  codexUpstreamBaseUrl: "https://chatgpt.com/backend-api/codex",
  switchThreshold: 0.98,
};

const httpUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  }, "Must be an HTTP or HTTPS URL.");

const switchThresholdSchema = z
  .number()
  .positive("Must be greater than 0.")
  .max(1, "Must be at most 1.");

export const accountPoolConfigSchema = z
  .object({
    anthropicUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_MODEL_GATEWAY_CONFIG.anthropicUpstreamBaseUrl,
    ),
    codexUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_MODEL_GATEWAY_CONFIG.codexUpstreamBaseUrl,
    ),
    switchThreshold: switchThresholdSchema.default(
      DEFAULT_MODEL_GATEWAY_CONFIG.switchThreshold,
    ),
    allowClaudeOAuthAcrossHarnesses: z.boolean().default(false),
    xUsageRefresh: z.boolean().default(false),
    antigravityUsageRefresh: z.boolean().default(false),
    openaiCreditReserveUsd: z.number().nonnegative().default(0),
    useCodexOverageCredits: z.boolean().default(false),
    chains: chainsSchema.default(DEFAULT_CHAINS),
    threadChains: threadChainsSchema.default({}),
    modelMap: modelMapSchema.default(DEFAULT_MODEL_MAP),
    modelRoutes: modelRoutesSchema.default({}),
    auto: autoSchema.default(DEFAULT_AUTO),
  })
  .strict();

export type AccountPoolConfig = z.infer<typeof accountPoolConfigSchema>;

export const accountPoolConfigSetInputSchema = z
  .object({
    anthropicUpstreamBaseUrl: httpUrlSchema.optional(),
    codexUpstreamBaseUrl: httpUrlSchema.optional(),
    switchThreshold: switchThresholdSchema.optional(),
    allowClaudeOAuthAcrossHarnesses: z.boolean().optional(),
    xUsageRefresh: z.boolean().optional(),
    antigravityUsageRefresh: z.boolean().optional(),
    openaiCreditReserveUsd: z.number().nonnegative().optional(),
    useCodexOverageCredits: z.boolean().optional(),
    chains: chainsSchema.optional(),
    threadChains: threadChainsSchema.optional(),
    modelMap: modelMapSchema.optional(),
    modelRoutes: modelRoutesSchema.optional(),
    auto: autoSchema.optional(),
  })
  .strict();

export type AccountPoolConfigSetInput = z.infer<
  typeof accountPoolConfigSetInputSchema
>;

export interface AccountPoolConfigController {
  get: () => AccountPoolConfig;
  set: (input: AccountPoolConfigSetInput) => Promise<AccountPoolConfig>;
}

export const providerSchema = z.enum(["claude", "codex"]);
export type PoolProvider = z.infer<typeof providerSchema>;
export const accountKindSchema = z.enum(["oauth", "api-key"]);
export const modelFamilySchema = z.enum([
  "fable",
  "sonnet",
  "opus",
  "haiku",
  "other",
]);

export type ModelFamily = z.infer<typeof modelFamilySchema>;

export const familyQuotaSchema = z
  .object({
    utilization: z.number().nullable(),
    resetAt: z.number().int().nullable(),
    status: z.string().nullable(),
    observedAt: z.number().int(),
    source: z.enum(["header", "usage"]),
  })
  .strict();

export type FamilyQuota = z.infer<typeof familyQuotaSchema>;

export const familyWeeklySchema = z
  .object({
    fable: familyQuotaSchema.nullable(),
    sonnet: familyQuotaSchema.nullable(),
    opus: familyQuotaSchema.nullable(),
    haiku: familyQuotaSchema.nullable(),
    other: familyQuotaSchema.nullable(),
  })
  .strict();

export type FamilyWeekly = z.infer<typeof familyWeeklySchema>;

export const limitWindowSlotSchema = z.enum(["primary", "secondary"]);

export type LimitWindowSlot = z.infer<typeof limitWindowSlotSchema>;

export const limitWindowSchema = z
  .object({
    slot: limitWindowSlotSchema,
    windowMinutes: z.number().int().positive().nullable(),
    utilization: z.number().nullable(),
    resetAt: z.number().int().nullable(),
    status: z.string().nullable(),
    observedAt: z.number().int(),
    source: z.enum(["header", "usage"]),
  })
  .strict();

export type LimitWindow = z.infer<typeof limitWindowSchema>;

/**
 * One-off ChatGPT credits that reset a usage limit to zero. `available` is the
 * count ChatGPT shows. `usable` mirrors `applicable_available_count`, which
 * ChatGPT's own app does not read, so the UI does not show it.
 */
export const resetCreditsSchema = z
  .object({
    available: z.number().int().nonnegative(),
    usable: z.number().int().nonnegative(),
  })
  .strict();

export type ResetCredits = z.infer<typeof resetCreditsSchema>;

export const overageCreditsSchema = z.object({
  hasCredits: z.boolean(),
  unlimited: z.boolean(),
  balance: z.number().nonnegative().nullable(),
  overageLimitReached: z.boolean(),
}).strict();
export type OverageCredits = z.infer<typeof overageCreditsSchema>;

export const apiCreditGrantSchema = z.object({
  grantedUsd: z.number().nonnegative(), remainingUsd: z.number().nonnegative(), expiresAt: z.number().int().nullable(),
}).strict();
export type ApiCreditGrant = z.infer<typeof apiCreditGrantSchema>;
export const apiCreditSnapshotSchema = z.object({
  organizationName: z.string().trim().min(1).max(120),
  ownerAccountId: z.string().uuid().optional(),
  observedAt: z.number().int().nonnegative(),
  source: z.enum(["snapshot", "billing"]).optional(),
  error: z.string().trim().min(1).max(200).optional(),
  grants: z.array(apiCreditGrantSchema.refine((grant) =>
    grant.grantedUsd > 0 && grant.remainingUsd <= grant.grantedUsd)).max(100),
}).strict();
export type ApiCreditSnapshot = z.infer<typeof apiCreditSnapshotSchema>;

export const xUsageSnapshotSchema = z.object({
  plan: z.string().trim().min(1).max(40),
  weeklyUtilization: z.number().min(0).max(1),
  resetDate: z.string().date().optional(),
  resetAt: z.number().int().nonnegative().optional(),
  observedAt: z.number().int().nonnegative(),
  extraSpentUsd: z.number().nonnegative().optional(),
  extraBalanceUsd: z.number().optional(),
  source: z.literal("grok").optional(),
  /** Signed-in Grok account, read from the Grok CLI login. */
  email: z.string().email().optional(),
}).strict();
export type XUsageSnapshot = z.infer<typeof xUsageSnapshotSchema>;
export const antigravityUsageSnapshotSchema = z.object({
  /** The agy report names no plan. Older snapshots stored a placeholder here. */
  plan: z.string().trim().min(1).max(80).optional(),
  observedAt: z.number().int().nonnegative(),
  source: z.literal("agy").optional(),
  /** Signed-in Google account, read from the agy sign-in log line. */
  email: z.string().email().optional(),
  groups: z.array(z.object({
    name: z.string().trim().min(1).max(60),
    weeklyUtilization: z.number().min(0).max(1),
    resetAt: z.number().int().nonnegative().optional(),
    /** Present only when agy reports a five-hour bucket for the group. */
    fiveHourUtilization: z.number().min(0).max(1).optional(),
    fiveHourResetAt: z.number().int().nonnegative().optional(),
  }).strict()).min(1).max(8),
}).strict();
export type AntigravityUsageSnapshot = z.infer<typeof antigravityUsageSnapshotSchema>;

export const apiCreditBenefitSchema = z.object({
  organizationId: z.string().uuid(), organizationName: z.string().min(1),
  monthlyUsd: z.number().nonnegative(), remainingUsd: z.number().nonnegative().nullable().default(null), nextGrantAt: z.number().int().nullable(),
  /** Unexpired subscription grants, oldest expiry first. Empty when the balance is unknown. */
  grants: z.array(apiCreditGrantSchema).default([]),
  heldReason: z.string().nullable(),
}).strict();
export type ApiCreditBenefit = z.infer<typeof apiCreditBenefitSchema>;

export const apiSpendSchema = z.object({
  balanceUsd: z.number().nullable(),
  keySpentUsd: z.number().nonnegative(),
  keyLimitUsd: z.number().nonnegative().nullable(),
  observedAt: z.number().int(),
}).strict();
export type ApiSpend = z.infer<typeof apiSpendSchema>;

export const accountSchema = z
  .object({
    id: z.string().uuid(),
    provider: providerSchema,
    kind: accountKindSchema,
    label: z.string().min(1),
    email: z.string().email().nullable(),
    accountUuid: z.string().uuid().nullable().default(null),
    codexAccountId: z.string().min(1).optional(),
    subscriptionType: z.string().nullable(),
    rateLimitTier: z.string().nullable(),
    enabled: z.boolean(),
    priority: z.number().int(),
    createdAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable().default(null),
    lastUsedHostId: z.string().min(1).nullable().default(null),
    /** API-key upstreams other than api.anthropic.com: where the key is sent (P4). */
    baseUrl: httpUrlSchema.optional(),
  })
  .strict();

export type Account = z.infer<typeof accountSchema>;

export const oauthSecretSchema = z
  .object({
    kind: z.literal("oauth"),
    accessToken: z.string().min(1),
    billingConsoleSessionKey: z.string().min(1).regex(/^[^;\s]+$/u).optional(),
    billingSessionKey: z.string().min(1).regex(/^[^;\s]+$/u).optional(),
    refreshToken: z.string().min(1),
    expiresAt: z.number().int().positive().nullable(),
    idToken: z.string().min(1).optional(),
  })
  .strict();

export const apiKeySecretSchema = z
  .object({
    kind: z.literal("api-key"),
    apiKey: z.string().min(1),
    billingSessionKey: z.string().min(1).regex(/^[^;\s]+$/u).optional(),
    billingOrganizationId: z.string().min(1).regex(/^org-[A-Za-z0-9_-]+$/u).optional(),
  })
  .strict();

export const accountSecretSchema = z.discriminatedUnion("kind", [
  oauthSecretSchema,
  apiKeySecretSchema,
]);

export type AccountSecret = z.infer<typeof accountSecretSchema>;

export const quotaSchema = z
  .object({
    accountId: z.string().uuid(),
    fiveHourUtilization: z.number().nullable(),
    fiveHourResetAt: z.number().int().nullable(),
    fiveHourStatus: z.string().nullable(),
    sevenDayUtilization: z.number().nullable(),
    sevenDayResetAt: z.number().int().nullable(),
    sevenDayStatus: z.string().nullable(),
    representativeClaim: z.string().nullable(),
    familyWeekly: familyWeeklySchema,
    limitWindows: z.array(limitWindowSchema),
    resetCredits: resetCreditsSchema.nullable(),
    overageCredits: overageCreditsSchema.nullable().default(null),
    apiCreditBenefit: apiCreditBenefitSchema.nullable().default(null),
    observedAt: z.number().int().nullable(),
    heldUntil: z.number().int().nullable(),
    error: z.string().nullable(),
  })
  .strict();

export type AccountQuota = z.infer<typeof quotaSchema>;

export const accountSummarySchema = accountSchema.extend({
  lastUsedHostName: z.string().min(1).nullable(),
  fiveHourUtilization: z.number().nullable(),
  fiveHourResetAt: z.number().int().nullable(),
  fiveHourStatus: z.string().nullable(),
  sevenDayUtilization: z.number().nullable(),
  sevenDayResetAt: z.number().int().nullable(),
  sevenDayStatus: z.string().nullable(),
  representativeClaim: z.string().nullable(),
  familyWeekly: familyWeeklySchema,
  limitWindows: z.array(limitWindowSchema),
  resetCredits: resetCreditsSchema.nullable(),
  overageCredits: overageCreditsSchema.nullable().default(null),
  apiCreditBenefit: apiCreditBenefitSchema.nullable().default(null),
  apiSpend: apiSpendSchema.nullable().optional(),
  apiCreditSnapshot: apiCreditSnapshotSchema.optional(),
  observedAt: z.number().int().nullable(),
  heldUntil: z.number().int().nullable(),
  error: z.string().nullable(),
  inFlight: z.number().int().nonnegative(),
  status: z.enum(["disabled", "ready", "held", "exhausted", "error"]),
});

export type AccountSummary = z.infer<typeof accountSummarySchema>;

export const hubTokenSummarySchema = z
  .object({
    hostId: z.string().min(1),
    hostName: z.string().min(1).nullable(),
    mintedAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type HubTokenSummary = z.infer<typeof hubTokenSummarySchema>;

export const routedThreadStatusSchema = z
  .object({
    threadId: z.string().min(1),
    hostId: z.string().min(1),
    hostName: z.string().min(1).nullable(),
    routedAt: z.number().int().nonnegative(),
    localClaudeStatus: z.enum(["unauthenticated", "expired", "proxied"]),
  })
  .strict();

export type RoutedThreadStatus = z.infer<typeof routedThreadStatusSchema>;

export const statusSchema = z
  .object({
    route: z.string(),
    enabledAccountCount: z.number().int().nonnegative(),
    inFlight: z.number().int().nonnegative(),
    capacityCooldowns: z.array(z.object({
      provider: z.string(), model: z.string(), failures: z.number().int(), retryAt: z.number().int(),
    }).strict()).optional(),
    accepting: z.boolean(),
    hosts: z.array(hubTokenSummarySchema),
    routedThreadsWithoutLocalLogin: z.array(routedThreadStatusSchema),
    accounts: z.array(accountSummarySchema),
    routing: z.object({ claude: z.boolean(), codex: z.boolean() }).strict(),
  })
  .strict();

export type PoolStatus = z.infer<typeof statusSchema>;

export const accountAddInputSchema = z
  .object({
    provider: providerSchema,
    source: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("import") }).strict(),
      z
        .object({ kind: z.literal("api-key"), apiKey: z.string().min(1) })
        .strict(),
    ]),
    label: z.string().min(1).nullable(),
    priority: z.number().int(),
  })
  .strict();

export type AccountAddInput = z.infer<typeof accountAddInputSchema>;

/** `bb gateway key add` (P4). `claude-key` uses anthropicUpstreamBaseUrl; the others need a base URL. */
export const keyAddInputSchema = z
  .object({
    kind: z.enum([
      "claude-key",
      "anthropic-compatible-key",
      "responses-compatible-key",
    ]),
    label: z
      .string()
      .regex(KEY_LABEL, "Labels use letters, digits, '.', '_' and '-' only."),
    baseUrl: httpUrlSchema.optional(),
    apiKey: z.string().min(1),
    priority: z.number().int(),
  })
  .strict()
  .refine(
    (input) => (input.kind === "claude-key") === (input.baseUrl === undefined),
    "claude-key takes no --base-url; anthropic-compatible-key and responses-compatible-key need one.",
  );

export type KeyAddInput = z.infer<typeof keyAddInputSchema>;

export const loginStartSchema = z
  .object({
    sessionId: z.string().uuid(),
    authorizeUrl: z.string().url(),
  })
  .strict();

export const loginCompleteInputSchema = z
  .object({
    sessionId: z.string().uuid(),
    pasted: z.string().trim().min(1),
  })
  .strict();

export const codexLoginStartSchema = z
  .object({
    sessionId: z.string().uuid(),
    verificationUri: z.string().url(),
    userCode: z.string().min(1),
    expiresAt: z.number().int().positive(),
    intervalMs: z.number().int().positive(),
  })
  .strict();

export const codexLoginPollInputSchema = z
  .object({ sessionId: z.string().uuid() })
  .strict();

export const codexLoginCancelSchema = z
  .object({ cancelled: z.boolean() })
  .strict();

export const codexLoginPollSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }).strict(),
  z
    .object({ status: z.literal("complete"), account: accountSummarySchema })
    .strict(),
  z.object({ status: z.literal("error"), message: z.string().min(1) }).strict(),
]);

export const accountIdInputSchema = z
  .object({ id: z.string().uuid() })
  .strict();

export const accountPriorityInputSchema = z
  .object({ accountId: z.string().uuid(), priority: z.number().int() })
  .strict();

export const accountReorderInputSchema = z
  .object({
    provider: providerSchema,
    accountIds: z.array(z.string().uuid()).min(1),
  })
  .strict();

/** `bb gateway routing` targets: the two pooled providers plus the ACP harnesses and Pi. */
export const routingTargetSchema = z.enum([
  ...providerSchema.options,
  "acp-omp",
  "acp-fx",
  "acp-nanocodex",
  "acp-prime-agent",
  "pi",
]);
export type RoutingTarget = z.infer<typeof routingTargetSchema>;

export const routingSetInputSchema = z
  .object({ provider: routingTargetSchema, enabled: z.boolean() })
  .strict();

export const tokenRotateInputSchema = z
  .object({ machine: z.string().min(1) })
  .strict();

export const bypassInputSchema = z
  .object({ threadId: z.string().min(1), bypassed: z.boolean() })
  .strict();

export const bypassResultSchema = bypassInputSchema;
