// Ported from the core Account Pooler (account-pool), MIT, Michael Yong 2026.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  accountAddInputSchema,
  accountPoolConfigSchema,
  accountPoolConfigSetInputSchema,
  accountIdInputSchema,
  accountPriorityInputSchema,
  accountReorderInputSchema,
  accountSchema,
  accountSummarySchema,
  bypassInputSchema,
  bypassResultSchema,
  codexLoginCancelSchema,
  codexLoginPollInputSchema,
  codexLoginPollSchema,
  codexLoginStartSchema,
  hubTokenSummarySchema,
  keyAddInputSchema,
  loginCompleteInputSchema,
  loginStartSchema,
  statusSchema,
  tokenRotateInputSchema,
  routingSetInputSchema,
  routingTargetSchema,
  xUsageSnapshotSchema,
  antigravityUsageSnapshotSchema,
  type AccountPoolConfigController,
  type KeyAddInput,
  type RoutingTarget,
} from "./contracts.js";

import {
  autoLadder,
  CHATGPT_OVERAGE_ENTRY,
  chainEntryBlock,
  chainEntryOptions,
  entryTitle,
  expandChain,
  chainEntrySchema,
  harnessSchema,
  mapModel,
  modelMapKeySchema,
  upstreamKind,
  upstreamKindSchema,
  type Harness,
} from "./chain.js";
import { ACCOUNT_POOL_BLOCKED_STATUS_MESSAGE } from "./coexistence.js";
import {
  setAuto,
  setChain,
  setModelMapEntry,
  setThreadChain,
  type PoolOperations,
} from "./operations.js";
import { setupGuides, hostSetupFiles } from "./setup.js";
import type { ClaudeOAuthLogin } from "./upstreams/oauth-login.js";
import type { CodexDeviceLogin } from "./upstreams/codex-device-login.js";
import {
  inferenceCompleteInputSchema,
  inferenceCompleteOutputSchema,
  inferenceStatusOutputSchema,
} from "./inference.js";
import {
  threadRuntimeStatusV1InputSchema,
  threadRuntimeStatusV1OutputSchema,
} from "./thread-runtime-status.js";

const fallbackCauseRpcSchema = z
  .object({
    upstreamId: z.string(),
    upstreamLabel: z.string(),
    category: z.enum(["transport", "authentication", "rate-limit", "availability"]),
    status: z.number().int(),
    message: z.string(),
    at: z.number().int(),
  })
  .strict();

