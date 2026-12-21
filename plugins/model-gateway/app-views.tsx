// Settings section ported from the core Account Pooler (account-pool), MIT, Michael Yong 2026.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { usePortalScopeProps } from "./lib/portal-scope.js";
import { modelDisplayName } from "./src/model-catalog.js";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type Modifier,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  experimental_copyToClipboard,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { GatewayAntigravityIcon, GatewayChatGPTIcon, GatewayClaudeIcon, GatewayGrokIcon } from "./provider-icons";
import { GatewaySetup } from "./gateway-setup.js";
import { ActivityMotion } from "@/components/ui/activity-motion";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ResourceRowDetailChevron } from "@/components/ui/resource-list";
import { GatewayDialog, GatewayDialogTitle } from "@/components/ui/gateway-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type {
  AccountSummary,
  AccountPoolConfig,
  AccountPoolConfigSetInput,
  ApiCreditBenefit,
  ApiCreditGrant,
  ApiCreditSnapshot,
  XUsageSnapshot,
  AntigravityUsageSnapshot,
  FamilyQuota,
  KeyAddInput,
  LimitWindow,
  ModelFamily,
  PoolProvider,
  PoolStatus,
  ResetCredits,
  RoutingTarget,
} from "./src/contracts.js";
import {
  MODEL_GATEWAY_ACCOUNTS_CHANGED,
  MODEL_GATEWAY_CONFIG_CHANGED,
  MODEL_GATEWAY_ROUTE_CHANGED,
} from "./src/realtime.js";
import type { accountPoolRpcContract } from "./src/rpc.js";
import {
  HARNESSES,
  KEY_LABEL,
  UPSTREAM_KINDS,
  UPSTREAM_TITLES,
  upstreamKind,
  type UpstreamKind,
} from "./src/upstream-kind.js";

type Harness = (typeof HARNESSES)[number];
type KeyKind = KeyAddInput["kind"];
type SetupTarget = "acp-omp" | "acp-fx" | "acp-nanocodex" | "acp-prime-agent" | "pi";

type Route = {
  harness: Harness;
  upstreamKind: UpstreamKind | null;
  accountLabel: string | null;
  model: string | null;
  chainIndex: number;
  chain: string[];
  stickyUntil: number | null;
  autoModel: string | null;
  auto: string | null;
  fallbackCause: FallbackCause | null;
};

type FallbackCause = {
  upstreamId: string;
  upstreamLabel: string;
  category: "transport" | "authentication" | "rate-limit" | "availability";
  status: number;
  message: string;
  at: number;
};

const HARNESS_TITLES: Record<Harness, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "acp-omp": "omp",
  "acp-fx": "FX",
  "acp-nanocodex": "nanocodex",
  "acp-prime-agent": "Prime Agent",
  pi: "Pi",
};

