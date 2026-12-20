import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type {
  AndoPreferences,
  ProjectGroupOption,
  SandboxProviderOption,
  SuggestedProjectCandidate,
} from "../contract.js";

const projectsGroupsSnapshotOutput = z.object({
  groups: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      color: z.string(),
      projectIds: z.array(z.string()),
    }),
  ),
});

const projectsSuggestOutput = z.object({
  suggestion: z
    .object({
      id: z.string(),
      name: z.string(),
      repository: z.string().nullable(),
      summary: z.string(),
      probability: z.number(),
    })
    .nullable(),
  alternatives: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        repository: z.string().nullable(),
        summary: z.string(),
        probability: z.number(),
      }),
    )
    .default([]),
  noProject: z
    .object({
      probability: z.number(),
    })
    .nullable()
    .optional(),
  confidence: z.number(),
  autoApply: z.boolean(),
});

const pushSendOutput = z.object({
  ok: z.literal(true),
  channels: z.array(z.enum(["web", "desktop", "mobile"])),
});

export interface EnvProviderRecord {
  id: string;
  displayName: string;
  description?: string | null;
  pluginId?: string;
  machineProviderId?: string | null;
  requires?: { projectless?: boolean };
  availability?: { status: string; message?: string } | null;
}

export interface IntegrationsSdkLike {
  environments: {
    listProviders: (args?: { projectId?: string }) => Promise<EnvProviderRecord[]>;
  };
  plugins: {
    callRpc: <T>(args: {
      pluginId: string;
      method: string;
      input: unknown;
      outputSchema: z.ZodType<T>;
    }) => Promise<T>;
  };
}

export function bindIntegrationsSdk(bb: BbPluginApi): IntegrationsSdkLike {
  return {
    environments: {
      listProviders: (args) =>
        bb.sdk.environments.listProviders(args) as unknown as Promise<EnvProviderRecord[]>,
    },
    plugins: {
      callRpc: <T>(args: {
        pluginId: string;
        method: string;
        input: unknown;
        outputSchema: z.ZodType<T>;
      }) =>
        bb.sdk.plugins.callRpc(
          args as Parameters<typeof bb.sdk.plugins.callRpc>[0],
        ) as Promise<T>,
    },
  };
}

export function toSandboxProviderOptions(
  providers: readonly EnvProviderRecord[],
): { sandboxes: SandboxProviderOption[]; all: SandboxProviderOption[] } {
  const all: SandboxProviderOption[] = providers.map((p) => ({
    id: p.id,
    displayName: p.displayName,
    description: p.description ?? null,
    machineProviderId: p.machineProviderId ?? null,
    projectless: Boolean(p.requires?.projectless),
    availabilityStatus: p.availability?.status ?? null,
    availabilityMessage: p.availability?.message ?? null,
  }));
  const sandboxes = all.filter(
    (p) => Boolean(p.machineProviderId) || p.id.startsWith("sandbox-"),
  );
  return { sandboxes, all };
}

/**
 * Resolve a Sandbox environment selection for `threads.spawn` using BB's native
 * environment providers. Returns null (fail-closed) when no eligible Sandbox provider
 * is available so untrusted Ando traffic never silently escapes to the local PC.
 */
export async function resolveSandboxEnvironment(
  sdk: IntegrationsSdkLike,
  options: {
    projectId: string;
    isPersonalProject: boolean;
    preferredProviderId: string;
  },
): Promise<{
  environment: { type: "provider"; environmentProviderId: string; inputs: null };
  providerId: string;
  displayName: string;
} | null> {
  const providers = await sdk.environments.listProviders({ projectId: options.projectId });
  const { sandboxes } = toSandboxProviderOptions(providers);
  const eligible = sandboxes.filter(
    (p) =>
      p.projectless === options.isPersonalProject &&
      p.availabilityStatus !== "unavailable" &&
      p.availabilityStatus !== "setup-required",
  );
  if (eligible.length === 0) return null;

  const preferred = options.preferredProviderId.trim();
  let chosen: SandboxProviderOption | undefined;
  if (preferred && preferred !== "auto") {
    const exactId = options.isPersonalProject
      ? preferred.endsWith("-personal")
        ? preferred
        : `${preferred}-personal`
      : preferred.replace(/-personal$/, "");
    chosen =
      eligible.find((p) => p.id === exactId || p.machineProviderId === preferred) ??
      eligible.find((p) => p.id === preferred);
  }
  if (!chosen) {
    chosen =
      eligible.find((p) => p.availabilityStatus === "available") ?? eligible[0];
  }
  if (!chosen) return null;

  return {
    environment: {
      type: "provider",
      environmentProviderId: chosen.id,
      inputs: null,
    },
    providerId: chosen.id,
    displayName: chosen.displayName,
  };
}

/**
 * Optional Projects integration: only invoked when explicitly opted in under Oh My BB.
 * Never called at startup.
 */