export const accountPoolRpcContract = defineRpcContract({
  threadRuntimeStatusV1: {
    input: threadRuntimeStatusV1InputSchema,
    output: threadRuntimeStatusV1OutputSchema,
  },
  "host.setupFiles": {
    input: z.object({
      hostId: z.string().min(1),
      serverBaseUrl: z.string().url(),
      piAgentDirs: z.array(z.string().min(1)).optional(),
    }).strict(),
    output: z.object({
      revision: z.string(),
      files: z.array(z.object({
        path: z.string(), op: z.enum(["managed-block", "managed-file", "json-merge", "omp-settings", "pi-settings"]),
        marker: z.string().optional(), key: z.string().optional(),
        content: z.string(), sha256: z.string(),
      }).strict()),
    }).strict(),
  },
  "account.add": {
    input: accountAddInputSchema,
    output: accountSchema,
  },
  "account.list": {
    input: z.null(),
    output: z.array(accountSummarySchema),
  },
  "usage.xSnapshot": { input: z.null(), output: xUsageSnapshotSchema.nullable() },
  "usage.antigravitySnapshot": { input: z.null(), output: antigravityUsageSnapshotSchema.nullable() },
  "account.remove": {
    input: accountIdInputSchema,
    output: z.object({ removed: z.boolean() }).strict(),
  },
  "account.enable": {
    input: accountIdInputSchema,
    output: z.object({ account: accountSchema.nullable() }).strict(),
  },
  "account.disable": {
    input: accountIdInputSchema,
    output: z.object({ account: accountSchema.nullable() }).strict(),
  },
  "account.setPriority": {
    input: accountPriorityInputSchema,
    output: z.object({ account: accountSchema.nullable() }).strict(),
  },
  "account.reorder": {
    input: accountReorderInputSchema,
    output: z.null(),
  },
  "account.reconnect": {
    input: z.object({ accountId: z.string().uuid() }).strict(),
    output: z.discriminatedUnion("provider", [
      loginStartSchema.extend({ provider: z.literal("claude") }),
      codexLoginStartSchema.extend({ provider: z.literal("codex") }),
    ]),
  },
  "account.refreshUsage": {
    input: z.object({ accountId: z.string().uuid() }).strict(),
    output: z.object({ account: accountSummarySchema.nullable() }).strict(),
  },
  "routing.set": {
    input: routingSetInputSchema,
    output: z
      .object({ provider: routingTargetSchema, enabled: z.boolean() })
      .strict(),
  },
  "routing.get": {
    input: z.null(),
    output: z
      .object({
        enabled: z.record(routingTargetSchema, z.boolean()),
        /** Set while the core Account Pooler is enabled: the gateway routes nothing. */
        blockedBy: z.string().nullable(),
        /** One-time setup per ACP or Pi harness. Shown, never run. */
        setup: z.record(z.enum(["acp-omp", "acp-fx", "acp-nanocodex", "acp-prime-agent", "pi"]), z.string()),
        /** Models Jev auto picks among, per harness, cheapest first. */
        ladders: z.record(harnessSchema, z.array(z.string())),
      })
      .strict(),
  },
  "key.add": {
    input: keyAddInputSchema,
    output: accountSchema,
  },
  "chain.options": {
    input: z.null(),
    output: z.record(
      harnessSchema,
      z.array(
        z
          .object({
            entry: z.string(),
            label: z.string(),
            /** Why the legal guard refuses this entry for the harness; null when legal. */
            blocked: z.string().nullable(),
          })
          .strict(),
      ),
    ),
  },
  "chain.set": {
    input: z
      .object({ harness: harnessSchema, entries: z.array(chainEntrySchema).min(1) })
      .strict(),
    output: accountPoolConfigSchema,
  },
  "modelMap.set": {
    input: z
      .object({
        key: modelMapKeySchema,
        pattern: z.string().min(1),
        /** Null removes the row. */
        model: z.string().min(1).nullable(),
      })
      .strict(),
    output: accountPoolConfigSchema,
  },
  "auto.set": {
    input: z
      .object({
        harness: harnessSchema.optional(),
        off: z.boolean().optional(),
        key: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
      })
      .strict(),
    output: accountPoolConfigSchema,
  },
  "live.get": {
    input: z.null(),
    output: z
      .object({
        /** Recent threads on a fallback entry or a Jev pick. */
        threads: z.array(
          z
            .object({
              threadId: z.string(),
              harness: harnessSchema,
              entryIndex: z.number().int(),
              entry: z.string().nullable(),
              upstreamKind: upstreamKindSchema.nullable(),
              upstreamLabel: z.string().nullable(),
              model: z.string().nullable(),
              autoModel: z.string().nullable(),
              autoReason: z.string().nullable(),
              stickyUntil: z.number().int().nullable(),
              fallbackCause: fallbackCauseRpcSchema.nullable(),
              usedAt: z.number().int(),
            })
            .strict(),
        ),
        holds: z.array(
          z
            .object({
              accountId: z.string(),
              label: z.string(),
              upstreamKind: upstreamKindSchema,
              until: z.number().int(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  "hold.clear": {
    input: z.object({ accountId: z.string().uuid() }).strict(),
    output: z.object({ cleared: z.boolean() }).strict(),
  },
  "config.get": {
    input: z.null(),
    output: accountPoolConfigSchema,
  },
  "config.set": {
    input: accountPoolConfigSetInputSchema,
    output: accountPoolConfigSchema,
  },
  "login.start": {
    input: z.null(),
    output: loginStartSchema,
  },
  "login.complete": {
    input: loginCompleteInputSchema,
    output: accountSchema,
  },
  "codexLogin.start": {
    input: z.null(),
    output: codexLoginStartSchema,
  },
  "codexLogin.poll": {
    input: codexLoginPollInputSchema,
    output: codexLoginPollSchema,
  },
  "codexLogin.cancel": {
    input: codexLoginPollInputSchema,
    output: codexLoginCancelSchema,
  },
  "status.get": {
    input: z.null(),
    output: statusSchema,
  },
  "token.rotate": {
    input: tokenRotateInputSchema,
    output: hubTokenSummarySchema,
  },
  "bypass.set": {
    input: bypassInputSchema,
    output: bypassResultSchema,
  },
  "thread.route": {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z
      .object({
        harness: harnessSchema,
        upstreamKind: upstreamKindSchema.nullable(),
        accountLabel: z.string().nullable(),
        model: z.string().nullable(),
        chainIndex: z.number().int(),
        /** The harness chain in plain names (`Claude Max → ChatGPT`). */
        chain: z.array(z.string()),
        stickyUntil: z.number().int().nullable(),
        /** P5: the model Jev auto picked, or null. */
        autoModel: z.string().nullable(),
        /** P5: why the model was chosen (`jev 0.82`, `fail open: timeout`); null when auto is off. */
        auto: z.string().nullable(),
        fallbackCause: fallbackCauseRpcSchema.nullable(),
      })
      .strict()
      .nullable(),
  },
  "thread.chain.get": {
    input: z
      .object({
        threadId: z.string().min(1),
        providerId: z.string().min(1).optional(),
      })
      .strict(),
    output: z
      .object({
        harness: harnessSchema,
        entries: z.array(chainEntrySchema),
        defaultEntries: z.array(chainEntrySchema),
        custom: z.boolean(),
        requestedModel: z.string().nullable(),
        options: z.array(
          z
            .object({
              entry: chainEntrySchema,
              label: z.string(),
              kind: upstreamKindSchema.nullable(),
              billing: z.enum(["subscription", "api"]),
              creditRemainingUsd: z.number().nullable(),
              mappedModel: z.string().nullable(),
              blocked: z.string().nullable(),
              accounts: z.array(
                z
                  .object({
                    id: z.string(),
                    label: z.string(),
                    provider: z.enum(["claude", "codex"]),
                    status: z.enum(["disabled", "ready", "held", "exhausted", "error"]),
                    utilization: z.number().nullable(),
                    utilizationLabel: z.string().nullable(),
                  })
                  .strict(),
              ),
            })
            .strict(),
        ),
        route: z
          .object({
            upstreamKind: upstreamKindSchema.nullable(),
            accountLabel: z.string().nullable(),
            model: z.string().nullable(),
            chainIndex: z.number().int(),
            fallbackCause: fallbackCauseRpcSchema.nullable(),
          })
          .strict()
          .nullable(),
      })
      .strict()
      .nullable(),
  },
  "thread.chain.set": {
    input: z
      .object({
        threadId: z.string().min(1),
        harness: harnessSchema,
        /** Null removes the per-thread override and restores the harness chain. */
        entries: z.array(chainEntrySchema).min(1).nullable(),
      })
      .strict(),
    output: accountPoolConfigSchema,
  },
  /** Subscription-only completion for the Journal plugin (inference.ts). */
  "inference.complete": {
    input: inferenceCompleteInputSchema,
    output: inferenceCompleteOutputSchema,
  },
  "inference.status": {
    input: z.null(),
    output: inferenceStatusOutputSchema,
  },
});

export function createRpcHandlers(
  operations: PoolOperations,
  login: ClaudeOAuthLogin,
  codexLogin: CodexDeviceLogin,
  config: AccountPoolConfigController,
  host: {
    /** True while the core Account Pooler is enabled (coexistence.ts). */
    accountPoolRouting: () => Promise<boolean>;
    serverUrl: () => string;
  },
) {
  return {
    "host.setupFiles": (input: Parameters<typeof hostSetupFiles>[0]) =>
      hostSetupFiles(input, config.get().modelMap, config.get().modelRoutes),
    "account.add": (input: Parameters<PoolOperations["add"]>[0]) =>
      operations.add(input),
    "account.list": () => operations.list(),
    "usage.xSnapshot": () => operations.xUsageSnapshot(),
    "usage.antigravitySnapshot": () => operations.antigravityUsageSnapshot(),
    "account.remove": async ({ id }: { id: string }) => ({
      removed: await operations.remove(id),
    }),
    "account.enable": async ({ id }: { id: string }) => ({
      account: await operations.enable(id),
    }),
    "account.disable": async ({ id }: { id: string }) => ({
      account: await operations.disable(id),
    }),
    "account.setPriority": async ({
      accountId,
      priority,
    }: {
      accountId: string;
      priority: number;
    }) => ({
      account: await operations.setPriority(accountId, priority),
    }),
    "account.refreshUsage": async ({ accountId }: { accountId: string }) => ({
      account: await operations.refreshUsage(accountId),
    }),
    "account.reorder": async ({
      provider,
      accountIds,
    }: z.infer<typeof accountReorderInputSchema>) => {
      await operations.reorder(provider, accountIds);
      return null;
    },
    "routing.set": async ({
      provider,
      enabled,
    }: {
      provider: RoutingTarget;
      enabled: boolean;
    }) => {
      await operations.setRouting(provider, enabled);
      return { provider, enabled };
    },
    "routing.get": async () => ({
      enabled: Object.fromEntries(
        await Promise.all(
          routingTargetSchema.options.map(
            async (target) =>
              [target, await operations.isRoutingEnabled(target)] as const,
          ),
        ),
      ) as Record<RoutingTarget, boolean>,
      blockedBy: (await host.accountPoolRouting())
        ? ACCOUNT_POOL_BLOCKED_STATUS_MESSAGE
        : null,
      setup: setupGuides(host.serverUrl()),
      ladders: Object.fromEntries(
        harnessSchema.options.map((harness) => [
          harness,
          autoLadder(harness, config.get().modelMap),
        ]),
      ) as Record<Harness, string[]>,
    }),
    // The key is write-only: operations.addKey stores it and returns the
    // account row, which has no secret field.
    "key.add": (input: KeyAddInput) => operations.addKey(input),
    "chain.options": async () =>
      chainEntryOptions(config.get().chains, await operations.list(), config.get().allowClaudeOAuthAcrossHarnesses),
    "chain.set": ({ harness, entries }: { harness: Harness; entries: string[] }) =>
      setChain(config, harness, entries),
    "modelMap.set": ({
      key,
      pattern,
      model,
    }: {
      key: string;
      pattern: string;
      model: string | null;
    }) => setModelMapEntry(config, key, pattern, model),
    "auto.set": async (change: {
      harness?: Harness;
      off?: boolean;
      key?: string;
      model?: string;
    }) => setAuto(config, await operations.list(), change),
    "live.get": async () => ({
      threads: (await operations.notableRoutes()).map((route) => ({
        threadId: route.threadId,
        harness: route.harness,
        entryIndex: route.entryIndex,
        entry: route.entry,
        upstreamKind: route.upstreamKind,
        upstreamLabel: route.upstreamLabel,
        model: route.model,
        autoModel: route.autoModel,
        autoReason: route.autoReason,
        stickyUntil: route.stickyUntil,
        fallbackCause: route.fallbackCause,
        usedAt: route.usedAt,
      })),
      holds: (await operations.holds()).map(({ account, until }) => ({
        accountId: account.id,
        label: account.label,
        upstreamKind: upstreamKind(account),
        until,
      })),
    }),
    "hold.clear": async ({ accountId }: { accountId: string }) => ({
      cleared: (await operations.holdAccount(accountId, null)) !== null,
    }),
    "config.get": () => config.get(),
    "config.set": (input: Parameters<AccountPoolConfigController["set"]>[0]) =>
      config.set(input),
    "account.reconnect": async ({ accountId }: { accountId: string }) => {
      const account = (await operations.list()).find((item) => item.id === accountId);
      if (account === undefined || account.kind !== "oauth")
        throw new Error("Reconnect account was not found or is not an OAuth account.");
      return account.provider === "claude"
        ? { provider: "claude" as const, ...login.start(accountId) }
        : { provider: "codex" as const, ...await codexLogin.start(accountId) };
    },
    "login.start": () => login.start(),
    "login.complete": (input: { sessionId: string; pasted: string }) =>
      login.complete(input),
    "codexLogin.start": () => codexLogin.start(),
    "codexLogin.poll": (input: { sessionId: string }) => codexLogin.poll(input),
    "codexLogin.cancel": (input: { sessionId: string }) => ({
      cancelled: codexLogin.cancel(input),
    }),
    "status.get": () => operations.status(),
    "token.rotate": ({ machine }: { machine: string }) =>
      operations.rotateToken(machine),
    "bypass.set": ({
      threadId,
      bypassed,
    }: {
      threadId: string;
      bypassed: boolean;
    }) => operations.setBypass(threadId, bypassed),
    "thread.route": async ({ threadId }: { threadId: string }) => {
      const route = await operations.threadStatus(threadId);
      if (route === null) return null;
      const accounts = await operations.list();
      return {
        harness: route.harness,
        upstreamKind: route.upstreamKind,
        accountLabel: route.upstreamLabel,
        model: route.model,
        chainIndex: route.entryIndex,
        chain: route.chain.map((entry) => entryTitle(entry, accounts)),
        stickyUntil: route.stickyUntil,
        autoModel: route.autoModel,
        auto: route.autoReason,
        fallbackCause: route.fallbackCause,
      };
    },
    "thread.chain.get": async ({
      threadId,
      providerId,
    }: {
      threadId: string;
      providerId?: string;
    }) => {
      const current = config.get();
      const route = await operations.threadStatus(threadId);
      const parsedProvider = providerId === undefined ? null : harnessSchema.safeParse(providerId);
      const harness =
        route?.harness ??
        current.threadChains[threadId]?.harness ??
        (parsedProvider?.success ? parsedProvider.data : null);
      if (harness === null) return null;
      const accounts = await operations.list();
      const own = current.threadChains[threadId];
      const defaultEntries = [...current.chains[harness]];
      const entries = own !== undefined && own.harness === harness ? [...own.entries] : defaultEntries;
      const requestedModel = route?.requestedModel ?? route?.model ?? null;
      const now = Date.now();

      // Build candidate list: active entries + pool wildcards that have enabled accounts + every named API key account + individual OAuth accounts when >1 exist.
      const enabled = accounts.filter((account) => account.enabled);
      const candidateEntries = new Set<string>(entries);
      const chatgptOAuth = enabled.filter((a) => upstreamKind(a) === "chatgpt-oauth");
      if (chatgptOAuth.length > 0) candidateEntries.add("chatgpt-oauth:*");
      if (chatgptOAuth.some((a) => a.overageCredits != null && !a.overageCredits.overageLimitReached && (a.overageCredits.unlimited || (a.overageCredits.hasCredits && (a.overageCredits.balance === null || a.overageCredits.balance > 0))))) {
        candidateEntries.add(CHATGPT_OVERAGE_ENTRY);
      }
      if (chatgptOAuth.length > 1) {
        for (const account of chatgptOAuth) candidateEntries.add(account.id);
      }
      const claudeOAuth = enabled.filter((a) => upstreamKind(a) === "claude-oauth");
      if (claudeOAuth.length > 0) candidateEntries.add("claude-oauth:*");
      if (claudeOAuth.length > 1) {
        for (const account of claudeOAuth) candidateEntries.add(account.id);
      }
      for (const account of enabled) {
        const k = upstreamKind(account);
        if (k === "chatgpt-oauth" || k === "claude-oauth") continue;
        candidateEntries.add(`${k}:${account.label}`);
      }
      const peakUtil = (account: (typeof accounts)[number]): number | null => {
        const vals = [
          account.fiveHourUtilization,
          account.sevenDayUtilization,
          ...account.limitWindows.map((w) => w.utilization),
        ].filter((v): v is number => v !== null);
        return vals.length === 0 ? null : Math.max(...vals);
      };
      const remainingCredit = (account: (typeof accounts)[number]): number | null => {
        if (account.apiCreditSnapshot !== undefined) {
          const active = account.apiCreditSnapshot.grants.filter(
            (g) => g.expiresAt === null || g.expiresAt > now,
          );
          if (active.length > 0) return Math.round(active.reduce((sum, g) => sum + g.remainingUsd, 0) * 100) / 100;
        }
        if (account.apiSpend?.balanceUsd != null) return Math.round(account.apiSpend.balanceUsd * 100) / 100;
        if (account.apiCreditBenefit?.remainingUsd != null) return Math.round(account.apiCreditBenefit.remainingUsd * 100) / 100;
        return null;
      };
      const accountsById = new Map(accounts.map((account) => [account.id, account]));
      const options = [...candidateEntries].map((entry) => {
        const matched = (expandChain([entry], accounts)[0] ?? [])
          .map((account) => accountsById.get(account.id))
          .filter((account): account is (typeof accounts)[number] => account !== undefined);
        const first = matched[0];
        const parsedKind = entry.includes(":") ? upstreamKindSchema.safeParse(entry.slice(0, entry.indexOf(":"))) : null;
        const kind = first !== undefined ? upstreamKind(first) : (parsedKind?.success ? parsedKind.data : null);
        const billing: "subscription" | "api" =
          kind === "chatgpt-oauth" ||
          kind === "claude-oauth" ||
          (first !== undefined && first.label.endsWith("-subscription"))
            ? "subscription"
            : "api";
        const credits = matched.map(remainingCredit).filter((v): v is number => v !== null);
        const creditRemainingUsd = credits.length === 0 ? null : Math.round(credits.reduce((a, b) => a + b, 0) * 100) / 100;
        const mappedModel = requestedModel === null
          ? null
          : first !== undefined
            ? (mapModel(current.modelMap, first, requestedModel) ?? requestedModel)
            : kind !== null
              ? (mapModel(current.modelMap, kind, requestedModel) ?? requestedModel)
              : requestedModel;
        return {
          entry,
          label: entryTitle(entry, accounts),
          kind,
          billing,
          creditRemainingUsd,
          mappedModel,
          blocked: chainEntryBlock(entry, harness, accounts, current.allowClaudeOAuthAcrossHarnesses),
          accounts: entry === CHATGPT_OVERAGE_ENTRY
            ? matched.flatMap((account) => {
                const overage = account.overageCredits;
                const usable = overage != null && !overage.overageLimitReached && (overage.unlimited || (overage.hasCredits && (overage.balance === null || overage.balance > 0)));
                const labelText = overage?.unlimited
                  ? "Unlimited"
                  : overage?.balance != null
                    ? `${Math.round(overage.balance).toLocaleString("en-US")} cr`
                    : "0 cr";
                return [{
                  id: `${account.id}:overage`,
                  label: account.email ?? account.label,
                  provider: account.provider,
                  status: usable ? ("ready" as const) : ("exhausted" as const),
                  utilization: null,
                  utilizationLabel: labelText,
                }];
              })
            : matched.flatMap((account) => {
            if (account.apiCreditSnapshot !== undefined) {
              const activeGrants = account.apiCreditSnapshot.grants
                .filter((g) => g.expiresAt === null || g.expiresAt > now)
                .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
              if (activeGrants.length > 0) {
                const currentGrant = activeGrants[0]!;
                const used = currentGrant.grantedUsd > 0
                  ? Math.max(0, Math.min(1, 1 - currentGrant.remainingUsd / currentGrant.grantedUsd))
                  : 0;
                const exp = currentGrant.expiresAt === null
                  ? ""
                  : new Date(currentGrant.expiresAt).toLocaleDateString("en-US", { month: "short", day: "numeric" });
                const totalRemaining = activeGrants.reduce((sum, g) => sum + g.remainingUsd, 0);
                const reserve = current.openaiCreditReserveUsd;
                const spendable = Math.max(0, Math.round((totalRemaining - reserve) * 100) / 100);
                return [{
                  id: account.id,
                  label: exp ? `${exp}${reserve > 0 ? ` · $${Math.round(spendable)} left` : ""}` : account.label,
                  provider: account.provider,
                  status: account.status,
                  utilization: used,
                  utilizationLabel: `${Math.round(used * 100)}%`,
                }];
              }
            }
            const util = peakUtil(account);
            const credit = remainingCredit(account);
            const utilizationLabel = util !== null
              ? `${Math.round(util * 100)}%`
              : credit !== null
                ? `$${credit.toFixed(2)}`
                : account.status === "error"
                  ? "Error"
                  : null;
            return [{
              id: account.id,
              label: account.email ?? account.label,
              provider: account.provider,
              status: account.status,
              utilization: util,
              utilizationLabel,
            }];
          }),
        };
      });

      return {
        harness,
        entries,
        defaultEntries,
        custom: own !== undefined && own.harness === harness,
        requestedModel,
        options,
        route:
          route === null
            ? null
            : {
                upstreamKind: route.upstreamKind,
                accountLabel: route.upstreamLabel,
                model: route.model,
                chainIndex: route.entryIndex,
                fallbackCause: route.fallbackCause,
              },
      };
    },
    "thread.chain.set": async ({
      threadId,
      harness,
      entries,
    }: {
      threadId: string;
      harness: Harness;
      entries: string[] | null;
    }) => {
      const updated = await setThreadChain(config, threadId, entries === null ? null : { harness, entries });
      operations.unstickThread(threadId);
      return updated;
    },
  };
}