function keyDisplayName(label: string): string {
  const name = label.replace(/[-_]+/gu, " ").replace(/\bapi\b/giu, "API");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function accountDisplayName(account: AccountSummary): string {
  return account.kind === "api-key" ? keyDisplayName(account.label) : account.label;
}

/** Plain name of the upstream that served a route: a compatible key goes by its label. */
function upstreamName(
  kind: UpstreamKind | null,
  label: string | null,
): string {
  if (kind === null) return label ?? "Gateway";
  return kind.endsWith("-compatible-key")
    ? (label === null ? UPSTREAM_TITLES[kind] : keyDisplayName(label))
    : UPSTREAM_TITLES[kind];
}

/** Show the selected model and Jev reason. */
function autoPick(autoModel: string | null, reason: string | null): string {
  return `auto → ${autoModel === null ? "" : modelDisplayName(autoModel)}${reason === null ? "" : ` (${reason})`}`;
}

interface RoutingState {
  enabled: Record<RoutingTarget, boolean>;
  blockedBy: string | null;
  setup: Record<SetupTarget, string>;
  ladders: Record<Harness, string[]>;
}
interface ChainOption {
  entry: string;
  label: string;
  blocked: string | null;
  description?: string;
}
interface LiveState {
  threads: Array<{
    threadId: string;
    harness: Harness;
    entryIndex: number;
    entry: string | null;
    upstreamKind: UpstreamKind | null;
    upstreamLabel: string | null;
    model: string | null;
    autoModel: string | null;
    autoReason: string | null;
    stickyUntil: number | null;
    fallbackCause: FallbackCause | null;
    usedAt: number;
  }>;
  holds: Array<{
    accountId: string;
    label: string;
    upstreamKind: UpstreamKind;
    until: number;
  }>;
}
interface LoginStep {
  sessionId: string;
  authorizeUrl: string;
}
interface CodexLoginStep {
  sessionId: string;
  verificationUri: string;
  userCode: string;
  expiresAt: number;
  intervalMs: number;
}
type DrawerState =
  | { kind: "account" | "priority" | "remove"; accountId: string }
  | { kind: "claude-login" | "codex-login" | "api-key" | "live" }
  | { kind: "route"; harness: Harness }
  | null;

type ConfigField =
  "anthropicUpstreamBaseUrl" | "codexUpstreamBaseUrl" | "switchThreshold";

interface ConfigDrafts {
  anthropicUpstreamBaseUrl: string;
  codexUpstreamBaseUrl: string;
  switchThreshold: string;
}

interface ConfigErrors {
  anthropicUpstreamBaseUrl: string | null;
  codexUpstreamBaseUrl: string | null;
  switchThreshold: string | null;
}

interface KeyDraft {
  kind: KeyKind;
  label: string;
  baseUrl: string;
  apiKey: string;
}

const KEY_KINDS: Array<{
  kind: KeyKind;
  title: string;
  description: string;
  needsBaseUrl: boolean;
}> = [
  {
    kind: "claude-key",
    title: "Anthropic API key",
    description: "Uses the Anthropic upstream base URL.",
    needsBaseUrl: false,
  },
  {
    kind: "anthropic-compatible-key",
    title: "Anthropic-compatible key",
    description: "A Messages API vendor, for example Kimi or GLM.",
    needsBaseUrl: true,
  },
  {
    kind: "responses-compatible-key",
    title: "Responses-compatible key",
    description: "A Responses API vendor, for example OpenAI or OpenRouter.",
    needsBaseUrl: true,
  },
];
const ROUTING_TARGETS: Array<{ target: RoutingTarget; harness: Harness }> = [
  { target: "claude", harness: "claude-code" },
  { target: "codex", harness: "codex" },
  { target: "acp-omp", harness: "acp-omp" },
  { target: "acp-fx", harness: "acp-fx" },
  { target: "acp-nanocodex", harness: "acp-nanocodex" },
  { target: "acp-prime-agent", harness: "acp-prime-agent" },
  { target: "pi", harness: "pi" },
];
const UPSTREAM_SCOPES: Record<UpstreamKind, string> = {
  "claude-oauth": "Enabled Claude accounts",
  "chatgpt-oauth": "Enabled ChatGPT accounts",
  "claude-key": "Enabled Anthropic API keys",
  "anthropic-compatible-key": "Enabled Messages API keys",
  "responses-compatible-key": "Enabled Responses API keys",
};
const CLAUDE_ONLY =
  "Claude subscription logins serve Claude Code only. Other routes cannot use them.";
const FAMILY_LABELS: Record<ModelFamily, string> = {
  fable: "Fable 7 day",
  sonnet: "Sonnet 7 day",
  opus: "Opus 7 day",
  haiku: "Haiku 7 day",
  other: "Other 7 day",
};
const MODEL_FAMILIES: ModelFamily[] = [
  "fable",
  "sonnet",
  "opus",
  "haiku",
  "other",
];
const EMPTY_KEY_DRAFT: KeyDraft = {
  kind: "claude-key",
  label: "",
  baseUrl: "",
  apiKey: "",
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function httpUrlError(value: string): string | null {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:"
      ? null
      : "Must be an HTTP or HTTPS URL.";
  } catch {
    return "Must be a valid URL.";
  }
}

function configDrafts(config: AccountPoolConfig): ConfigDrafts {
  return {
    anthropicUpstreamBaseUrl: config.anthropicUpstreamBaseUrl,
    codexUpstreamBaseUrl: config.codexUpstreamBaseUrl,
    switchThreshold: String(config.switchThreshold),
  };
}
function percent(value: number | null): string {
  return value === null ? "—" : `${Math.round(value * 100)}%`;
}
function relative(timestamp: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - timestamp) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}
function clock(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestamp);
}
function windowShortLabel(window: LimitWindow): string {
  if (window.windowMinutes === null)
    return window.slot === "primary" ? "limit" : "limit 2";
  if (window.windowMinutes % 1_440 === 0)
    return `${window.windowMinutes / 1_440}d`;
  if (window.windowMinutes % 60 === 0) return `${window.windowMinutes / 60}h`;
  return `${window.windowMinutes}m`;
}
function windowLongLabel(window: LimitWindow): string {
  if (window.windowMinutes === null)
    return window.slot === "primary" ? "Usage limit" : "Secondary limit";
  if (window.windowMinutes === 7 * 24 * 60) return "Weekly";
  if (window.windowMinutes % 1_440 === 0)
    return `${window.windowMinutes / 1_440} day`;
  if (window.windowMinutes % 60 === 0)
    return `${window.windowMinutes / 60} hour`;
  return `${window.windowMinutes} minute`;
}
function exhaustedResetAt(account: AccountSummary): number | null {
  return (
    account.fiveHourResetAt ??
    account.sevenDayResetAt ??
    account.limitWindows.find((window) => window.resetAt !== null)?.resetAt ??
    null
  );
}
function resetLabel(timestamp: number | null): string {
  if (timestamp === null) return "";
  const minutes = Math.max(1, Math.round((timestamp - Date.now()) / 60_000));
  if (minutes < 1_440)
    return `resets in ${minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`}`;
  return `resets ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(timestamp)}`;
}
function statusPresentation(account: AccountSummary): {
  label: string;
  dot: string;
} {
  if (account.status === "held")
    return {
      label: `Held${account.heldUntil === null ? "" : ` · retry at ${clock(account.heldUntil)}`}`,
      dot: "bg-warning",
    };
  if (account.status === "exhausted")
    return {
      label: `Exhausted${exhaustedResetAt(account) === null ? "" : ` · ${resetLabel(exhaustedResetAt(account))}`}`,
      dot: "bg-destructive",
    };
  if (account.status === "error")
    return { label: "Error", dot: "bg-destructive" };
  if (account.status === "disabled")
    return { label: "Disabled", dot: "bg-muted-foreground" };
  return { label: "Ready", dot: "bg-success" };
}
function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
/** Plain kind of an upstream row: Claude Max, ChatGPT Pro, API key · Responses. */
function kindLabel(account: AccountSummary): string {
  const plan =
    account.subscriptionType === null ||
    account.subscriptionType === undefined
      ? ""
      : ` ${capitalize(account.subscriptionType)}`;
  switch (upstreamKind(account)) {
    case "claude-oauth":
      return `Claude${plan}`;
    case "chatgpt-oauth":
      return `ChatGPT${plan}`;
    case "claude-key":
      return "Anthropic API key";
    case "anthropic-compatible-key":
      return "API key · Messages";
    case "responses-compatible-key":
      return "API key · Responses";
  }
}
function quotaSummary(account: AccountSummary): string | null {
  const parts =
    account.provider === "codex"
      ? account.limitWindows.map(
          (window) =>
            `${windowShortLabel(window)} ${percent(window.utilization)}`,
        )
      : [
          account.fiveHourUtilization === null
            ? null
            : `5h ${percent(account.fiveHourUtilization)}`,
          account.sevenDayUtilization === null
            ? null
            : `7d ${percent(account.sevenDayUtilization)}`,
        ].filter((part) => part !== null);
  return account.kind === "api-key" || parts.length === 0
    ? null
    : parts.join(" · ");
}

function accountIdentity(account: AccountSummary): string {
  return `${account.provider}:${account.kind === "api-key" ? account.id
    : account.provider === "claude" ? (account.accountUuid ?? account.id)
      : (account.codexAccountId ?? account.id)}`;
}
function distinctAccounts(accounts: AccountSummary[]): AccountSummary[] {
  const byIdentity = new Map<string, AccountSummary>();
  for (const account of accounts) {
    const key = accountIdentity(account);
    const previous = byIdentity.get(key);
    if (previous === undefined || (account.enabled && !previous.enabled) ||
      (account.enabled === previous.enabled && (account.observedAt ?? 0) > (previous.observedAt ?? 0)))
      byIdentity.set(key, account);
  }
  return [...byIdentity.values()];
}

function footerWindows(account: AccountSummary): Array<{ label: string; utilization: number; resetAt: number | null }> {
  if (account.kind === "api-key") return [];
  if (account.provider === "codex")
    return account.limitWindows
      .filter((window) => window.utilization !== null &&
        !(window.slot === "secondary" && window.windowMinutes === null && window.resetAt === 0))
      .map((window) => ({
        label: windowShortLabel(window),
        utilization: window.utilization!,
        resetAt: window.resetAt,
      }));
  return [
    { label: "5h", utilization: account.fiveHourUtilization, resetAt: account.fiveHourResetAt },
    { label: "7d", utilization: account.sevenDayUtilization, resetAt: account.sevenDayResetAt },
    ...MODEL_FAMILIES.map((family) => ({
      label: capitalize(family),
      utilization: account.familyWeekly[family]?.utilization ?? null,
      resetAt: account.familyWeekly[family]?.resetAt ?? null,
    })),
  ].filter((window): window is { label: string; utilization: number; resetAt: number | null } => window.utilization !== null);
}

function usagePercent(utilization: number | null): number | null {
  return utilization === null ? null : Math.min(100, Math.max(0, Math.round(utilization * 100)));
}

/** Green under 60% used, yellow under 90%, red from 90%. */
function UsageFill({ used }: { used: number | null }) {
  return <div className={cn("h-full rounded-full", used === null || used < 60 ? "bg-success" : used < 90 ? "bg-warning" : "bg-destructive")}
    style={{ width: `${used ?? 0}%` }} />;
}

function FooterUsageBar({ label, utilization, resetAt, resetVerb = "Resets", account, title, segments }: {
  label: string; utilization: number | null; resetAt: number | null; resetVerb?: string; account: string; title?: string;
  /** Side-by-side pills sized by weight, each with its own fill. The percentage stays the combined value. */
  segments?: Array<{ weight: number; utilization: number; title: string }>;
}) {
  const used = usagePercent(utilization);
  const remaining = resetAt === null || resetAt <= Date.now() ? "" : (() => {
    const minutes = Math.max(1, Math.ceil((resetAt - Date.now()) / 60_000));
    if (minutes >= 1_440) return `${Math.ceil(minutes / 1_440)}d`;
    return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
  })();
  return (
    <div className="flex items-center gap-2 text-2xs tabular-nums" title={title}>
      <span className="w-14 shrink-0 truncate whitespace-nowrap text-muted-foreground">{label}</span>
      <div role="progressbar" aria-label={`${account} ${label} usage`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used ?? undefined}
        className={cn("h-1 min-w-0 flex-1", segments === undefined ? "overflow-hidden rounded-full bg-muted" : "flex gap-0.5")}>
        {segments === undefined ? <UsageFill used={used} /> : segments.map((segment, index) =>
          <div key={index} title={segment.title} className="h-full min-w-0 overflow-hidden rounded-full bg-muted"
            style={{ flex: `${segment.weight} 1 0%` }}>
            <UsageFill used={usagePercent(segment.utilization)} />
          </div>)}
      </div>
      <span className="w-8 shrink-0 text-right font-medium text-foreground">{used === null ? "—" : `${used}%`}</span>
      <span className="w-12 shrink-0 text-right text-muted-foreground" title={resetAt === null || resetAt <= 0 ? undefined : `${resetVerb} ${new Date(resetAt).toLocaleString()}`}>
        {remaining}
      </span>
    </div>
  );
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function shortDate(at: number): string {
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function ApiCreditsBar({ benefit, account }: { benefit: ApiCreditBenefit; account: string }) {
  // Footer snapshots cached before per-grant data existed have no grants field.
  const grants = (benefit.grants ?? []).filter((grant) => grant.grantedUsd > 0);
  const held = benefit.heldReason === null ? "" : ` · Credits on hold: ${benefit.heldReason}`;
  const nextGrant = benefit.nextGrantAt === null ? "" : ` · Next grant ${shortDate(benefit.nextGrantAt)}`;
  if (grants.length === 0) return <FooterUsageBar label="API" account={account}
    utilization={benefit.remainingUsd == null || benefit.monthlyUsd <= 0 ? null : 1 - benefit.remainingUsd / benefit.monthlyUsd}
    resetAt={benefit.nextGrantAt} resetVerb="Next grant"
    title={`${benefit.organizationName}: ${benefit.remainingUsd == null ? "Balance unavailable" : `${usd(benefit.remainingUsd)} of ${usd(benefit.monthlyUsd)} remaining`}${held}`} />;
  return <CreditGrantBar grants={grants} account={account} title={benefit.organizationName} note={nextGrant + held} />;
}

function CreditGrantBar({ grants, account, title, note = "" }: { grants: ApiCreditGrant[]; account: string; title: string; note?: string }) {
  const granted = grants.reduce((sum, grant) => sum + grant.grantedUsd, 0);
  const remaining = grants.reduce((sum, grant) => sum + grant.remainingUsd, 0);
  const expiries = grants.flatMap((grant) => grant.expiresAt === null ? [] : [grant.expiresAt]);
  return <FooterUsageBar label="API" account={account} utilization={granted === 0 ? null : 1 - remaining / granted}
    resetAt={expiries.length === 0 ? null : Math.min(...expiries)} resetVerb="Next credit expires"
    title={`${title}: ${usd(remaining)} of ${usd(granted)} remaining across ${grants.length} ${grants.length === 1 ? "grant" : "grants"}${note}`}
    segments={grants.map((grant) => ({ weight: grant.grantedUsd, utilization: 1 - grant.remainingUsd / grant.grantedUsd,
      title: `${usd(grant.remainingUsd)} of ${usd(grant.grantedUsd)} remaining${grant.expiresAt === null ? "" : ` · expires ${shortDate(grant.expiresAt)}`}` }))} />;
}

function resetCreditsLabel({ available }: ResetCredits): string {
  return `${available} ${available === 1 ? "reset" : "resets"} available`;
}

/**
 * One usage panel layout for every provider:
 * header = icon, account email, "Plan · peak%"; rows = label, bar, percent, countdown;
 * footer = provider extras on the left, "Updated …" on the right.
 */
function UsagePanel({ icon, name, title, summary, startOpen = false, note = null, observedAt, observedLabel = "Updated", children }: {
  icon: ReactNode; name: string; title?: string; summary: ReactNode; startOpen?: boolean;
  note?: ReactNode; observedAt: number | null; observedLabel?: string; children: ReactNode;
}) {
  return (
    <details className="group px-3 py-2" open={startOpen}>
      <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
        {icon}
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground" title={title ?? name}>{name}</span>
        {summary === null ? null : <span className="flex shrink-0 items-center gap-1.5 text-2xs tabular-nums text-muted-foreground">{summary}</span>}
        <Icon name="ChevronDown" className="size-3 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
      </summary>
      {children}
      {note === null && observedAt === null ? null : <div className="mt-1.5 flex justify-between gap-2 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate">{note}</span>
        {observedAt === null ? null : <span className="shrink-0">{observedLabel} {relative(observedAt)}</span>}
      </div>}
    </details>
  );
}

/**
 * Header summary: a small bar and percentage for the most-used window.
 * The plan name ("Max") shows only while the panel is open.
 */
function usageSummary(plan: string | null | undefined, utilizations: Array<number | null>): ReactNode {
  const known = utilizations.filter((value): value is number => value !== null);
  const peak = known.length === 0 ? null : usagePercent(Math.max(...known));
  if (!plan && peak === null) return null;
  return <>
    {plan ? <span className="hidden group-open:inline">{capitalize(plan)}</span> : null}
    {plan && peak !== null ? <span className="hidden group-open:inline">·</span> : null}
    {peak === null ? null : <>
      <span aria-hidden="true" className="h-1 w-8 overflow-hidden rounded-full bg-muted"><UsageFill used={peak} /></span>
      <span className="w-7 text-right">{peak}%</span>
    </>}
  </>;
}

/** Antigravity reports long group names ("Claude and GPT models"). Rows show "Gemini" or "Other". */
function antigravityGroupLabel(name: string): string {
  return /gemini/iu.test(name) ? "Gemini" : "Other";
}

function creditSnapshotNote(credit: ApiCreditSnapshot): string {
  if (credit.error !== undefined) return ` · ${credit.error}`;
  if (credit.source === "billing") return ` · Live billing ${relative(credit.observedAt)}`;
  return ` · Billing snapshot ${shortDate(credit.observedAt)}`;
}

function GatewayAccountPanel({ account, reconnect, startOpen, linkedCredits = [] }: {
  account: AccountSummary; reconnect: () => void; startOpen: boolean; linkedCredits?: ApiCreditSnapshot[];
}) {
  const windows = footerWindows(account);
  const apiCredits = account.provider === "claude" ? account.apiCreditBenefit : null;
  const snapshot = account.apiCreditSnapshot;
  const grants = snapshot?.grants.filter((grant) => grant.expiresAt === null || grant.expiresAt > Date.now()) ?? [];
  const summary = account.error ? "Needs attention"
    : snapshot ? `${usd(grants.reduce((sum, grant) => sum + grant.remainingUsd, 0))} API`
      : usageSummary(account.subscriptionType, windows.map((window) => window.utilization));
  // Snapshots cached before reset credits existed have no such field.
  const resetCredits = account.resetCredits ?? null;
  const overageCredits = account.overageCredits ?? null;
  const overageLabel = overageCredits && overageCredits.balance !== null && overageCredits.balance > 0
    ? `${Math.round(overageCredits.balance).toLocaleString("en-US")} credits`
    : null;
  const footerNote = [
    resetCredits === null ? null : resetCreditsLabel(resetCredits),
    overageLabel,
  ].filter((part): part is string => part !== null).join(" · ");
  const name = snapshot?.organizationName ?? account.email ?? account.label;
  return (
    <UsagePanel name={name} summary={summary} startOpen={startOpen} observedAt={account.observedAt}
      observedLabel={account.error === null ? "Updated" : "Last successful update"}
      icon={account.provider === "claude" ? <GatewayClaudeIcon className="size-4 shrink-0" /> : <GatewayChatGPTIcon className="size-4 shrink-0" />}
      note={footerNote === "" ? null :
        <span title="One-off resets and ChatGPT overage credits">{footerNote}</span>}>
      {snapshot ? <div className="mt-1.5 space-y-1">
        <CreditGrantBar grants={grants} account={account.label} title={snapshot.organizationName}
          note={creditSnapshotNote(snapshot)} />
        {snapshot.error === undefined ? null : <p role="alert" className="text-2xs text-destructive-text">{snapshot.error}</p>}
      </div> :
      account.error !== null ? <div className="mt-2 space-y-2">
        <p role="alert" className="break-words text-xs text-destructive-text">
          Account needs attention. Usage is unavailable. {account.error}
        </p>
        <Button size="sm" variant="outline" onClick={reconnect}>Reconnect</Button>
      </div> : windows.length === 0 && apiCredits == null ? <p className="mt-2 text-xs text-muted-foreground">
        Usage unavailable
      </p> : <div className="mt-1.5 space-y-1">
        {windows.map((window) => <FooterUsageBar key={window.label} {...window} account={account.label} />)}
        {apiCredits == null ? null : <ApiCreditsBar benefit={apiCredits} account={account.label} />}
      </div>}
      {linkedCredits.length === 0 ? null : <div className="mt-1.5 space-y-1">
        {linkedCredits.map((credit) => <div key={credit.organizationName} className="space-y-1">
          <CreditGrantBar
            grants={credit.grants.filter((grant) => grant.expiresAt === null || grant.expiresAt > Date.now())}
            account={account.label} title={credit.organizationName}
            note={creditSnapshotNote(credit)} />
          {credit.error === undefined ? null : <p role="alert" className="text-2xs text-destructive-text">{credit.error}</p>}
        </div>)}
      </div>}
    </UsagePanel>
  );
}

// localStorage so a new tab or reload shows the last usage at once; load() then replaces it in place.
const FOOTER_USAGE_CACHE_KEY = "model-gateway.footer-usage.v3";
type FooterUsageSnapshot = {
  accounts: AccountSummary[]; fetchedAt: number;
  xUsage?: XUsageSnapshot | null; antigravityUsage?: AntigravityUsageSnapshot | null;
};
function cachedFooterUsage(): FooterUsageSnapshot | null {
  try {
    const raw = window.localStorage.getItem(FOOTER_USAGE_CACHE_KEY);
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || !Array.isArray((value as FooterUsageSnapshot).accounts) ||
      typeof (value as FooterUsageSnapshot).fetchedAt !== "number") return null;
    return value as FooterUsageSnapshot;
  } catch { return null; }
}
function cacheFooterUsage(snapshot: FooterUsageSnapshot): void {
  try { window.localStorage.setItem(FOOTER_USAGE_CACHE_KEY, JSON.stringify(snapshot)); } catch { /* Storage may be unavailable. */ }
}

function XUsagePanel({ usage }: { usage: XUsageSnapshot }) {
  const resetAt = usage.resetAt ?? (usage.resetDate === undefined ? null : Date.parse(`${usage.resetDate}T12:00:00`));
  const creditText = usage.extraBalanceUsd === undefined ? null : `${usd(usage.extraBalanceUsd)} extra credits`;
  const spentText = usage.extraSpentUsd === undefined ? null : `${usd(usage.extraSpentUsd)} used this month`;
  const note = [creditText, spentText].filter(Boolean).join(" · ");
  return <UsagePanel icon={<GatewayGrokIcon className="size-4 shrink-0" />} name={usage.email ?? "Grok + Cursor"}
    title={`${usage.email === undefined ? "" : `${usage.email} · `}Grok and Cursor share this weekly usage`}
    summary={usageSummary(usage.plan, [usage.weeklyUtilization])} note={note === "" ? null : note} observedAt={usage.observedAt}>
    <div className="mt-1.5 space-y-1">
      <FooterUsageBar label="7d" account="Grok + Cursor" utilization={usage.weeklyUtilization} resetAt={resetAt}
        title="Shared Grok and Cursor weekly usage" />
    </div>
  </UsagePanel>;
}

function AntigravityUsagePanel({ usage }: { usage: AntigravityUsageSnapshot }) {
  // Snapshots saved before the reader dropped it carry a placeholder plan.
  const plan = usage.plan === "Weekly quota" ? null : usage.plan;
  return <UsagePanel icon={<GatewayAntigravityIcon className="size-4 shrink-0" />} name={usage.email ?? "Google Antigravity"}
    title={`${usage.email === undefined ? "" : `${usage.email} · `}Google Antigravity weekly quota`}
    summary={usageSummary(plan, usage.groups.flatMap((group) => [group.weeklyUtilization, group.fiveHourUtilization ?? null]))}
    observedAt={usage.observedAt}>
    <div className="mt-1.5 space-y-1">
      {usage.groups.flatMap((group) => {
        const label = antigravityGroupLabel(group.name);
        // A group with a five-hour window gets "Gemini 5h" and "Gemini 7d" rows; otherwise one "Gemini" row.
        const weekly = <FooterUsageBar key={`${group.name}:7d`} label={group.fiveHourUtilization === undefined ? label : `${label} 7d`}
          account="Antigravity" utilization={group.weeklyUtilization} resetAt={group.resetAt ?? null} title={`${group.name}: weekly quota`} />;
        return group.fiveHourUtilization === undefined ? [weekly] : [
          <FooterUsageBar key={`${group.name}:5h`} label={`${label} 5h`} account="Antigravity"
            utilization={group.fiveHourUtilization} resetAt={group.fiveHourResetAt ?? null} title={`${group.name}: five-hour quota`} />,
          weekly,
        ];
      })}
    </div>
  </UsagePanel>;
}

export function GatewayUsageFooter({ dismiss }: { dismiss: () => void }) {
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const [snapshot, setSnapshot] = useState<FooterUsageSnapshot | null>(cachedFooterUsage);
  const xUsage = snapshot?.xUsage;
  const antigravityUsage = snapshot?.antigravityUsage;
  const hasExternalUsage = xUsage != null || antigravityUsage != null;
  const linkedCredits = new Map<string, Map<string, ApiCreditSnapshot>>();
  const accounts = snapshot === null ? null : distinctAccounts(snapshot.accounts.filter((account) => {
    if (account.kind === "oauth") return true;
    const credit = account.apiCreditSnapshot;
    if (credit === undefined) return false;
    const owner = snapshot.accounts.find((candidate) => candidate.kind === "oauth" && candidate.id === credit.ownerAccountId);
    if (owner === undefined) return true;
    const identity = accountIdentity(owner);
    const byOrganization = linkedCredits.get(identity) ?? new Map<string, ApiCreditSnapshot>();
    const previous = byOrganization.get(credit.organizationName);
    if (previous === undefined || credit.observedAt > previous.observedAt) byOrganization.set(credit.organizationName, credit);
    linkedCredits.set(identity, byOrganization);
    return false;
  }));
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [reconnectAccount, setReconnectAccount] = useState<AccountSummary | null>(null);
  const load = useCallback(async () => {
    try {
      const [next, sharedUsage, googleUsage] = await Promise.all([
        rpc.call("account.list", null),
        rpc.call("usage.xSnapshot", null).catch(() => undefined),
        rpc.call("usage.antigravitySnapshot", null).catch(() => undefined),
      ]);
      const updated = { accounts: next, fetchedAt: Date.now(), xUsage: sharedUsage, antigravityUsage: googleUsage };
      cacheFooterUsage(updated);
      setSnapshot(updated);
      setError(null);
    } catch (cause) { setError(errorText(cause)); }
  }, [rpc]);
  useEffect(() => {
    void load();
  }, [load]);
  useRealtime(MODEL_GATEWAY_ACCOUNTS_CHANGED, () => { void load(); });
  async function refresh() {
    if (refreshing || snapshot === null) return;
    setRefreshing(true);
    try {
      const refreshable = snapshot.accounts.filter((account) =>
        account.kind === "oauth" ||
        (account.kind === "api-key" && account.baseUrl === "https://api.openai.com/v1" && account.apiCreditSnapshot?.source === "billing"));
      await Promise.all(refreshable.map((account) => rpc.call("account.refreshUsage", { accountId: account.id })));
      await load();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setRefreshing(false);
    }
  }
  return (
    <section aria-label="Model usage" className="bg-surface">
      <div className="flex items-center justify-between border-b border-border px-3 py-1">
        <h2 className="text-xs font-semibold">Gateway usage</h2>
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" onClick={() => void refresh()} disabled={refreshing || accounts === null || (accounts.length === 0 && !hasExternalUsage)} aria-label="Refresh Gateway usage">
            <ActivityMotion motion="spin" active={refreshing} icon="RotateCcw" className="size-4" aria-hidden />
          </Button>
          <Button size="sm" variant="ghost" onClick={dismiss} aria-label="Close Gateway usage">
            <Icon name="X" className="size-4" />
          </Button>
        </div>
      </div>
      {error === null ? null : <p role="alert" className="px-4 py-2 text-xs text-destructive-text">{error}</p>}
      {accounts === null ? <p className="px-4 py-5 text-xs text-muted-foreground">Loading accounts…</p> :
        accounts.length === 0 && !hasExternalUsage ? <p className="px-4 py-5 text-xs text-muted-foreground">No subscription accounts connected.</p> :
        <div className="divide-y divide-border">
          {accounts.sort((left, right) => left.provider.localeCompare(right.provider)).map((account) => <GatewayAccountPanel key={accountIdentity(account)} account={account} startOpen={accounts.length === 1 && !hasExternalUsage} linkedCredits={[...(linkedCredits.get(accountIdentity(account))?.values() ?? [])]} reconnect={() => setReconnectAccount(account)} />)}
          {xUsage == null ? null : <XUsagePanel usage={xUsage} />}
          {antigravityUsage == null ? null : <AntigravityUsagePanel usage={antigravityUsage} />}
        </div>}
      {reconnectAccount === null ? null : <ReconnectAccountDialog account={reconnectAccount} close={() => { setReconnectAccount(null); void load(); }} />}
    </section>
  );
}
/** Keep wildcard families short; use picker names for concrete models. */
function modelName(model: string): string {
  const family = /^claude-([a-z]+)-/u.exec(model)?.[1];
  return model.includes("*") && family !== undefined ? capitalize(family) : modelDisplayName(model);
}
/** "Sonnet or Opus", "gpt-6-luna, gpt-6-sol or gpt-6-astra". */
function orList(items: string[]): string {
  return items.length < 2
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}
const MESSAGES_KINDS = new Set<string>([
  "claude-oauth",
  "claude-key",
  "anthropic-compatible-key",
]);
/** Protocol rewrites are reference detail, not route subtitles. */
function mappedModelRows(
  harness: Harness,
  entries: string[],
  accounts: AccountSummary[],
  labels: (entry: string) => string,
  modelMap: AccountPoolConfig["modelMap"],
): Array<{ entry: string; upstream: string; rows: Array<{ source: string; target: string }> }> {
  return entries.flatMap((entry) => {
    const account = accounts.find((candidate) => candidate.id === entry);
    const kind = account === undefined ? entry.slice(0, entry.indexOf(":")) : upstreamKind(account);
    if (MESSAGES_KINDS.has(kind) === (harness === "claude-code") && !kind.endsWith("-compatible-key")) return [];
    const mapKey = account === undefined ? entry : `${kind}:${account.label}`;
    const byTarget = new Map<string, string[]>();
    for (const [pattern, model] of Object.entries({ ...modelMap[kind], ...modelMap[mapKey] }))
      byTarget.set(model, [...(byTarget.get(model) ?? []), modelName(pattern)]);
    return byTarget.size === 0 ? [] : [{
      entry, upstream: labels(entry),
      rows: [...byTarget].map(([target, sources]) => ({ source: sources.join(", "), target: modelDisplayName(target) })),
    }];
  });
}

function SettingsBadge({
  children,
  title,
}: {
  children: ReactNode;
  title?: string;
}) {
  return (
    <span
      title={title}
      className="shrink-0 rounded-sm border border-border bg-muted/40 px-1.5 py-0.5 text-2xs leading-none text-subtle-foreground"
    >
      {children}
    </span>
  );
}

function SettingsSection({
  title,
  id,
  description,
  action,
  insetHeading = false,
  children,
}: {
  title: string;
  id?: string;
  description?: string;
  action?: ReactNode;
  insetHeading?: boolean;
  children: ReactNode;
}) {
  const heading = (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        {insetHeading ? <h3 className="text-sm font-medium text-foreground">{title}</h3> : <h2 className="text-sm font-medium text-foreground">{title}</h2>}
        {insetHeading && description ? <p className="mt-0.5 text-xs leading-snug text-muted-foreground">{description}</p> : null}
      </div>
      {action === undefined ? null : <div className="shrink-0 self-start">{action}</div>}
    </div>
  );
  return (
    <section id={id} className="space-y-4">
      {insetHeading ? null : heading}
      {!insetHeading && description ? <p className="text-xs leading-relaxed text-muted-foreground">{description}</p> : null}
      <div className="min-w-0 rounded-md border border-border bg-surface-recessed/70 px-3">
        {insetHeading ? <div className="border-b border-border/60 py-3">{heading}</div> : null}
        {children}
      </div>
    </section>
  );
}

function SubHeading({ children }: { children: ReactNode }) {
  return (
    <h3 className="pt-3 pb-1 text-2xs font-medium uppercase tracking-wide text-subtle-foreground/75">
      {children}
    </h3>
  );
}

function EmptyRow({ children }: { children: ReactNode }) {
  return <p className="py-2.5 text-sm text-subtle-foreground">{children}</p>;
}

const restrictDragToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});
const dragModifiers: Modifier[] = [restrictDragToVerticalAxis];

function DragHandle({
  label,
  disabled,
  sortable,
}: {
  label: string;
  disabled: boolean;
  sortable: ReturnType<typeof useSortable>;
}) {
  return (
    <Button
      ref={sortable.setActivatorNodeRef}
      type="button"
      variant="ghost"
      size="icon"
      className="size-8 shrink-0 touch-none text-muted-foreground enabled:cursor-grab enabled:active:cursor-grabbing"
      disabled={disabled}
      aria-label={label}
      {...sortable.attributes}
      {...sortable.listeners}
    >
      <Icon name="DragDropVertical" aria-hidden="true" />
    </Button>
  );
}

type AccountAction = "toggle" | "priority" | "refresh" | "remove" | "reconnect";

/** One Upstreams row: an OAuth account or an API key. */
function UpstreamRow({
  account,
  pending,
  onAction,
  onOpen,
}: {
  account: AccountSummary;
  pending: boolean;
  onAction: (action: AccountAction, trigger: HTMLButtonElement | null) => void;
  onOpen: () => void;
}) {
  const status = statusPresentation(account);
  const quota = quotaSummary(account);
  const spend = account.apiSpend;
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  return (
    <div
      className={cn(
        "group -mx-2 flex min-w-0 items-center gap-2 rounded-md px-2 py-3 transition-colors hover:bg-state-hover focus-within:bg-state-hover",
        !account.enabled && "opacity-55",
      )}
    >
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Open ${accountDisplayName(account)}`}
        onClick={onOpen}
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="truncate text-sm font-medium text-foreground">
              {accountDisplayName(account)}
            </span>
            <SettingsBadge
              title={
                upstreamKind(account) === "claude-oauth" ? CLAUDE_ONLY : undefined
              }
            >
              {kindLabel(account)}
            </SettingsBadge>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-subtle-foreground/75">
            <span className="inline-flex shrink-0 items-center gap-1.5">
              <span className={cn("size-1.5 rounded-full", status.dot)} />
              {status.label}
            </span>
            {quota === null ? null : (
              <span className="tabular-nums">{quota}</span>
            )}
            {spend === undefined ? null : spend === null ? (
              <span>API balance unavailable</span>
            ) : (
              <span className="tabular-nums" title={`Reported by Boundless ${relative(spend.observedAt)}. Key spend: $${spend.keySpentUsd}.`}>
                {spend.balanceUsd === null ? "No team balance limit" : `${usd(spend.balanceUsd)} team balance`}
                {" · "}{usd(spend.keySpentUsd)} key spend
                {spend.keyLimitUsd === null ? "" : ` / ${usd(spend.keyLimitUsd)}`}
              </span>
            )}
            {account.lastUsedAt === null ? null : (
              <span>used {relative(account.lastUsedAt)}</span>
            )}
          </div>
        </div>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={actionsTrigger}
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0 data-[state=open]:bg-state-active"
            aria-label={`${accountDisplayName(account)} actions`}
          >
            <Icon name="MoreHorizontal" className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem
            disabled={pending}
            onSelect={() => onAction("toggle", actionsTrigger.current)}
          >
            <Icon name={account.enabled ? "Circle" : "CircleCheck"} />
            {account.enabled ? "Disable" : "Enable"}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={pending}
            onSelect={() => onAction("priority", actionsTrigger.current)}
          >
            <Icon name="ListView" />
            Set priority…
          </DropdownMenuItem>
          {account.kind === "oauth" || spend !== undefined ? (
            <DropdownMenuItem
              disabled={pending || !account.enabled}
              onSelect={() => onAction("refresh", actionsTrigger.current)}
            >
              <Icon name="RotateCcw" />
              Refresh usage
            </DropdownMenuItem>
          ) : null}
          {account.kind === "oauth" ? <DropdownMenuItem disabled={pending} onSelect={() => onAction("reconnect", actionsTrigger.current)}>
            <Icon name="UserRound" />Reconnect
          </DropdownMenuItem> : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabled={pending}
            onSelect={() => onAction("remove", actionsTrigger.current)}
          >
            <Icon name="Trash2" />
            Remove
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <button
        type="button"
        aria-label={`Open ${accountDisplayName(account)} details`}
        onClick={onOpen}
      >
        <ResourceRowDetailChevron />
      </button>
    </div>
  );
}