export async function fetchOptionalProjectGroups(
  sdk: IntegrationsSdkLike,
  prefs: AndoPreferences,
): Promise<{ available: boolean; groups: ProjectGroupOption[]; error: string | null }> {
  if (!prefs.integrations.projects) {
    return { available: false, groups: [], error: null };
  }
  try {
    const snapshot = await sdk.plugins.callRpc({
      pluginId: "projects",
      method: "groupsSnapshot",
      input: null,
      outputSchema: projectsGroupsSnapshotOutput,
    });
    return {
      available: true,
      groups: snapshot.groups.map((g) => ({
        id: g.id,
        name: g.name,
        color: g.color,
        projectIds: g.projectIds,
      })),
      error: null,
    };
  } catch (err) {
    return {
      available: false,
      groups: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function resolveAllowedProjectScope(
  sdk: IntegrationsSdkLike,
  prefs: AndoPreferences,
): Promise<Set<string> | null> {
  if (prefs.integrations.projects && prefs.integrations.projectsGroupId) {
    const res = await fetchOptionalProjectGroups(sdk, prefs);
    const group = res.groups.find((g) => g.id === prefs.integrations.projectsGroupId);
    if (group) {
      return new Set(group.projectIds);
    }
  }
  if (prefs.allowedProjectIds.length > 0) {
    return new Set(prefs.allowedProjectIds);
  }
  return null;
}

export interface OptionalProjectSuggestion {
  projectId: string | null;
  projectName: string | null;
  reason: string;
  confidence: number;
  autoApply: boolean;
  noProjectProbability: number | null;
  candidates: SuggestedProjectCandidate[];
}

export async function suggestProjectOptional(
  sdk: IntegrationsSdkLike,
  prefs: AndoPreferences,
  input:
    | string
    | {
        content: string;
        channelName?: string | null;
        authorName?: string | null;
      },
  allowedScope: Set<string> | null,
): Promise<OptionalProjectSuggestion | null> {
  if (!prefs.integrations.projects) return null;
  const normalizedInput = typeof input === "string" ? { content: input } : input;
  const trimmed = normalizedInput.content.trim();
  if (trimmed.length < 4) return null;

  const routingPrompt = [
    normalizedInput.channelName ? `Ando channel: ${normalizedInput.channelName}` : null,
    normalizedInput.authorName ? `Sender: ${normalizedInput.authorName}` : null,
    `Message: ${trimmed}`,
  ]
    .filter(Boolean)
    .join("\n");
  if (routingPrompt.length < 10) return null;

  try {
    const result = await sdk.plugins.callRpc({
      pluginId: "projects",
      method: "suggestProject",
      input: { prompt: routingPrompt.slice(0, 8_000) },
      outputSchema: projectsSuggestOutput,
    });

    const seen = new Set<string>();
    const rawCandidates = [
      ...(result.suggestion ? [result.suggestion] : []),
      ...result.alternatives,
    ];
    const scopedCandidates: SuggestedProjectCandidate[] = [];
    for (const candidate of rawCandidates) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      if (allowedScope && !allowedScope.has(candidate.id)) continue;
      scopedCandidates.push({
        id: candidate.id,
        name: candidate.name,
        probability: Math.max(0, Math.min(1, candidate.probability)),
        summary: candidate.summary ? candidate.summary.slice(0, 220) : null,
      });
      if (scopedCandidates.length >= 3) break;
    }

    const top = scopedCandidates[0] ?? null;
    const topMatchesPrimary = Boolean(
      top && result.suggestion && top.id === result.suggestion.id,
    );
    const autoApply = Boolean(result.autoApply && topMatchesPrimary && top && top.probability >= 0.5);
    const pct = top ? Math.round(top.probability * 100) : Math.round(result.confidence * 100);
    const reason = top
      ? `Jev suggestion (${pct}%${autoApply ? ", auto" : ", needs review"}): ${top.name}${top.summary ? ` — ${top.summary}` : ""}`.slice(
          0,
          240,
        )
      : `Jev found no confident repo match (${Math.round(result.confidence * 100)}%)`;

    return {
      projectId: top?.id ?? null,
      projectName: top?.name ?? null,
      reason,
      confidence: result.confidence,
      autoApply,
      noProjectProbability: result.noProject?.probability ?? null,
      candidates: scopedCandidates,
    };
  } catch {
    return null;
  }
}

export async function notifyPushOptional(
  sdk: IntegrationsSdkLike,
  prefs: AndoPreferences,
  input: { title: string; body: string; threadId?: string },
): Promise<void> {
  if (!prefs.integrations.pushNotifications) return;
  try {
    await sdk.plugins.callRpc({
      pluginId: "push-notifications",
      method: "notifications.send",
      input: {
        title: input.title.slice(0, 80),
        body: input.body.slice(0, 180),
        ...(input.threadId ? { threadId: input.threadId } : {}),
      },
      outputSchema: pushSendOutput,
    });
  } catch {
    // Push notification is best-effort and never blocks Ando handling.
  }
}