function ChainRow({
  title,
  option,
  pending,
  reorderDisabled,
  onRemove,
}: {
  title: string;
  option: ChainOption;
  pending: boolean;
  reorderDisabled: boolean;
  onRemove: (() => void) | null;
}) {
  const sortable = useSortable({
    id: option.entry,
    disabled: pending || reorderDisabled,
  });
  return (
    <div
      ref={sortable.setNodeRef}
      style={{
        transform: CSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
      className={cn(
        "flex items-center gap-3 text-sm",
        sortable.isDragging &&
          "relative z-10 rounded-md bg-card opacity-90 shadow-lift",
      )}
    >
      <DragHandle
        label={`Reorder ${option.label} in ${title}`}
        disabled={pending || reorderDisabled}
        sortable={sortable}
      />
      <div className="group -mx-2 flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 transition-colors hover:bg-state-hover focus-within:bg-state-hover">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm text-foreground">
              {option.label}
            </span>
            {option.blocked === null ? null : (
              <SettingsBadge>Blocked</SettingsBadge>
            )}
          </div>
          {option.blocked === null ? (
            <p className="text-xs text-muted-foreground">{option.description}</p>
          ) : (
            <div className="text-xs text-destructive-text">{option.blocked}</div>
          )}
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          disabled={pending || onRemove === null}
          aria-label={`Remove ${option.label} from ${title}`}
          onClick={onRemove ?? undefined}
        >
          <Icon name="X" className="size-4" />
        </Button>
      </div>
    </div>
  );
}

type AddChoice =
  | "claude-login"
  | "codex-login"
  | "claude-import"
  | "codex-import"
  | "api-key";

function AddUpstreamMenu({
  onChoose,
}: {
  onChoose: (choice: AddChoice, trigger: HTMLButtonElement | null) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const items: Array<{
    choice: AddChoice;
    icon: "UserRound" | "Download" | "Plus";
    title: string;
    hint: string;
  }> = [
    {
      choice: "claude-login",
      icon: "UserRound",
      title: "Sign in to Claude",
      hint: "Authorize in your browser",
    },
    {
      choice: "codex-login",
      icon: "UserRound",
      title: "Sign in to ChatGPT",
      hint: "Authorize with a device code",
    },
    {
      choice: "claude-import",
      icon: "Download",
      title: "Import Claude login",
      hint: "From this BB server",
    },
    {
      choice: "codex-import",
      icon: "Download",
      title: "Import ChatGPT login",
      hint: "From this BB server",
    },
    {
      choice: "api-key",
      icon: "Plus",
      title: "Add API key",
      hint: "Anthropic, Messages or Responses",
    },
  ];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button ref={trigger} size="sm" variant="outline">
          <Icon name="Plus" className="size-3.5" />
          Add
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        {items.map((item) => (
          <DropdownMenuItem
            key={item.choice}
            className="items-start py-2"
            onSelect={() => onChoose(item.choice, trigger.current)}
          >
            <Icon name={item.icon} className="mt-0.5" />
            <span>
              <span className="block">{item.title}</span>
              <span className="block text-xs text-muted-foreground">
                {item.hint}
              </span>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function StepIndicator({ step }: { step: 1 | 2 | 3 }) {
  return (
    <div className="flex gap-1.5" aria-label={`Step ${step} of 3`}>
      {[1, 2, 3].map((value) => (
        <span
          key={value}
          className={cn(
            "h-1 flex-1 rounded-full",
            value <= step ? "bg-primary" : "bg-muted",
          )}
        />
      ))}
    </div>
  );
}
function QuotaDetail({
  label,
  quota,
  threshold,
}: {
  label: string;
  quota: FamilyQuota | null;
  threshold: number;
}) {
  const utilization = quota?.utilization ?? null;
  return (
    <div className="grid grid-cols-[7rem_1fr] items-center gap-3 text-sm">
      <div className="text-muted-foreground">{label}</div>
      <div className="min-w-0">
        <div className="mb-1 h-1.5 overflow-hidden rounded-full bg-muted">
          <div
            className={cn(
              "h-full rounded-full",
              utilization !== null && utilization >= 1
                ? "bg-destructive"
                : utilization !== null && utilization >= threshold - 0.1
                  ? "bg-warning"
                  : "bg-primary",
            )}
            style={{
              width: `${Math.min(100, Math.max(0, (utilization ?? 0) * 100))}%`,
            }}
          />
        </div>
        <div className="text-xs text-muted-foreground">
          {percent(utilization)}
          {quota?.resetAt === null || quota === null
            ? ""
            : ` · ${resetLabel(quota.resetAt)}`}{" "}
          · will be skipped at {Math.round(threshold * 100)}%
        </div>
      </div>
    </div>
  );
}
function DrawerFrame({
  title,
  onClose,
  children,
  footer,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between border-b border-border px-5 py-4">
        <GatewayDialogTitle className="text-base font-semibold text-foreground">{title}</GatewayDialogTitle>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Close"
          onClick={onClose}
        >
          <Icon name="X" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-5">
        {children}
      </div>
      {footer ? (
        <div className="flex items-center gap-2 border-t border-border px-5 py-4">
          {footer}
        </div>
      ) : null}
    </div>
  );
}

function ConfigFieldRow({
  label,
  description,
  error,
  children,
}: {
  label: string;
  description: ReactNode;
  error: string | null;
  children: ReactNode;
}) {
  return (
    <div className="gateway-config-field flex items-start justify-between gap-4 py-3">
      <div className="min-w-0">
        <div className="text-sm text-foreground">{label}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {description}
        </div>
      </div>
      <div className="w-80 max-w-[50%] shrink-0">
        {children}
        {error === null ? null : (
          <p className="mt-1 text-xs text-destructive-text" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

/** One Routes row: switch, harness, its chain in plain names, the model rewrites and Jev. */
function RouteRow({
  harness,
  enabled,
  disabled,
  chain,
  automatic,
  onToggle,
  onEdit,
}: {
  harness: Harness;
  enabled: boolean;
  disabled: boolean;
  chain: ChainOption[];
  automatic: boolean;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
}) {
  const title = HARNESS_TITLES[harness];
  return (
    <div className="gateway-route flex items-start gap-3 py-3">
      <Switch
        className="mt-0.5"
        checked={enabled}
        disabled={disabled}
        aria-label={`Route ${title} threads`}
        onCheckedChange={onToggle}
      />
      <div className="gateway-route-copy grid min-w-0 flex-1 grid-cols-[6.5rem_1fr] gap-x-3 gap-y-0.5">
        <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
          {title}{automatic ? <SettingsBadge>Auto</SettingsBadge> : null}
        </span>
        <span
          className={cn(
            "flex min-w-0 flex-wrap items-baseline gap-x-1 text-sm",
            enabled ? "text-foreground" : "text-subtle-foreground",
          )}
        >
          {chain.length === 0
            ? "—"
            : chain.map((option, index) => (
                <span key={option.entry} className="inline-flex min-w-0 items-baseline gap-1">
                  {index === 0 ? null : <span aria-hidden>→</span>}
                  <span
                    className={cn("break-words", option.blocked !== null && "text-destructive-text line-through")}
                    title={option.blocked ?? option.description}
                  >{option.label}</span>
                </span>
              ))}
        </span>
      </div>
      <Button
        size="sm"
        variant="outline"
        aria-label={`Edit ${title} route`}
        onClick={onEdit}
      >
        Edit
      </Button>
    </div>
  );
}

export function ModelGatewaySettings() {
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const navigate = useBbNavigate();
  const [setupOpen, setSetupOpen] = useState(false);
  const [reconnectAccount, setReconnectAccount] = useState<AccountSummary | null>(null);
  const [status, setStatus] = useState<PoolStatus | null>(null);
  const [config, setConfig] = useState<AccountPoolConfig | null>(null);
  const [routing, setRouting] = useState<RoutingState | null>(null);
  const [chainOptions, setChainOptions] = useState<Record<
    Harness,
    ChainOption[]
  > | null>(null);
  const [live, setLive] = useState<LiveState | null>(null);
  const [drafts, setDrafts] = useState<ConfigDrafts>({
    anthropicUpstreamBaseUrl: "",
    codexUpstreamBaseUrl: "",
    switchThreshold: "",
  });
  const [configErrors, setConfigErrors] = useState<ConfigErrors>({
    anthropicUpstreamBaseUrl: null,
    codexUpstreamBaseUrl: null,
    switchThreshold: null,
  });
  const [jevModel, setJevModel] = useState("");
  const [mapDraft, setMapDraft] = useState({ key: "", pattern: "", model: "" });
  const [drawer, setDrawer] = useState<DrawerState>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [optimisticChain, setOptimisticChain] = useState<{
    harness: Harness;
    entries: string[];
  } | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  const [loginStep, setLoginStep] = useState<LoginStep | null>(null);
  const [codexStep, setCodexStep] = useState<CodexLoginStep | null>(null);
  const [loginDone, setLoginDone] = useState<string | null>(null);
  const [pastedCode, setPastedCode] = useState("");
  const [keyDraft, setKeyDraft] = useState<KeyDraft>(EMPTY_KEY_DRAFT);
  const [priority, setPriority] = useState("100");
  const [countdown, setCountdown] = useState(0);
  const mounted = useRef(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedTrigger = useRef<HTMLButtonElement>(null);
  const afterEditorClose = useRef<(() => void) | null>(null);
  const editorTrigger = useRef<HTMLElement | null>(null);
  const threshold = config?.switchThreshold ?? 0.98;
  const applyConfig = useCallback((next: AccountPoolConfig) => {
    setConfig(next);
    setDrafts(configDrafts(next));
    setJevModel(next.auto.model);
  }, []);
  const refresh = useCallback(async () => {
    try {
      const [nextStatus, nextRouting, nextOptions, nextLive] =
        await Promise.all([
          rpc.call("status.get", null),
          rpc.call("routing.get", null),
          rpc.call("chain.options", null),
          rpc.call("live.get", null),
        ]);
      if (!mounted.current) return;
      setStatus(nextStatus);
      setRouting(nextRouting);
      setChainOptions(nextOptions);
      setLive(nextLive);
    } catch (loadError) {
      if (mounted.current) setError(errorText(loadError));
    }
  }, [rpc]);
  // Config changes move the chain labels and the Jev ladders (they follow the model map).
  const refreshConfig = useCallback(async () => {
    try {
      const [next, nextOptions, nextRouting] = await Promise.all([
        rpc.call("config.get", null),
        rpc.call("chain.options", null),
        rpc.call("routing.get", null),
      ]);
      if (!mounted.current) return;
      applyConfig(next);
      setChainOptions(nextOptions);
      setRouting(nextRouting);
    } catch (loadError) {
      if (mounted.current) setError(errorText(loadError));
    }
  }, [applyConfig, rpc]);
  const refreshLive = useCallback(async () => {
    try {
      const next = await rpc.call("live.get", null);
      if (mounted.current) setLive(next);
    } catch (loadError) {
      if (mounted.current) setError(errorText(loadError));
    }
  }, [rpc]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    void refreshConfig();
    return () => {
      mounted.current = false;
    };
  }, [refresh, refreshConfig]);
  useRealtime(MODEL_GATEWAY_ACCOUNTS_CHANGED, () => {
    void refresh();
  });
  useRealtime(MODEL_GATEWAY_CONFIG_CHANGED, () => {
    void refreshConfig();
  });
  useRealtime(MODEL_GATEWAY_ROUTE_CHANGED, () => {
    void refreshLive();
  });
  useEffect(() => {
    if (codexStep === null || loginDone !== null) return;
    const update = () =>
      setCountdown(
        Math.max(0, Math.ceil((codexStep.expiresAt - Date.now()) / 1_000)),
      );
    update();
    const interval = window.setInterval(update, 1_000);
    return () => window.clearInterval(interval);
  }, [codexStep, loginDone]);
  useEffect(() => {
    if (codexStep === null || loginDone !== null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const result = await rpc.call("codexLogin.poll", {
          sessionId: codexStep.sessionId,
        });
        if (cancelled) return;
        if (result.status === "complete") {
          setLoginDone(result.account.label);
          setCodexStep(null);
          await refresh();
        } else if (result.status === "error") {
          setCodexStep(null);
          setError(result.message);
        } else timer = setTimeout(poll, codexStep.intervalMs);
      } catch (pollError) {
        if (!cancelled) setError(errorText(pollError));
      }
    };
    timer = setTimeout(poll, codexStep.intervalMs);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [codexStep, loginDone, refresh, rpc]);
  const accounts = [...(status?.accounts ?? [])].sort(
    (left, right) =>
      UPSTREAM_KINDS.indexOf(upstreamKind(left)) -
      UPSTREAM_KINDS.indexOf(upstreamKind(right)),
  );
  const keys = accounts.filter((account) => account.kind === "api-key");
  const jevKeys = keys.filter(
    (account) => upstreamKind(account) === "responses-compatible-key",
  );
  const selectedAccount =
    drawer?.kind === "account" ||
    drawer?.kind === "priority" ||
    drawer?.kind === "remove"
      ? (accounts.find((account) => account.id === drawer.accountId) ?? null)
      : null;
  const keyKind =
    KEY_KINDS.find((option) => option.kind === keyDraft.kind) ?? KEY_KINDS[0]!;
  const keyDraftError =
    keyDraft.label.length > 0 && !KEY_LABEL.test(keyDraft.label)
      ? "Labels use letters, digits, '.', '_' and '-' only."
      : keyKind.needsBaseUrl && keyDraft.baseUrl.trim().length > 0
        ? httpUrlError(keyDraft.baseUrl.trim())
        : null;
  const modelMapKeys = [
    ...UPSTREAM_KINDS,
    ...keys.flatMap((account) =>
      KEY_LABEL.test(account.label)
        ? [`${upstreamKind(account)}:${account.label}`]
        : [],
    ),
  ];
  const fallbackThreads =
    live?.threads.filter((route) => route.entryIndex > 0) ?? [];
  const autoThreads =
    live?.threads.filter((route) => route.autoModel !== null) ?? [];
  const latestAuto = [...autoThreads].sort(
    (left, right) => right.usedAt - left.usedAt,
  )[0];
  const liveParts = [
    fallbackThreads.length > 0 &&
      `${fallbackThreads.length} ${fallbackThreads.length === 1 ? "thread" : "threads"} on a fallback`,
    latestAuto !== undefined &&
      `${autoThreads.length} on a Jev pick, latest ${autoPick(latestAuto.autoModel, latestAuto.autoReason)}`,
    (live?.holds.length ?? 0) > 0 &&
      `${live?.holds.length} ${live?.holds.length === 1 ? "account" : "accounts"} held`,
  ].filter((part): part is string => typeof part === "string");
  async function run(key: string, action: () => Promise<void>): Promise<void> {
    if (pending !== null) return;
    setPending(key);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (actionError) {
      setError(errorText(actionError));
    } finally {
      setPending(null);
    }
  }
  /** Config edits: apply the returned config now, the realtime event refreshes the rest. */
  function saveConfig(
    key: string,
    save: () => Promise<AccountPoolConfig>,
  ): Promise<void> {
    return run(key, async () => {
      applyConfig(await save());
      setChainOptions(await rpc.call("chain.options", null));
    });
  }
  function updateConfigDraft(field: ConfigField, value: string): void {
    setDrafts((current) => ({ ...current, [field]: value }));
    setConfigErrors((current) => ({ ...current, [field]: null }));
  }
  async function saveConfigField(field: ConfigField): Promise<void> {
    if (config === null || pending !== null) return;
    let update: AccountPoolConfigSetInput;
    if (field === "switchThreshold") {
      const raw = drafts.switchThreshold.trim();
      const value = Number(raw);
      if (
        raw.length === 0 ||
        !Number.isFinite(value) ||
        value <= 0 ||
        value > 1
      ) {
        setConfigErrors((current) => ({
          ...current,
          switchThreshold: "Must be greater than 0 and at most 1.",
        }));
        return;
      }
      if (value === config.switchThreshold) return;
      update = { switchThreshold: value };
    } else {
      const value = drafts[field].trim();
      const validationError = httpUrlError(value);
      if (validationError !== null) {
        setConfigErrors((current) => ({
          ...current,
          [field]: validationError,
        }));
        return;
      }
      if (value === config[field]) return;
      update =
        field === "anthropicUpstreamBaseUrl"
          ? { anthropicUpstreamBaseUrl: value }
          : { codexUpstreamBaseUrl: value };
    }
    setPending(`config-${field}`);
    setConfigErrors((current) => ({ ...current, [field]: null }));
    try {
      applyConfig(await rpc.call("config.set", update));
    } catch (saveError) {
      setConfigErrors((current) => ({
        ...current,
        [field]: errorText(saveError),
      }));
    } finally {
      setPending(null);
    }
  }
  async function startClaude(): Promise<void> {
    setDrawer({ kind: "claude-login" });
    setLoginDone(null);
    await run("claude-login", async () => {
      const started = await rpc.call("login.start", null);
      setLoginStep(started);
      setPastedCode("");
    });
  }
  async function startCodex(): Promise<void> {
    setDrawer({ kind: "codex-login" });
    setLoginDone(null);
    await run("codex-login", async () => {
      setCodexStep(await rpc.call("codexLogin.start", null));
    });
  }
  async function chooseAdd(choice: AddChoice): Promise<void> {
    if (choice === "claude-login") return startClaude();
    if (choice === "codex-login") return startCodex();
    if (choice === "api-key") {
      setDrawer({ kind: "api-key" });
      return;
    }
    const provider: PoolProvider =
      choice === "claude-import" ? "claude" : "codex";
    await run(`import-${provider}`, async () => {
      await rpc.call("account.add", {
        provider,
        source: { kind: "import" },
        label: null,
        priority: 100,
      });
    });
  }
  async function accountAction(
    account: AccountSummary,
    action: AccountAction,
  ): Promise<void> {
    if (action === "reconnect") {
      setDrawer(null);
      setReconnectAccount(account);
      return;
    }
    if (action === "priority") {
      setPriority(String(account.priority));
      setDrawer({ kind: "priority", accountId: account.id });
      return;
    }
    if (action === "remove") {
      setDrawer({ kind: "remove", accountId: account.id });
      return;
    }
    await run(`${action}-${account.id}`, async () => {
      if (action === "toggle")
        await rpc.call(account.enabled ? "account.disable" : "account.enable", {
          id: account.id,
        });
      if (action === "refresh")
        await rpc.call("account.refreshUsage", { accountId: account.id });
    });
  }
  async function saveChain(harness: Harness, entries: string[]): Promise<void> {
    setOptimisticChain({ harness, entries });
    try {
      await saveConfig(`chain-${harness}`, () =>
        rpc.call("chain.set", { harness, entries }),
      );
    } finally {
      setOptimisticChain(null);
    }
  }
  async function reorderChain(
    harness: Harness,
    entries: string[],
    event: DragEndEvent,
  ): Promise<void> {
    if (pending !== null || event.over === null) return;
    const from = entries.indexOf(String(event.active.id));
    const to = entries.indexOf(String(event.over.id));
    if (from < 0 || to < 0 || from === to) return;
    await saveChain(harness, arrayMove(entries, from, to));
  }
  function chainEntries(harness: Harness): string[] {
    return optimisticChain?.harness === harness
      ? optimisticChain.entries
      : (config?.chains[harness] ?? []);
  }
  function chainOption(harness: Harness, entry: string): ChainOption {
    const option = chainOptions?.[harness].find((candidate) => candidate.entry === entry) ?? { entry, label: entry, blocked: null };
    const account = accounts.find((candidate) => candidate.id === entry || `${upstreamKind(candidate)}:${candidate.label}` === entry);
    const kind = account === undefined ? entry.slice(0, entry.indexOf(":")) as UpstreamKind : upstreamKind(account);
    if (account === undefined) return { ...option, description: UPSTREAM_SCOPES[kind] ?? "Saved upstream" };
    let label = accountDisplayName(account);
    if (account.kind === "api-key") {
      const duplicate = keys.find((other) => other.id !== account.id && accountDisplayName(other) === label);
      if (duplicate !== undefined)
        label += kindLabel(duplicate) === kindLabel(account) ? ` (${account.label})` : ` · ${kindLabel(account)}`;
    }
    return { ...option, label, description: kindLabel(account) };
  }
  /** Why the Jev switch cannot turn on, or null. The key comes from Advanced, or the only key there is. */
  function autoBlock(): string | null {
    if (jevKeys.length === 0)
      return "Add a Responses-compatible key in Credentials.";
    if (config?.auto.key === null && jevKeys.length > 1)
      return "Choose a Jev key in Advanced.";
    return null;
  }
  function closeDrawer(): void {
    if (drawer?.kind === "codex-login" && codexStep !== null)
      void rpc.call("codexLogin.cancel", { sessionId: codexStep.sessionId });
    setDrawer(null);
    setLoginStep(null);
    setCodexStep(null);
    setLoginDone(null);
    setKeyDraft(EMPTY_KEY_DRAFT);
    setError(null);
  }
  function openAdvanced(): void {
    afterEditorClose.current = () => {
      advancedTrigger.current?.focus({ preventScroll: true });
      advancedTrigger.current?.scrollIntoView({ block: "start" });
    };
    setAdvancedOpen(true);
    closeDrawer();
  }
  function openCredentials(): void {
    afterEditorClose.current = () => {
      const section = document.getElementById("gateway-credentials");
      section?.querySelector("button")?.focus({ preventScroll: true });
      section?.scrollIntoView({ block: "start" });
    };
    closeDrawer();
  }
  const hubHosts =
    status?.hosts.map((host) => host.hostName ?? host.hostId).join(", ") ||
    "no machines";
  const routeHarness = drawer?.kind === "route" ? drawer.harness : null;
  return (
    <div className="gateway-settings w-full space-y-6">
      <div className="space-y-3 rounded-md border border-border bg-surface-recessed/70 px-3 py-3">
        <p className="text-xs text-subtle-foreground/75" title={hubHosts}>
          Hub {status?.accepting ? "accepting" : "not accepting"} ·{" "}
          {status?.inFlight ?? 0} in flight · {status?.hosts.length ?? 0} machines
        </p>
        {liveParts.length === 0 ? null : (
          <div
            role="status"
            className="flex items-center justify-between gap-3 rounded-md border border-warning/40 px-3 py-1.5 text-xs text-warning-text"
          >
            <span className="min-w-0 truncate">{liveParts.join(" · ")}</span>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 shrink-0"
              onClick={() => setDrawer({ kind: "live" })}
            >
              Show
            </Button>
          </div>
        )}
      </div>
      {error === null || drawer !== null ? null : (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-surface-destructive px-3 py-2 text-sm text-destructive-text"
        >
          {error}
        </div>
      )}
      <SettingsSection
        title="Routes"
        description="Choose each harness's upstream order. Turn off to use its own login."
        insetHeading
      >
        {routing?.blockedBy === null || routing === null ? null : (
          <div
            role="status"
            className="mt-3 rounded-md border border-warning/40 px-3 py-2 text-sm text-warning-text"
          >
            {routing.blockedBy}
          </div>
        )}
        <div className="divide-y divide-border/60">
          {ROUTING_TARGETS.map(({ target, harness }) => (
            <RouteRow
              key={target}
              harness={harness}
              enabled={routing?.enabled[target] ?? false}
              disabled={routing === null || pending !== null}
              chain={chainEntries(harness).map((entry) =>
                chainOption(harness, entry),
              )}
              automatic={config?.auto.harnesses.includes(harness) ?? false}
              onToggle={(enabled) =>
                void run(`routing-${target}`, async () => {
                  await rpc.call("routing.set", { provider: target, enabled });
                })
              }
              onEdit={() => setDrawer({ kind: "route", harness })}
            />
          ))}
        </div>
      </SettingsSection>
      <SettingsSection title="Preferences">
        <div className="flex items-center justify-between gap-4 py-3">
          <div className="min-w-0">
            <div className="text-sm">Claude OAuth across harnesses</div>
            <p className="mt-0.5 text-xs text-muted-foreground">May conflict with Anthropic's terms. Off limits OAuth to Claude Code.</p>
          </div>
          <Switch aria-label="Allow Claude OAuth across harnesses" checked={config?.allowClaudeOAuthAcrossHarnesses ?? false} disabled={config === null || pending !== null}
            onCheckedChange={(checked) => void saveConfig("claude-oauth-opt-in", () => rpc.call("config.set", { allowClaudeOAuthAcrossHarnesses: checked }))} />
        </div>
      </SettingsSection>
      <SettingsSection
        title="Credentials"
        id="gateway-credentials"
        description="Upstream accounts and API keys. Saved keys stay hidden."
        action={<AddUpstreamMenu onChoose={(choice, trigger) => {
          if (choice === "api-key" || choice === "claude-login" || choice === "codex-login") editorTrigger.current = trigger;
          void chooseAdd(choice);
        }} />}
      >
        {status === null ? (
          <p className="py-2.5 text-sm text-muted-foreground">Loading…</p>
        ) : accounts.length === 0 ? (
          <EmptyRow>
            No upstreams yet. Add an account or API key before routing threads.
          </EmptyRow>
        ) : (
          <div className="divide-y divide-border/60">
            {accounts.map((account) => (
              <UpstreamRow
                key={account.id}
                account={account}
                pending={pending !== null}
                onAction={(action, trigger) => {
                  if (action === "priority" || action === "remove") editorTrigger.current = trigger;
                  void accountAction(account, action);
                }}
                onOpen={() =>
                  setDrawer({ kind: "account", accountId: account.id })
                }
              />
            ))}
          </div>
        )}
      </SettingsSection>
      <section className="space-y-4">
      <h2 className="text-sm font-medium text-foreground">Advanced</h2>
      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen} className="min-w-0 rounded-md border border-border bg-surface-recessed/70 px-3">
        <CollapsibleTrigger ref={advancedTrigger} aria-label="Advanced" className="flex w-full items-center gap-2 py-3 text-sm font-medium text-foreground">
          <Icon
            name="ChevronRight"
            className="size-4 transition-transform [[data-state=open]>&]:rotate-90"
          />
          Model map and limits
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="border-t border-border/60 pb-3">
            <SubHeading>Model map</SubHeading>
            <p className="pb-1 text-xs leading-snug text-muted-foreground">
              Rewrite models with * patterns. A kind:label mapping overrides its kind.
            </p>
            {config === null ? null : (
              <>
                {Object.keys(config.modelMap).length === 0 ? (
                  <EmptyRow>No model rewrites.</EmptyRow>
                ) : (
                  <div className="divide-y divide-border">
                    {Object.entries(config.modelMap).flatMap(([key, rows]) =>
                      Object.entries(rows).map(([pattern, model]) => (
                        <div key={`${key} ${pattern}`} className="flex min-w-0">
                          <div className="gateway-model-map group -mx-2 flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-sm transition-colors hover:bg-state-hover">
                            <SettingsBadge>{key}</SettingsBadge>
                            <span className="truncate font-mono text-xs text-foreground">
                              {pattern}
                            </span>
                            <Icon
                              name="ArrowRight"
                              className="size-3.5 shrink-0 text-subtle-foreground"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                              {model}
                            </span>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 shrink-0"
                              disabled={pending !== null}
                              aria-label={`Remove ${key} ${pattern}`}
                              onClick={() =>
                                void saveConfig(`map-${key}-${pattern}`, () =>
                                  rpc.call("modelMap.set", {
                                    key,
                                    pattern,
                                    model: null,
                                  }),
                                )
                              }
                            >
                              <Icon name="X" className="size-4" />
                            </Button>
                          </div>
                        </div>
                      )),
                    )}
                  </div>
                )}
                <div className="gateway-map-inputs flex flex-wrap items-center gap-2 border-t border-border py-2.5">
                  <Select
                    value={mapDraft.key}
                    onValueChange={(key) => {
                      if (modelMapKeys.includes(key))
                        setMapDraft((current) => ({ ...current, key }));
                    }}
                  >
                    <SelectTrigger
                      className="h-8 w-56"
                      aria-label="Model map upstream"
                    >
                      <SelectValue placeholder="Upstream kind or key" />
                    </SelectTrigger>
                    <SelectContent className="z-[70]">
                      {modelMapKeys.map((key) => (
                        <SelectItem key={key} value={key}>
                          {key}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    className="h-8 w-40"
                    aria-label="Model pattern"
                    placeholder="claude-opus-*"
                    value={mapDraft.pattern}
                    onChange={(event) =>
                      setMapDraft((current) => ({
                        ...current,
                        pattern: event.target.value,
                      }))
                    }
                  />
                  <Input
                    className="h-8 w-40"
                    aria-label="Upstream model"
                    placeholder="gpt-6-astra"
                    value={mapDraft.model}
                    onChange={(event) =>
                      setMapDraft((current) => ({
                        ...current,
                        model: event.target.value,
                      }))
                    }
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      pending !== null ||
                      mapDraft.key === "" ||
                      mapDraft.pattern.trim() === "" ||
                      mapDraft.model.trim() === ""
                    }
                    onClick={() =>
                      void saveConfig("map-add", async () => {
                        const next = await rpc.call("modelMap.set", {
                          key: mapDraft.key,
                          pattern: mapDraft.pattern.trim(),
                          model: mapDraft.model.trim(),
                        });
                        setMapDraft({
                          key: mapDraft.key,
                          pattern: "",
                          model: "",
                        });
                        return next;
                      })
                    }
                  >
                    Add
                  </Button>
                </div>
              </>
            )}
            <SubHeading>Auto (Jev)</SubHeading>
            <p className="pb-1 text-xs leading-snug text-muted-foreground">Configure the key and model here. Enable Auto in a route's editor.</p>
            {config === null ? null : (
              <div className="divide-y divide-border">
                <ConfigFieldRow
                  label="Jev key"
                  description="Responses-compatible key for OpenRouter."
                  error={null}
                >
                  <Select
                    value={config.auto.key ?? ""}
                    disabled={pending !== null || jevKeys.length === 0}
                    onValueChange={(key) => {
                      if (jevKeys.some((account) => account.label === key))
                        void saveConfig("auto-key", () => rpc.call("auto.set", { key }));
                    }}
                  >
                    <SelectTrigger aria-label="Jev key">
                      <SelectValue
                        placeholder={
                          jevKeys.length === 0
                            ? "No Responses keys"
                            : "Choose a key"
                        }
                      />
                    </SelectTrigger>
                    <SelectContent className="z-[70]">
                      {config.auto.key && !jevKeys.some((account) => account.label === config.auto.key) ? (
                        <SelectItem value={config.auto.key} disabled>{keyDisplayName(config.auto.key)} (unavailable)</SelectItem>
                      ) : null}
                      {jevKeys.map((account) => (
                        <SelectItem key={account.id} value={account.label}>
                          {accountDisplayName(account)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </ConfigFieldRow>
                <ConfigFieldRow
                  label="Jev model"
                  description="Model that returns the routing choice."
                  error={null}
                >
                  <Input
                    aria-label="Jev model"
                    disabled={pending !== null}
                    value={jevModel}
                    onChange={(event) => setJevModel(event.target.value)}
                    onBlur={() => {
                      const model = jevModel.trim();
                      if (model === "" || model === config.auto.model)
                        setJevModel(config.auto.model);
                      else
                        void saveConfig("auto-model", () =>
                          rpc.call("auto.set", { model }),
                        );
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.currentTarget.blur();
                    }}
                  />
                </ConfigFieldRow>
              </div>
            )}
            <SubHeading>Upstream base URLs and limits</SubHeading>
            <div className="divide-y divide-border">
              <ConfigFieldRow
                label="Anthropic upstream base URL"
                description="QA override for Anthropic traffic."
                error={configErrors.anthropicUpstreamBaseUrl}
              >
                <Input
                  aria-label="Anthropic upstream base URL"
                  aria-invalid={
                    configErrors.anthropicUpstreamBaseUrl === null
                      ? undefined
                      : true
                  }
                  disabled={config === null || pending !== null}
                  value={drafts.anthropicUpstreamBaseUrl}
                  onChange={(event) =>
                    updateConfigDraft(
                      "anthropicUpstreamBaseUrl",
                      event.target.value,
                    )
                  }
                  onBlur={() =>
                    void saveConfigField("anthropicUpstreamBaseUrl")
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                />
              </ConfigFieldRow>
              <ConfigFieldRow
                label="Codex upstream base URL"
                description="QA override for ChatGPT Codex traffic."
                error={configErrors.codexUpstreamBaseUrl}
              >
                <Input
                  aria-label="Codex upstream base URL"
                  aria-invalid={
                    configErrors.codexUpstreamBaseUrl === null
                      ? undefined
                      : true
                  }
                  disabled={config === null || pending !== null}
                  value={drafts.codexUpstreamBaseUrl}
                  onChange={(event) =>
                    updateConfigDraft(
                      "codexUpstreamBaseUrl",
                      event.target.value,
                    )
                  }
                  onBlur={() => void saveConfigField("codexUpstreamBaseUrl")}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                />
              </ConfigFieldRow>
              <ConfigFieldRow
                label="Quota switch threshold"
                description="Stop selecting an account at this quota fraction."
                error={configErrors.switchThreshold}
              >
                <Input
                  type="number"
                  min="0.01"
                  max="1"
                  step="0.01"
                  aria-label="Quota switch threshold"
                  aria-invalid={
                    configErrors.switchThreshold === null ? undefined : true
                  }
                  disabled={config === null || pending !== null}
                  value={drafts.switchThreshold}
                  onChange={(event) =>
                    updateConfigDraft("switchThreshold", event.target.value)
                  }
                  onBlur={() => void saveConfigField("switchThreshold")}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                />
              </ConfigFieldRow>
              <div className="flex flex-col gap-2">
                <div className="pt-2.5">
                  <div className="text-sm text-foreground">Machine tokens</div>
                  <div className="mt-0.5 text-xs text-muted-foreground">Rotate a machine's gateway credentials.</div>
                </div>
                <div className="flex flex-wrap gap-2 pb-2.5">
                  {status?.hosts.map((host) => (
                    <Button
                      key={host.hostId}
                      size="sm"
                      variant="outline"
                      className="max-w-full"
                      onClick={() =>
                        void run(`rotate-${host.hostId}`, async () => {
                          await rpc.call("token.rotate", {
                            machine: host.hostId,
                          });
                        })
                      }
                    >
                      <span className="truncate">Rotate {host.hostName ?? host.hostId}</span>
                    </Button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
      </section>
      <SettingsSection title="More">
        <div className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="min-w-0">
            <p className="text-sm">Setup guide</p>
            <p className="mt-0.5 text-xs text-muted-foreground">Connect accounts and prepare each harness.</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => setSetupOpen(true)}>Open setup guide</Button>
        </div>
      </SettingsSection>
      {reconnectAccount === null ? null : <ReconnectAccountDialog account={reconnectAccount} close={() => { setReconnectAccount(null); void refresh(); }} />}
      <GatewayDialog open={setupOpen} onOpenChange={setSetupOpen}>
        <DrawerFrame title="Set up Model Gateway" onClose={() => setSetupOpen(false)}>
          <GatewaySetup />
        </DrawerFrame>
      </GatewayDialog>
      <GatewayDialog
        open={drawer !== null}
        onOpenChange={(open) => {
          if (!open) closeDrawer();
        }}
        onAfterCloseAutoFocus={() => {
          const action = afterEditorClose.current;
          afterEditorClose.current = null;
          const trigger = editorTrigger.current;
          editorTrigger.current = null;
          if (action) action();
          else trigger?.focus({ preventScroll: true });
        }}
      >
        {routeHarness === null || config === null
          ? null
          : (() => {
              const title = HARNESS_TITLES[routeHarness];
              const entries = chainEntries(routeHarness);
              const addable = (chainOptions?.[routeHarness] ?? [])
                .filter((candidate) => !entries.includes(candidate.entry))
                .map((candidate) => chainOption(routeHarness, candidate.entry));
              const autoOn = config.auto.harnesses.includes(routeHarness);
              const block = autoOn ? null : autoBlock();
              const ladder = (routing?.ladders[routeHarness] ?? []).map(
                modelName,
              );
              const mappings = mappedModelRows(routeHarness, entries, accounts, (entry) => chainOption(routeHarness, entry).label, config.modelMap);
              return (
                <DrawerFrame title={`${title} route`} onClose={closeDrawer}
                  footer={<><span className="flex-1" /><Button size="sm" onClick={closeDrawer}>Done</Button></>}>
                  <p className="text-xs text-muted-foreground">Upstreams run in order. Drag to reorder.</p>
                  {error === null ? null : (
                    <p className="text-sm text-destructive-text" role="alert">
                      {error}
                    </p>
                  )}
                  <div>
                    <DndContext
                      sensors={sensors}
                      collisionDetection={closestCenter}
                      modifiers={dragModifiers}
                      onDragEnd={(event) =>
                        void reorderChain(routeHarness, entries, event)
                      }
                    >
                      <SortableContext
                        items={entries}
                        strategy={verticalListSortingStrategy}
                      >
                        <div className="divide-y divide-border border-y border-border">
                          {entries.map((entry) => (
                            <ChainRow
                              key={entry}
                              title={title}
                              option={chainOption(routeHarness, entry)}
                              pending={pending !== null}
                              reorderDisabled={entries.length < 2}
                              onRemove={
                                entries.length < 2
                                  ? null
                                  : () =>
                                      void saveChain(
                                        routeHarness,
                                        entries.filter(
                                          (item) => item !== entry,
                                        ),
                                      )
                              }
                            />
                          ))}
                        </div>
                      </SortableContext>
                    </DndContext>
                    <Select
                      value=""
                      disabled={pending !== null || addable.length === 0}
                      onValueChange={(entry) => {
                        if (addable.some((option) => option.entry === entry && option.blocked === null))
                          void saveChain(routeHarness, [...entries, entry]);
                      }}
                    >
                      <SelectTrigger
                        className="mt-3 h-8 w-64 max-w-full"
                        aria-label={`Add to the ${title} route`}
                      >
                        <SelectValue placeholder="Add upstream…" />
                      </SelectTrigger>
                      <SelectContent className="z-[70]">
                        {addable.map((candidate) => (
                          <SelectItem
                            key={candidate.entry}
                            value={candidate.entry}
                            disabled={candidate.blocked !== null}
                          >
                            <span className="flex flex-col gap-0.5">
                              <span>{candidate.label}</span>
                              <span className="text-xs text-muted-foreground">{candidate.blocked ?? candidate.description}</span>
                            </span>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {mappings.length === 0 ? null : <Collapsible className="border-t border-border pt-3">
                    <CollapsibleTrigger className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
                      <Icon name="ChevronRight" className="size-3.5 transition-transform motion-reduce:transition-none [[data-state=open]>&]:rotate-90" />Model mapping
                    </CollapsibleTrigger>
                    <CollapsibleContent className="space-y-3 pt-3">
                      {mappings.map((mapping) => <div key={mapping.entry} className="space-y-2">
                        <h3 className="text-xs font-medium">{mapping.upstream}</h3>
                        {mapping.rows.map((row) => <div key={row.target} className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-2 text-xs">
                          <span className="break-words text-muted-foreground">{row.source}</span><span aria-hidden>→</span><span className="break-words">{row.target}</span>
                        </div>)}
                      </div>)}
                      <Button size="sm" variant="link" className="h-auto p-0 text-xs" onClick={openAdvanced}>Manage model mapping</Button>
                    </CollapsibleContent>
                  </Collapsible>}
                  <div className="space-y-2 border-t border-border pt-4">
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <div className="text-sm text-foreground">
                          Auto (Jev)
                        </div>
                        <p className="mt-0.5 text-xs leading-snug text-muted-foreground">Chooses a model at each new user turn.</p>
                      </div>
                      <Switch
                        checked={autoOn}
                        disabled={pending !== null || block !== null}
                        aria-label={`Auto (Jev) for ${title}`}
                        onCheckedChange={(on) =>
                          void saveConfig(`auto-${routeHarness}`, () =>
                            rpc.call("auto.set", {
                              harness: routeHarness,
                              off: !on,
                              ...(on && config.auto.key === null
                                ? { key: jevKeys[0]?.label }
                                : {}),
                            }),
                          )
                        }
                      />
                    </div>
                    {block === null ? null : (
                      <Button variant="link" size="sm" className="h-auto justify-start whitespace-normal p-0 text-left text-xs text-muted-foreground" onClick={jevKeys.length === 0 ? openCredentials : openAdvanced}>{block}</Button>
                    )}
                    <Collapsible>
                      <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground"><Icon name="ChevronRight" className="size-3.5 transition-transform motion-reduce:transition-none [[data-state=open]>&]:rotate-90" />About Auto</CollapsibleTrigger>
                      <CollapsibleContent className="space-y-2 pt-2 text-xs text-muted-foreground">
                        <p>{ladder.length === 0 ? "Uses the route's model choices." : `Model choices: ${orList(ladder)}.`} Tool calls keep the selected model.</p>
                        <p>OpenRouter receives the last user message and model choices. API usage is billed by the provider.</p>
                        <Button size="sm" variant="link" className="h-auto p-0 text-xs" onClick={openAdvanced}>Configure Jev in Advanced</Button>
                      </CollapsibleContent>
                    </Collapsible>
                  </div>
                </DrawerFrame>
              );
            })()}
        {drawer?.kind === "live" ? (
          <DrawerFrame title="Live state" onClose={closeDrawer}>
            <div>
              <SubHeading>Threads on a fallback or a Jev pick</SubHeading>
              {live === null || live.threads.length === 0 ? (
                <EmptyRow>None.</EmptyRow>
              ) : (
                <div className="divide-y divide-border">
                  {live.threads.map((route) => (
                    <div
                      key={route.threadId}
                      className="flex min-w-0 items-center gap-2 py-2 text-sm"
                      title={
                        route.fallbackCause === null
                          ? undefined
                          : `${route.fallbackCause.upstreamLabel}: ${route.fallbackCause.category} (HTTP ${route.fallbackCause.status}) — ${route.fallbackCause.message}`
                      }
                    >
                      <span className="truncate font-mono text-xs text-foreground">
                        {route.threadId}
                      </span>
                      <SettingsBadge>
                        {HARNESS_TITLES[route.harness]}
                      </SettingsBadge>
                      <span className="min-w-0 flex-1 truncate text-xs text-subtle-foreground/75">
                        {route.entryIndex > 0
                          ? `step ${route.entryIndex + 1} · `
                          : ""}
                        {upstreamName(route.upstreamKind, route.upstreamLabel)}
                        {route.autoModel === null
                          ? route.model === null
                            ? ""
                            : ` · ${modelDisplayName(route.model)}`
                          : ` · ${autoPick(route.autoModel, route.autoReason)}`}
                      </span>
                      <span className="shrink-0 text-xs text-subtle-foreground/75">
                        {route.stickyUntil === null
                          ? `used ${relative(route.usedAt)}`
                          : `sticky until ${clock(route.stickyUntil)}`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div>
              <SubHeading>Held accounts</SubHeading>
              {live === null || live.holds.length === 0 ? (
                <EmptyRow>None.</EmptyRow>
              ) : (
                <div className="divide-y divide-border">
                  {live.holds.map((hold) => (
                    <div
                      key={hold.accountId}
                      className="flex min-w-0 items-center gap-2 py-2 text-sm"
                    >
                      <span className="truncate font-medium text-foreground">
                        {hold.upstreamKind?.endsWith("-key") ? keyDisplayName(hold.label) : hold.label}
                      </span>
                      <SettingsBadge>
                        {upstreamName(hold.upstreamKind, hold.label)}
                      </SettingsBadge>
                      <span className="min-w-0 flex-1 truncate text-xs text-subtle-foreground/75">
                        held until {clock(hold.until)}
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={pending !== null}
                        aria-label={`Clear the hold on ${hold.label}`}
                        onClick={() =>
                          void run(`hold-${hold.accountId}`, async () => {
                            await rpc.call("hold.clear", {
                              accountId: hold.accountId,
                            });
                          })
                        }
                      >
                        Clear
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </DrawerFrame>
        ) : null}
        {drawer?.kind === "account" && selectedAccount !== null ? (
          <AccountDrawer
            account={selectedAccount}
            threshold={threshold}
            close={closeDrawer}
            act={(action) => void accountAction(selectedAccount, action)}
          />
        ) : null}
        {drawer?.kind === "priority" && selectedAccount !== null ? (
          <DrawerFrame
            title="Set priority"
            onClose={closeDrawer}
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDrawer}>
                  Cancel
                </Button>
                <Button
                  disabled={
                    !Number.isInteger(Number(priority)) || pending !== null
                  }
                  onClick={() =>
                    void run(`priority-${selectedAccount.id}`, async () => {
                      await rpc.call("account.setPriority", {
                        accountId: selectedAccount.id,
                        priority: Number(priority),
                      });
                      setDrawer(null);
                    })
                  }
                >
                  Save
                </Button>
              </>
            }
          >
            <p className="text-sm text-muted-foreground">
              Lower numbers come first within a route step. Ties follow the
              order accounts were added. Existing conversations stay pinned.
            </p>
            <Input
              type="number"
              aria-label="Account priority"
              value={priority}
              onChange={(event) => setPriority(event.target.value)}
            />
          </DrawerFrame>
        ) : null}
        {drawer?.kind === "api-key" ? (
          <DrawerFrame
            title="Add an API key"
            onClose={closeDrawer}
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDrawer}>
                  Cancel
                </Button>
                <Button
                  disabled={
                    pending !== null ||
                    keyDraftError !== null ||
                    keyDraft.label.length === 0 ||
                    keyDraft.apiKey.trim().length === 0 ||
                    (keyKind.needsBaseUrl && keyDraft.baseUrl.trim() === "")
                  }
                  onClick={() =>
                    void run("api-key", async () => {
                      await rpc.call("key.add", {
                        kind: keyDraft.kind,
                        label: keyDraft.label,
                        ...(keyKind.needsBaseUrl
                          ? { baseUrl: keyDraft.baseUrl.trim() }
                          : {}),
                        apiKey: keyDraft.apiKey.trim(),
                        priority: 100,
                      });
                      setKeyDraft(EMPTY_KEY_DRAFT);
                      setDrawer(null);
                    })
                  }
                >
                  Add API key
                </Button>
              </>
            }
          >
            <p className="text-sm text-muted-foreground">
              Stored in the gateway&apos;s protected secret directory. The
              gateway never shows the key again. Add it to a route to use it.
            </p>
            {error === null ? null : (
              <p className="text-sm text-destructive-text" role="alert">
                {error}
              </p>
            )}
            <div className="space-y-3">
              <Select
                value={keyDraft.kind}
                onValueChange={(kind) => {
                  if (KEY_KINDS.some((option) => option.kind === kind))
                    setKeyDraft((current) => ({ ...current, kind: kind as KeyKind }));
                }}
              >
                <SelectTrigger aria-label="Key kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="z-[70]">
                  {KEY_KINDS.map((option) => (
                    <SelectItem key={option.kind} value={option.kind}>
                      {option.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {keyKind.description}
              </p>
              <Input
                aria-label="Key label"
                placeholder="openrouter"
                value={keyDraft.label}
                onChange={(event) =>
                  setKeyDraft((current) => ({
                    ...current,
                    label: event.target.value.trim(),
                  }))
                }
              />
              {keyKind.needsBaseUrl ? (
                <Input
                  aria-label="Key base URL"
                  placeholder="https://openrouter.ai/api/v1"
                  value={keyDraft.baseUrl}
                  onChange={(event) =>
                    setKeyDraft((current) => ({
                      ...current,
                      baseUrl: event.target.value,
                    }))
                  }
                />
              ) : null}
              <Input
                type="password"
                autoComplete="off"
                aria-label="API key"
                placeholder="Paste the key"
                value={keyDraft.apiKey}
                onChange={(event) =>
                  setKeyDraft((current) => ({
                    ...current,
                    apiKey: event.target.value,
                  }))
                }
              />
              {keyDraftError === null ? null : (
                <p className="text-xs text-destructive-text" role="alert">
                  {keyDraftError}
                </p>
              )}
            </div>
          </DrawerFrame>
        ) : null}
        {drawer?.kind === "remove" && selectedAccount !== null ? (
          <DrawerFrame
            title={`Remove ${accountDisplayName(selectedAccount)}?`}
            onClose={closeDrawer}
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDrawer}>
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  disabled={pending !== null}
                  onClick={() =>
                    void run(`remove-${selectedAccount.id}`, async () => {
                      await rpc.call("account.remove", {
                        id: selectedAccount.id,
                      });
                      setDrawer(null);
                    })
                  }
                >
                  Remove
                </Button>
              </>
            }
          >
            <p className="text-sm text-muted-foreground">
              This deletes the account&apos;s secret file. Threads move to the
              next chain entry, or to their machine login when the chain has
              nothing left.
            </p>
          </DrawerFrame>
        ) : null}
        {drawer?.kind === "claude-login" ? (
          <LoginDrawer
            provider="claude"
            loginStep={loginStep}
            codexStep={null}
            loginDone={loginDone}
            pending={pending !== null}
            pastedCode={pastedCode}
            countdown={0}
            error={error}
            close={closeDrawer}
            openUrl={navigate.openUrl}
            setPastedCode={setPastedCode}
            complete={() =>
              void run("complete-claude", async () => {
                if (loginStep === null) return;
                const added = await rpc.call("login.complete", {
                  sessionId: loginStep.sessionId,
                  pasted: pastedCode,
                });
                setLoginDone(added.label);
                setLoginStep(null);
              })
            }
            addAnother={() => void startClaude()}
            retry={() => void startClaude()}
          />
        ) : null}
        {drawer?.kind === "codex-login" ? (
          <LoginDrawer
            provider="codex"
            loginStep={null}
            codexStep={codexStep}
            loginDone={loginDone}
            pending={pending !== null}
            pastedCode=""
            countdown={countdown}
            error={error}
            close={closeDrawer}
            openUrl={navigate.openUrl}
            setPastedCode={() => {}}
            complete={() => {}}
            addAnother={() => void startCodex()}
            retry={() => void startCodex()}
          />
        ) : null}
      </GatewayDialog>
    </div>
  );
}

function AccountDrawer({
  account,
  threshold,
  close,
  act,
}: {
  account: AccountSummary;
  threshold: number;
  close: () => void;
  act: (action: "toggle" | "refresh" | "remove" | "reconnect") => void;
}) {
  const shared = (
    utilization: number | null,
    resetAt: number | null,
    status: string | null,
  ): FamilyQuota => ({
    utilization,
    resetAt,
    status,
    observedAt: account.observedAt ?? 0,
    source: "header",
  });
  const providerId =
    account.provider === "claude"
      ? account.accountUuid
      : account.codexAccountId;
  return (
    <DrawerFrame
      title={accountDisplayName(account)}
      onClose={close}
      footer={
        <>
          <Button size="sm" variant="outline" onClick={() => act("toggle")}>
            {account.enabled ? "Disable" : "Enable"}
          </Button>
          {account.kind === "oauth" ? <Button size="sm" variant="outline" onClick={() => act("refresh")}>Refresh usage</Button> : null}
          {account.kind === "oauth" ? <Button size="sm" variant="outline" onClick={() => act("reconnect")}>Reconnect</Button> : null}
          <span className="flex-1" />
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive-text"
            onClick={() => act("remove")}
          >
            Remove
          </Button>
        </>
      }
    >
      <div className="flex items-center gap-2">
        <SettingsBadge
          title={
            upstreamKind(account) === "claude-oauth" ? CLAUDE_ONLY : undefined
          }
        >
          {kindLabel(account)}
        </SettingsBadge>
        <SettingsBadge>{statusPresentation(account).label}</SettingsBadge>
      </div>
      {account.kind === "oauth" ? <div className="space-y-4">
        {account.provider === "codex" ? (
          account.limitWindows.length === 0 ? (
            <div className="text-sm text-muted-foreground">
              No usage limits observed yet.
            </div>
          ) : (
            account.limitWindows.map((window) => (
              <QuotaDetail
                key={window.slot}
                label={windowLongLabel(window)}
                quota={window}
                threshold={threshold}
              />
            ))
          )
        ) : (
          <>
            <QuotaDetail
              label="5 hour"
              quota={shared(
                account.fiveHourUtilization,
                account.fiveHourResetAt,
                account.fiveHourStatus,
              )}
              threshold={threshold}
            />
            <QuotaDetail
              label="7 day"
              quota={shared(
                account.sevenDayUtilization,
                account.sevenDayResetAt,
                account.sevenDayStatus,
              )}
              threshold={threshold}
            />
            {MODEL_FAMILIES.flatMap((family) =>
              account.familyWeekly[family] === null
                ? []
                : [
                    <QuotaDetail
                      key={family}
                      label={FAMILY_LABELS[family]}
                      quota={account.familyWeekly[family]}
                      threshold={threshold}
                    />,
                  ],
            )}
          </>
        )}
      </div> : null}
      <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-2 border-t border-border pt-4 text-sm">
        <dt className="text-muted-foreground">Kind</dt>
        <dd>
          {account.kind === "oauth"
            ? `OAuth · ${account.provider === "claude" ? "claude.ai" : "ChatGPT"}`
            : "API key"}
        </dd>
        {account.kind === "oauth" ? <>
          <dt className="text-muted-foreground">Upstream</dt>
          <dd className="font-mono text-xs">{upstreamKind(account)}</dd>
        </> : null}
        {account.baseUrl === undefined ? null : (
          <>
            <dt className="text-muted-foreground">Base URL</dt>
            <dd className="truncate">{account.baseUrl}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Priority</dt>
        <dd>{account.priority}</dd>
        <dt className="text-muted-foreground">Last used</dt>
        <dd>
          {account.lastUsedAt === null
            ? "Never"
            : `${relative(account.lastUsedAt)}${account.lastUsedHostName === null ? "" : ` · ${account.lastUsedHostName}`}`}
        </dd>
        {account.kind === "oauth" ? <>
          <dt className="text-muted-foreground">Usage refreshed</dt>
          <dd>{account.observedAt === null ? "Never" : relative(account.observedAt)}</dd>
        </> : null}
        {providerId === null || providerId === undefined ? null : (
          <>
            <dt className="text-muted-foreground">Account id</dt>
            <dd className="font-mono text-xs">{`${providerId.slice(0, 4)}…${providerId.slice(-4)}`}</dd>
          </>
        )}
      </dl>
      {account.kind === "api-key" ? <Collapsible className="border-t border-border pt-3">
        <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground"><Icon name="ChevronRight" className="size-3.5 transition-transform motion-reduce:transition-none [[data-state=open]>&]:rotate-90" />Technical details</CollapsibleTrigger>
        <CollapsibleContent>
          <dl className="mt-3 grid grid-cols-[5rem_minmax(0,1fr)] gap-2 text-xs">
            <dt className="text-muted-foreground">Key label</dt><dd className="break-all font-mono">{account.label}</dd>
            <dt className="text-muted-foreground">Account ID</dt><dd className="break-all font-mono">{account.id}</dd>
            <dt className="text-muted-foreground">Upstream</dt><dd className="break-all font-mono">{upstreamKind(account)}</dd>
          </dl>
        </CollapsibleContent>
      </Collapsible> : null}
    </DrawerFrame>
  );
}

function ReconnectAccountDialog({ account, close }: { account: AccountSummary; close: () => void }) {
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const navigate = useBbNavigate();
  const [attempt, setAttempt] = useState(0);
  const [loginStep, setLoginStep] = useState<LoginStep | null>(null);
  const [codexStep, setCodexStep] = useState<CodexLoginStep | null>(null);
  const [pastedCode, setPastedCode] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const trigger = useRef(document.activeElement as HTMLElement | null);
  useEffect(() => {
    let cancelled = false;
    let deviceSessionId: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setLoginStep(null); setCodexStep(null); setError(null); setPastedCode("");
    async function start() {
      try {
        const session = await rpc.call("account.reconnect", { accountId: account.id });
        if (session.provider === "codex") deviceSessionId = session.sessionId;
        if (cancelled) {
          if (deviceSessionId !== null) void rpc.call("codexLogin.cancel", { sessionId: deviceSessionId }).catch(() => {});
          return;
        }
        if (session.provider === "claude") { setLoginStep(session); return; }
        setCodexStep(session);
        const intervalMs = session.intervalMs;
        async function poll() {
          try {
            const result = await rpc.call("codexLogin.poll", { sessionId: session.sessionId });
            if (cancelled) return;
            if (result.status === "complete") { setDone(result.account.label); setCodexStep(null); }
            else if (result.status === "error") { setError(result.message); setCodexStep(null); }
            else timer = setTimeout(poll, intervalMs);
          } catch (cause) { if (!cancelled) { setError(errorText(cause)); setCodexStep(null); } }
        }
        timer = setTimeout(poll, intervalMs);
      } catch (cause) { if (!cancelled) setError(errorText(cause)); }
    }
    void start();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      if (deviceSessionId !== null) void rpc.call("codexLogin.cancel", { sessionId: deviceSessionId }).catch(() => {});
    };
  }, [rpc, account.id, attempt]);
  useEffect(() => {
    if (codexStep === null) return;
    const update = () => setCountdown(Math.max(0, Math.ceil((codexStep.expiresAt - Date.now()) / 1000)));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [codexStep]);
  async function complete() {
    if (loginStep === null || pending) return;
    setPending(true); setError(null);
    try {
      const result = await rpc.call("login.complete", { sessionId: loginStep.sessionId, pasted: pastedCode });
      setDone(result.label); setLoginStep(null);
    } catch (cause) { setError(errorText(cause)); setLoginStep(null); }
    finally { setPending(false); }
  }
  return <GatewayDialog open onOpenChange={(open) => { if (!open) close(); }} onAfterCloseAutoFocus={() => trigger.current?.focus()}>
    <LoginDrawer provider={account.provider} reconnectEmail={account.email ?? account.label}
      loginStep={loginStep} codexStep={codexStep} loginDone={done} pending={pending}
      pastedCode={pastedCode} countdown={countdown} error={error} close={close}
      openUrl={navigate.openUrl} setPastedCode={setPastedCode} complete={() => void complete()}
      addAnother={() => {}} retry={() => setAttempt((value) => value + 1)} />
  </GatewayDialog>;
}

function LoginDrawer({
  reconnectEmail,
  provider,
  loginStep,
  codexStep,
  loginDone,
  pending,
  pastedCode,
  countdown,
  error,
  close,
  openUrl,
  setPastedCode,
  complete,
  addAnother,
  retry,
}: {
  reconnectEmail?: string;
  provider: PoolProvider;
  loginStep: LoginStep | null;
  codexStep: CodexLoginStep | null;
  loginDone: string | null;
  pending: boolean;
  pastedCode: string;
  countdown: number;
  error: string | null;
  close: () => void;
  openUrl: (url: string) => boolean;
  setPastedCode: (value: string) => void;
  complete: () => void;
  addAnother: () => void;
  retry: () => void;
}) {
  const name = provider === "claude" ? "Claude" : "ChatGPT";
  const url =
    provider === "claude"
      ? loginStep?.authorizeUrl
      : codexStep?.verificationUri;
  return (
    <DrawerFrame
      title={reconnectEmail === undefined ? `Sign in to ${name}` : `Reconnect ${name}`}
      onClose={close}
      footer={
        <>
          <span className="flex-1" />
          {loginDone === null ? (
            <>
              <Button variant="ghost" onClick={close}>
                Cancel
              </Button>
              {provider === "claude" ? (
                <Button
                  disabled={
                    loginStep === null ||
                    pastedCode.trim().length === 0 ||
                    pending
                  }
                  onClick={complete}
                >
                  Complete
                </Button>
              ) : null}
            </>
          ) : (
            <>
              {reconnectEmail === undefined ? <Button variant="outline" onClick={addAnother}>Add another</Button> : null}
              <Button onClick={close}>Done</Button>
            </>
          )}
        </>
      }
    >
      {error === null ? null : <div><p role="alert" className="text-sm text-destructive-text">{error}</p>{url === undefined ? null : <Button variant="outline" onClick={retry}>Try again</Button>}</div>}
      {reconnectEmail === undefined || loginDone !== null ? null : <p className="text-sm text-muted-foreground">Sign in as {reconnectEmail}. Your account settings and routes will be kept.</p>}
      <StepIndicator step={loginDone === null ? 2 : 3} />
      {loginDone !== null ? (
        <div>
          <h3 className="text-base font-semibold">Connected {loginDone}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Routes that use {provider === "claude" ? "Claude Max" : "ChatGPT"}{" "}
            now go through this account. Usage refreshes in the background.
          </p>
        </div>
      ) : url === undefined ? (
        error !== null ? (
          <div className="space-y-3">
            <Button variant="outline" onClick={retry}>
              Try again
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Starting sign-in…</p>
        )
      ) : (
        <>
          <div>
            <h3 className="text-base font-semibold">Sign in to {name}</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {provider === "claude"
                ? "Sign in at claude.ai, then paste the code from the final page."
                : "Open the verification page, sign in to ChatGPT, and enter this code."}
            </p>
          </div>
          {codexStep === null ? null : (
            <div
              className="rounded-lg border border-border bg-surface-recessed px-5 py-5 text-center font-mono text-2xl font-semibold tracking-widest"
              aria-label="Codex user code"
            >
              {codexStep.userCode}
            </div>
          )}
          <div className="flex gap-2">
            <Input
              readOnly
              value={url}
              aria-label={`${name} authorization URL`}
            />
            <Button
              variant="outline"
              onClick={() => void experimental_copyToClipboard({ text: url })}
            >
              Copy
            </Button>
            <Button onClick={() => openUrl(url)}>Open</Button>
          </div>
          {provider === "claude" ? (
            <Input
              aria-label="Claude authorization code"
              placeholder="Paste code#state here"
              value={pastedCode}
              onChange={(event) => setPastedCode(event.target.value)}
            />
          ) : (
            <p className="text-center text-sm text-muted-foreground">
              Waiting for you to authorize… expires in{" "}
              {Math.floor(countdown / 60)}:
              {String(countdown % 60).padStart(2, "0")}
            </p>
          )}
        </>
      )}
    </DrawerFrame>
  );
}


type ThreadChainAccountInfo = {
  id: string;
  label: string;
  provider: "claude" | "codex";
  status: "disabled" | "ready" | "held" | "exhausted" | "error";
  utilization: number | null;
  utilizationLabel: string | null;
};

type ThreadChainOptionInfo = {
  entry: string;
  label: string;
  kind: UpstreamKind | null;
  billing: "subscription" | "api";
  creditRemainingUsd: number | null;
  mappedModel: string | null;
  blocked: string | null;
  accounts: ThreadChainAccountInfo[];
};

type ThreadChainData = {
  harness: Harness;
  entries: string[];
  defaultEntries: string[];
  custom: boolean;
  requestedModel: string | null;
  options: ThreadChainOptionInfo[];
  route: {
    upstreamKind: string | null;
    accountLabel: string | null;
    model: string | null;
    chainIndex: number;
  } | null;
};


const FRIENDLY_ENTRY_LABELS: Record<string, string> = {
  "openai-api": "OpenAI API",
  "grok-build-subscription": "Grok Build",
  "cursor-subscription": "Cursor",
  "monthly-api-credits": "Claude API credits",
};

function friendlyEntryName(option: Pick<ThreadChainOptionInfo, "entry" | "label" | "kind" | "accounts">): string {
  const direct = FRIENDLY_ENTRY_LABELS[option.label];
  if (direct !== undefined) return direct;
  // Individual OAuth account entry (UUID): prefer email when available.
  if ((option.kind === "claude-oauth" || option.kind === "chatgpt-oauth") && !option.entry.endsWith(":*") && option.accounts.length === 1) {
    return option.accounts[0]!.label;
  }
  if (/^[a-z0-9-]+$/u.test(option.label) && !option.label.includes("@")) {
    return option.label
      .split("-")
      .filter(Boolean)
      .map((part) => part[0]!.toUpperCase() + part.slice(1))
      .join(" ");
  }
  return option.label;
}

function ChainEntryIcon({ option, className = "size-3.5 shrink-0" }: {
  option: Pick<ThreadChainOptionInfo, "entry" | "label" | "kind">;
  className?: string;
}) {
  const label = option.label.toLowerCase();
  if (label.includes("grok")) return <GatewayGrokIcon className={className} />;
  if (option.kind === "claude-oauth" || option.kind === "claude-key" || label === "monthly-api-credits") {
    return <GatewayClaudeIcon className={className} />;
  }
  if (option.kind === "chatgpt-oauth" || label === "openai-api") {
    return <GatewayChatGPTIcon className={className} />;
  }
  return <Icon name="model-gateway/gateway" className={cn(className, "text-muted-foreground")} />;
}

function compactMetric(option: ThreadChainOptionInfo): {
  utilization: number | null;
  text: string | null;
  tone: "normal" | "paid" | "danger";
} {
  if (option.billing === "api") {
    const single = option.accounts.length === 1 ? option.accounts[0]! : null;
    if (single && single.utilization !== null) {
      const bad = single.status === "exhausted" || single.status === "held" || single.status === "error";
      return {
        utilization: single.utilization,
        text: single.utilizationLabel,
        tone: bad ? "danger" : "paid",
      };
    }
    return {
      utilization: null,
      text: option.creditRemainingUsd !== null ? usd(option.creditRemainingUsd) : "Paid",
      tone: "paid",
    };
  }
  if (option.accounts.length === 1) {
    const account = option.accounts[0]!;
    const bad = account.status === "exhausted" || account.status === "held" || account.status === "error";
    return {
      utilization: account.utilization,
      text: account.status === "held" ? "429" : account.status === "error" ? "err" : account.utilizationLabel,
      tone: bad ? "danger" : "normal",
    };
  }
  return { utilization: null, text: null, tone: "normal" };
}

function SortableThreadChainRow({
  option,
  requestedModel,
  active,
  canRemove,
  saving,
  onSplit,
  onRemove,
}: {
  option: ThreadChainOptionInfo;
  requestedModel: string | null;
  active: boolean;
  canRemove: boolean;
  saving: boolean;
  onSplit?: () => void;
  onRemove: () => void;
}) {
  const sortable = useSortable({ id: option.entry });
  const style = { transform: CSS.Translate.toString(sortable.transform), transition: sortable.transition };
  const metric = compactMetric(option);
  const displayName = friendlyEntryName(option);
  const mappedDiff = option.mappedModel !== null && option.mappedModel !== requestedModel
    ? modelDisplayName(option.mappedModel)
    : null;
  const multiAccount = option.accounts.length > 1;
  const grantHint = option.billing === "api" && option.accounts.length === 1 && option.accounts[0]!.utilization !== null
    ? option.accounts[0]!.label
    : option.billing === "subscription" && option.accounts.length === 1 && option.accounts[0]!.label.includes(" · ")
      ? option.accounts[0]!.label.slice(option.accounts[0]!.label.indexOf(" · ") + 3)
      : null;
  const allDead = option.accounts.length > 0 && option.accounts.every((a) =>
    a.status === "exhausted" || a.status === "held" || a.status === "error" || a.status === "disabled");

  return (
    <li
      ref={sortable.setNodeRef}
      style={style}
      className={cn(
        "group px-2 py-1.5 transition-colors",
        active && "bg-success/10",
        !active && allDead && "opacity-55",
        sortable.isDragging && "z-10 rounded-md bg-popover opacity-100 shadow-md ring-1 ring-border",
      )}
    >
      <div className="flex items-center gap-1.5">
        <button
          ref={sortable.setActivatorNodeRef}
          type="button"
          aria-label={`Drag to reorder ${option.label}`}
          disabled={saving}
          className="cursor-grab touch-none rounded p-0.5 text-muted-foreground/70 hover:text-foreground active:cursor-grabbing"
          {...sortable.attributes}
          {...sortable.listeners}
        >
          <Icon name="DragDropVertical" className="size-3" />
        </button>
        <ChainEntryIcon option={option} className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {displayName}
          {mappedDiff !== null ? (
            <span className="ml-1 font-normal text-muted-foreground">· {mappedDiff}</span>
          ) : grantHint !== null ? (
            <span className="ml-1 font-normal text-muted-foreground">· {grantHint}</span>
          ) : null}
        </span>
        {active ? <span className="size-1.5 shrink-0 rounded-full bg-success" title="Active" /> : null}
        {onSplit === undefined ? null : (
          <button
            type="button"
            disabled={saving}
            onClick={onSplit}
            title="Split into individual accounts so you can reorder them separately"
            className="shrink-0 rounded px-1 py-0.5 text-2xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            Split
          </button>
        )}
        {metric.utilization !== null ? (
          <span aria-hidden="true" className="h-1 w-9 shrink-0 overflow-hidden rounded-full bg-muted">
            <UsageFill used={usagePercent(metric.utilization)} />
          </span>
        ) : null}
        {metric.text === null ? null : (
          <span
            className={cn(
              "shrink-0 text-2xs tabular-nums",
              metric.tone === "paid"
                ? "font-medium text-warning-text"
                : metric.tone === "danger"
                  ? "text-destructive-text"
                  : "text-muted-foreground",
            )}
          >
            {metric.text}
          </span>
        )}
        <button
          type="button"
          disabled={!canRemove || saving}
          aria-label={`Remove ${option.label}`}
          onClick={onRemove}
          className="rounded p-0.5 text-muted-foreground/60 transition-colors hover:text-foreground disabled:opacity-30"
        >
          <Icon name="X" className="size-3" />
        </button>
      </div>
      {!multiAccount ? null : (
        <div className="mt-1 space-y-0.5 pl-6 pr-4">
          {option.accounts.map((account) => {
            const bad = account.status === "exhausted" || account.status === "held" || account.status === "error";
            return (
              <div key={account.id} className="flex items-center gap-1.5 text-2xs tabular-nums">
                <span className={cn("min-w-0 flex-1 truncate", bad ? "text-muted-foreground/60 line-through" : "text-muted-foreground")}>
                  {account.label}
                </span>
                {account.utilization !== null ? (
                  <span aria-hidden="true" className="h-1 w-9 shrink-0 overflow-hidden rounded-full bg-muted">
                    <UsageFill used={usagePercent(account.utilization)} />
                  </span>
                ) : null}
                <span className={cn("w-7 shrink-0 text-right", bad ? "text-destructive-text" : "text-muted-foreground")}>
                  {account.status === "held" ? "429" : account.utilizationLabel ?? "—"}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </li>
  );
}

export function ThreadChainHeaderAction() {
  const composer = useComposer();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const portalScope = usePortalScopeProps();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ThreadChainData | null>(null);
  const [entries, setEntries] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [anchor, setAnchor] = useState<{ bottom: number; right: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  useRealtime(MODEL_GATEWAY_ROUTE_CHANGED, (payload) => {
    if (threadId !== null && typeof payload === "object" && payload !== null && "threadId" in payload && payload.threadId === threadId) {
      setRevision((value) => value + 1);
    }
  });
  useRealtime(MODEL_GATEWAY_ACCOUNTS_CHANGED, () => {
    setRevision((value) => value + 1);
  });

  useEffect(() => {
    if (threadId === null) {
      setData(null);
      return;
    }
    let active = true;
    void rpc.call("thread.chain.get", { threadId }).then(
      (result) => {
        if (!active) return;
        setData(result);
        if (result !== null) setEntries(result.entries);
      },
      () => {
        if (active) setData(null);
      },
    );
    return () => { active = false; };
  }, [rpc, threadId, revision, open]);

  useEffect(() => {
    if (!open) {
      setAnchor(null);
      return;
    }
    const updateAnchor = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const bottom = Math.max(12, window.innerHeight - rect.top + 8);
      const right = Math.max(12, window.innerWidth - rect.right);
      setAnchor({ bottom, right });
    };
    updateAnchor();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      if (target.closest("[data-radix-popper-content-wrapper], [role='listbox']")) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("resize", updateAnchor);
    window.addEventListener("scroll", updateAnchor, true);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", updateAnchor);
      window.removeEventListener("scroll", updateAnchor, true);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (threadId === null || data === null) return null;

  const optionFor = (entry: string): ThreadChainOptionInfo =>
    data.options.find((item) => item.entry === entry) ?? {
      entry,
      label: entry,
      kind: null,
      billing: "api",
      creditRemainingUsd: null,
      mappedModel: null,
      blocked: null,
      accounts: [],
    };

  const persist = async (nextEntries: string[] | null) => {
    if (saving) return;
    const previous = entries;
    if (nextEntries !== null) setEntries(nextEntries);
    setSaving(true);
    setError(null);
    try {
      await rpc.call("thread.chain.set", {
        threadId,
        harness: data.harness,
        entries: nextEntries,
      });
      setRevision((value) => value + 1);
    } catch (cause) {
      setEntries(previous);
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  };

  const onDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (over === null || active.id === over.id) return;
    const oldIndex = entries.indexOf(String(active.id));
    const newIndex = entries.indexOf(String(over.id));
    if (oldIndex < 0 || newIndex < 0) return;
    void persist(arrayMove(entries, oldIndex, newIndex));
  };

  const fallbackActive = data.route !== null && data.route.chainIndex > 0;
  const activeEntry = data.route !== null ? entries[data.route.chainIndex] : entries[0];
  const activeOption = activeEntry ? optionFor(activeEntry) : null;
  const activeModel = data.route?.model ? modelDisplayName(data.route.model) : null;
  const available = data.options.filter(
    (option) => !entries.includes(option.entry) && option.blocked === null && option.accounts.length > 0,
  );

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={fallbackActive && activeModel ? `Fallback: ${activeModel}` : "Model fallback order"}
        title={
          fallbackActive && activeModel
            ? `Fallback active: ${activeModel}${data.route?.accountLabel ? ` via ${data.route.accountLabel}` : ""}. Click to edit thread fallback order.`
            : data.custom
              ? "Custom thread fallback order. Click to edit."
              : "Model fallback order. Click to customize for this thread."
        }
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors",
          fallbackActive
            ? "border-warning/35 bg-warning/10 text-foreground hover:bg-warning/15"
            : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
        )}
      >
        {fallbackActive && activeOption !== null ? (
          <>
            <ChainEntryIcon option={activeOption} className="size-3.5 shrink-0" />
            <span className="max-w-28 truncate font-medium">{activeModel ?? activeOption.label}</span>
            {activeOption.billing === "api" ? (
              <span className="rounded bg-warning/20 px-1 py-0.5 text-2xs font-medium text-warning-text">
                API
              </span>
            ) : null}
          </>
        ) : (
          <>
            <Icon name="model-gateway/gateway" className="size-3.5 shrink-0" />
            {data.custom ? <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" /> : null}
          </>
        )}
      </button>

      {!open ? null : createPortal(
        <div
          {...portalScope}
          ref={popoverRef}
          role="dialog"
          aria-label="Thread fallback order"
          style={anchor === null ? undefined : { position: "fixed", bottom: anchor.bottom, right: anchor.right, zIndex: 40 }}
          className="w-[290px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg"
        >
          <div className="flex items-center justify-between border-b border-border/70 px-2.5 py-1.5">
            <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
              Fallback order
            </span>
            {data.custom ? (
              <button
                type="button"
                disabled={saving}
                onClick={() => void persist(null)}
                className="text-2xs text-muted-foreground hover:text-foreground"
              >
                Reset
              </button>
            ) : null}
          </div>

          {error === null ? null : (
            <p role="alert" className="border-b border-border/70 px-2.5 py-1.5 text-2xs text-destructive-text">
              {error}
            </p>
          )}

          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[({ transform }) => ({ ...transform, x: 0 })]}
            onDragEnd={onDragEnd}
          >
            <SortableContext items={entries} strategy={verticalListSortingStrategy}>
              <ul className="divide-y divide-border/50">
                {entries.map((entry, index) => {
                  const option = optionFor(entry);
                  const canSplit =
                    entry.endsWith(":*") &&
                    option.accounts.length > 1 &&
                    option.accounts.every((a) => !a.id.includes(":grant:"));
                  return (
                    <SortableThreadChainRow
                      key={entry}
                      option={option}
                      requestedModel={data.requestedModel}
                      active={data.route !== null && data.route.chainIndex === index}
                      canRemove={entries.length > 1}
                      saving={saving}
                      onSplit={
                        canSplit
                          ? () => {
                              const ids = option.accounts
                                .map((a) => a.id)
                                .filter((id) => !entries.includes(id));
                              const next = [...entries];
                              next.splice(index, 1, ...ids);
                              if (next.length > 0) void persist(next);
                            }
                          : undefined
                      }
                      onRemove={() => void persist(entries.filter((item) => item !== entry))}
                    />
                  );
                })}
              </ul>
            </SortableContext>
          </DndContext>

          {available.length === 0 ? null : (
            <div className="border-t border-border/70 px-2 py-1.5">
              <Select
                value=""
                disabled={saving}
                onValueChange={(chosen) => {
                  if (chosen) void persist([...entries, chosen]);
                }}
              >
                <SelectTrigger
                  aria-label="Add upstream to this thread"
                  className="h-7 w-full text-xs text-muted-foreground"
                >
                  <SelectValue placeholder="+ Add fallback…" />
                </SelectTrigger>
                <SelectContent className="z-[70]">
                  {available.map((option) => (
                    <SelectItem key={option.entry} value={option.entry} className="text-xs">
                      <span className="inline-flex items-center gap-1.5">
                        <ChainEntryIcon option={option} className="size-3 shrink-0" />
                        <span>{friendlyEntryName(option)}</span>
                        <span className="text-muted-foreground">
                          {option.billing === "api"
                            ? option.creditRemainingUsd !== null
                              ? `· ${usd(option.creditRemainingUsd)}`
                              : "· API"
                            : option.accounts.length === 1 && option.accounts[0]?.utilizationLabel
                              ? `· ${option.accounts[0].utilizationLabel}`
                              : "· Sub"}
                        </span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
