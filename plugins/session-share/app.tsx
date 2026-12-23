import { useEffect, useRef, useState } from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  definePluginApp,
  experimental_THREAD_INFO_ROW_GROUPS,
  experimental_copyToClipboard,
  experimental_lazy,
  experimental_usePluginId,
  useBbContext,
  useBbNavigate,
  useRpc,
  type PluginPendingInteractionProps,
} from "@get-bb/plugin-sdk/app";
import { ActivityMotion } from "@/components/ui/activity-motion";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { AUDIT_EVENT_LABELS } from "./audit-labels";
import type {
  AuditRowStatus,
  PendingStart,
  rpcContract,
  ShareGuestStatus,
  ShareMode,
  ShareStatus,
  TunnelMode,
  WayInAvailability,
} from "./contract";
import {
  OPEN_SHARE,
  PANEL_REFRESH_MS,
  PREPARING_REFRESH_MS,
  SETTINGS_REFRESH_MS,
  RevokeConfirmation,
  SETUP_PANEL_PATH,
  expiryLabel,
  useShareSignals,
  type OpenShareRequest,
} from "./share-shared";
import { ShareRowMetadataBadge, useShareRowMetadata } from "./thread-context";

export { PANEL_REFRESH_MS, PREPARING_REFRESH_MS, SETTINGS_REFRESH_MS };

const LazyMoreSettings = experimental_lazy(() =>
  import("./settings-section").then((module) => ({ default: module.MoreSettings })),
);
const LazyShareThreadContextCardRow = experimental_lazy(
  () => import("./thread-context-row"),
);
const LazySetupPage = experimental_lazy(() =>
  import("./setup-page").then((module) => ({ default: module.SetupPage })),
);

interface ConfigurationState {
  customHostname: string;
  cloudflaredAvailable: boolean;
  customConfigured: boolean;
  waysIn: Record<TunnelMode, WayInAvailability>;
}

/** The three choices in the dialog. Cloudflare is quick or custom, from settings. */
type WayInChoice = "cloudflare" | "funnel" | "serve";
const WAY_IN_CHOICES: readonly { choice: WayInChoice; label: string; detail: string }[] = [
  { choice: "cloudflare", label: "Cloudflare", detail: "Public link. Cloudflare can read this traffic. Use Funnel or Tailnet to avoid that." },
  { choice: "funnel", label: "Funnel", detail: "Public link through Tailscale Funnel. Tailscale cannot read the traffic." },
  { choice: "serve", label: "Tailnet", detail: "Only people on your tailnet. Each guest is let in by their Tailscale login." },
];
const WAY_IN_NAMES: Record<TunnelMode, string> = {
  quick: "a Cloudflare quick tunnel",
  custom: "your Cloudflare custom hostname",
  funnel: "Tailscale Funnel",
  serve: "Tailscale Serve",
};
const WAY_IN_SHORT: Record<TunnelMode, string> = { quick: "Cloudflare", custom: "Cloudflare", funnel: "Funnel", serve: "Tailnet" };

function tunnelModeFor(choice: WayInChoice, configuration: ConfigurationState): TunnelMode {
  if (choice !== "cloudflare") return choice;
  return configuration.customHostname.trim() ? "custom" : "quick";
}

function Warning({ children, role, tone = "warning" }: { children: React.ReactNode; role?: "alert"; tone?: "warning" | "error" }) {
  return (
    <div
      className={cn(
        "flex gap-2 rounded-lg border p-3 text-xs",
        tone === "error" ? "border-destructive/30 bg-destructive/10 text-destructive-text" : "border-warning/30 bg-warning/10 text-warning-text",
      )}
      role={role}
    >
      <Icon name="Info" className="mt-0.5 size-3.5 shrink-0" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function SetupLink({ onNavigate }: { onNavigate?(): void }) {
  const { toPluginPanel } = useBbNavigate();
  return (
    <button
      className="underline underline-offset-2"
      onClick={() => { onNavigate?.(); toPluginPanel(SETUP_PANEL_PATH); }}
      type="button"
    >
      Open setup guide
    </button>
  );
}

function ChoiceButton({
  active,
  className,
  disabled = false,
  label,
  onClick,
}: {
  active: boolean;
  className?: string;
  disabled?: boolean;
  label: string;
  onClick(): void;
}) {
  return (
    <Button
      aria-pressed={active}
      className={cn(
        "h-9 min-w-0 justify-center rounded-md px-2 text-sm shadow-none",
        className,
        active
          ? "bg-background text-foreground shadow-sm hover:bg-background"
          : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
      )}
      disabled={disabled}
      onClick={onClick}
      type="button"
      variant="ghost"
    >
      {label}
    </Button>
  );
}

function ShareDialogFooter({ status, children }: { status: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-border p-3">
      <div className="min-w-0 flex-1">{status}</div>
      <DialogPrimitive.Close asChild><Button type="button" variant="outline">Done</Button></DialogPrimitive.Close>
      {children}
    </div>
  );
}

/** A section heading. `aside` is muted text after the heading. */
function SectionHeading({ children, aside }: { children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <div className="flex h-5 items-center gap-2 text-xs">
      <span className="font-medium text-muted-foreground">{children}</span>
      {aside}
    </div>
  );
}

function CopyField({
  label,
  value,
  onCopied,
  onCopyFailed,
}: {
  label: string;
  value: string;
  onCopied(): void;
  onCopyFailed(): void;
}) {
  return (
    <div className="space-y-1.5">
      <SectionHeading>{label}</SectionHeading>
      <div className="flex h-9 items-center gap-1 rounded-md border border-input pl-3 pr-1">
        <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{value}</code>
        <Button
          aria-label={`Copy ${label.toLowerCase()}`}
          className="size-7"
          onClick={() => void experimental_copyToClipboard({ text: value }).then((copied) => copied ? onCopied() : onCopyFailed())}
          size="icon"
          type="button"
          variant="ghost"
        >
          <Icon name="Copy" />
        </Button>
      </div>
    </div>
  );
}

type GuestRole = ShareGuestStatus["role"];

/** "Watching now" needs a fresh list. The guest page reports every 2 s. */
const GUESTS_REFRESH_MS = 5_000;

/** Guests of a share and who has the page open now. Polls while shown. */
function useGuests(shareId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [guests, setGuests] = useState<ShareGuestStatus[]>([]);
  const [watchingWithCode, setWatchingWithCode] = useState(0);
  const version = useRef(0);
  async function load() {
    const current = ++version.current;
    const result = await rpc.call("guests", { shareId });
    if (current !== version.current) return;
    setGuests(result.guests);
    setWatchingWithCode(result.watchingWithCode);
  }
  useEffect(() => {
    void load().catch(() => undefined);
    const timer = window.setInterval(() => void load().catch(() => undefined), GUESTS_REFRESH_MS);
    return () => {
      version.current++;
      window.clearInterval(timer);
    };
  }, [shareId]);
  useShareSignals(() => void load().catch(() => undefined));
  return { guests, watchingWithCode, load };
}

/** The short guest tag that Pinpoint shows on guest replies. */
function guestTag(guestId: string): string {
  return guestId.replace(/^guest-/, "").slice(0, 6);
}

/** Old password shares: how many code guests have the page open now. */
function CodeWatching({ shareId }: { shareId: string }) {
  const { watchingWithCode } = useGuests(shareId);
  if (watchingWithCode === 0) return null;
  return (
    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <WatchingDot />
      {watchingWithCode === 1 ? "1 guest with the code is watching now" : `${watchingWithCode} guests with the code are watching now`}
    </p>
  );
}

function auditTime(at: number): string {
  const time = new Date(at);
  const today = time.toDateString() === new Date().toDateString();
  return time.toLocaleString(undefined, today
    ? { hour: "2-digit", minute: "2-digit", second: "2-digit" }
    : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** What happened on this thread's shares. Rows are read-only. */
function AuditSection({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<AuditRowStatus[] | null>(null);
  const [failed, setFailed] = useState(false);
  async function load() {
    try {
      setRows((await rpc.call("audit", { threadId })).rows);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }
  useEffect(() => {
    if (open) void load();
  }, [open, threadId]);
  useShareSignals(() => {
    if (open) void load();
  }, threadId);
  return (
    <details className="group text-xs" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="flex h-5 cursor-pointer list-none items-center gap-1 font-medium text-muted-foreground select-none [&::-webkit-details-marker]:hidden">
        <Icon name="ChevronRight" className="size-3.5 transition-transform group-open:rotate-90" />
        Activity log
      </summary>
      {/* About 8 rows, then it scrolls. Rows come newest first. */}
      <div className="mt-1.5 max-h-44 overflow-y-auto rounded-md border border-border px-3 py-2">
        {failed ? (
          <p className="text-destructive">Could not load the activity log.</p>
        ) : rows === null ? (
          <p className="text-muted-foreground">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-muted-foreground">Nothing yet.</p>
        ) : (
          <ul className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 leading-4">
            {rows.map((row, index) => (
              <li className="contents" key={`${row.at}-${index}`}>
                <span className="whitespace-nowrap tabular-nums text-muted-foreground">{auditTime(row.at)}</span>
                <span className="break-words text-foreground">
                  {AUDIT_EVENT_LABELS[row.event]}
                  {row.guestName && <span> · {row.guestName}</span>}
                  {row.guestId && <span className="font-mono text-muted-foreground" title={row.guestId}> {guestTag(row.guestId)}</span>}
                  {row.reason && <span className="text-muted-foreground"> · {row.reason}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

function WatchingDot() {
  return <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />;
}

/**
 * Named guests of an invite share. Each guest gets one link that works once.
 * On a tailnet share, each guest is a Tailscale login instead, and gets no link.
 */
function GuestsSection({
  shareId,
  reviewEnabled,
  tailnet,
  announce,
}: {
  shareId: string;
  reviewEnabled: boolean;
  tailnet: boolean;
  announce(text: string, isError?: boolean): void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const { guests, load } = useGuests(shareId);
  const [name, setName] = useState("");
  const [role, setRole] = useState<GuestRole>("viewer");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  // The server stores only a hash of the secret, so the link lives here until the dialog closes.
  const [shownLink, setShownLink] = useState<{ guestId: string; name: string; link: string } | null>(null);

  async function add() {
    const trimmed = name.trim();
    if (adding || !trimmed) return;
    setAdding(true);
    announce("");
    try {
      const result = await rpc.call("addGuest", tailnet
        ? { shareId, name: trimmed.slice(0, 60), role, login: trimmed }
        : { shareId, name: trimmed, role });
      if (result.link) setShownLink({ guestId: result.guest.id, name: result.guest.name, link: result.link });
      setName("");
      await load();
    } catch (error) {
      announce(error instanceof Error ? error.message : String(error), true);
    } finally {
      setAdding(false);
    }
  }

  async function remove(guest: ShareGuestStatus) {
    if (removing) return;
    setRemoving(guest.id);
    announce("");
    try {
      const result = await rpc.call("removeGuest", { shareId, guestId: guest.id });
      // Another guest may have been added while this ran. Keep their link.
      setShownLink((shown) => (shown?.guestId === guest.id ? null : shown));
      announce(result.warning ?? (result.removed ? `${guest.name} removed. Their access ended.` : `${guest.name} was already removed.`), Boolean(result.warning));
      await load();
    } catch (error) {
      announce(error instanceof Error ? error.message : String(error), true);
    } finally {
      setRemoving(null);
    }
  }

  const watching = guests.filter((guest) => guest.watching).length;
  return (
    <>
      <section className="space-y-1.5">
        <SectionHeading aside={watching > 0 && (
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <WatchingDot />
            {watching} watching now
          </span>
        )}>
          Guests
        </SectionHeading>
        {guests.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {tailnet ? "No guests yet. Add a Tailscale login. Only listed logins get in." : "No guests yet. Add one to get a link."}
          </p>
        ) : (
          <ul className="m-0 list-none divide-y divide-border rounded-md border border-border p-0">
            {guests.map((guest) => (
              <li className="flex h-10 items-center gap-2 pl-3 pr-1 text-xs" key={guest.id}>
                <span
                  className="min-w-0 flex-1 truncate"
                  // A tooltip only when the name or login is cut off.
                  onMouseEnter={(event) => {
                    const cell = event.currentTarget;
                    cell.title = cell.scrollWidth > cell.clientWidth ? guest.login ?? guest.name : "";
                  }}
                >
                  <span className="text-sm text-foreground">{guest.login ?? guest.name}</span>
                  {/* A login is already unique, so it needs no guest tag. */}
                  {!guest.login && (
                    <>
                      {" "}
                      <span className="font-mono text-muted-foreground" title={guest.id}>{guestTag(guest.id)}</span>
                    </>
                  )}
                </span>
                <span className="w-[4.5rem] shrink-0 rounded border border-border text-center leading-5 text-muted-foreground">
                  {guest.role === "reviewer" ? "Reviewer" : "Viewer"}
                </span>
                {/* Watching means joined, so it takes the status column and leaves room for the name. */}
                {guest.watching ? (
                  <span className="flex w-[5.25rem] shrink-0 items-center gap-1.5 whitespace-nowrap text-success">
                    <WatchingDot />
                    Watching
                  </span>
                ) : (
                  <span className="w-[5.25rem] shrink-0 whitespace-nowrap text-muted-foreground">{guest.redeemedAt ? "Joined" : tailnet ? "Not seen yet" : "Link not used"}</span>
                )}
                <Button
                  aria-label={`Remove ${guest.name}`}
                  className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
                  disabled={removing !== null}
                  onClick={() => void remove(guest)}
                  size="icon"
                  type="button"
                  variant="ghost"
                >
                  <ActivityMotion motion="spin" active={removing === guest.id} icon={removing === guest.id ? "Loading" : "Trash2"} className="size-3.5" aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {shownLink && (
          <div className="space-y-1.5 rounded-md border border-border bg-muted/30 p-3">
            <CopyField
              label={`Link for ${shownLink.name}`}
              onCopied={() => announce("Invite link copied.")}
              onCopyFailed={() => announce("Could not copy the invite link.", true)}
              value={shownLink.link}
            />
            <p className="text-xs text-muted-foreground">
              Copy it now. It is shown once and works for one person once.
            </p>
          </div>
        )}
      </section>
      <section className="space-y-1.5">
        <SectionHeading>{tailnet ? "Add tailnet guest" : "Add guest"}</SectionHeading>
        <div className="flex h-8 items-stretch gap-2">
          <input
            aria-label={tailnet ? "Tailscale login" : "Guest name"}
            className="min-w-0 flex-1 rounded-md border border-input bg-transparent px-3 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring"
            disabled={adding}
            maxLength={tailnet ? 254 : 60}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void add();
              }
            }}
            placeholder={tailnet ? "name@example.com" : "Guest name"}
            value={name}
          />
          {reviewEnabled && (
            <div className="flex shrink-0 items-stretch gap-0.5 rounded-md border border-border bg-muted/20 p-0.5">
              <ChoiceButton active={role === "viewer"} className="h-auto rounded-sm text-xs" disabled={adding} label="Viewer" onClick={() => setRole("viewer")} />
              <ChoiceButton active={role === "reviewer"} className="h-auto rounded-sm text-xs" disabled={adding} label="Reviewer" onClick={() => setRole("reviewer")} />
            </div>
          )}
          <Button className="h-auto" disabled={adding || !name.trim()} onClick={() => void add()} size="sm" type="button" variant="outline">
            <Icon name="Plus" />
            Add
          </Button>
        </div>
      </section>
    </>
  );
}

const DURATION_OPTIONS = [
  ["60", "1 hour"],
  ["180", "3 hours"],
  ["360", "6 hours"],
  ["480", "8 hours"],
  ["10080", "7 days"],
  ["0", "Until revoked"],
] as const;

function DurationSelect({
  value,
  onValueChange,
}: {
  value: string;
  onValueChange(value: string): void;
}) {
  return (
    <SelectPrimitive.Root value={value} onValueChange={(next) => {
      if (DURATION_OPTIONS.some(([option]) => option === next)) onValueChange(next);
    }}>
      <SelectPrimitive.Trigger
        aria-label="Duration"
        className="flex h-9 w-full items-center justify-between rounded-md border border-input bg-transparent px-3 text-sm text-foreground outline-none focus:ring-1 focus:ring-ring"
      >
        <SelectPrimitive.Value />
        <SelectPrimitive.Icon asChild>
          <Icon name="ChevronDown" className="size-4 opacity-60" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Content
        className="z-[60] min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-md"
        position="popper"
        sideOffset={4}
      >
        <SelectPrimitive.Viewport className="p-1">
          {DURATION_OPTIONS.map(([optionValue, label]) => (
            <SelectPrimitive.Item
              className="relative flex cursor-default select-none items-center rounded-sm py-1.5 pl-8 pr-2 text-sm outline-none focus:bg-state-active focus:text-foreground"
              key={optionValue}
              value={optionValue}
            >
              <SelectPrimitive.ItemIndicator className="absolute left-2 flex size-4 items-center justify-center">
                <Icon name="Check" className="size-4" />
              </SelectPrimitive.ItemIndicator>
              <SelectPrimitive.ItemText>{label}</SelectPrimitive.ItemText>
            </SelectPrimitive.Item>
          ))}
        </SelectPrimitive.Viewport>
      </SelectPrimitive.Content>
    </SelectPrimitive.Root>
  );
}

function SessionSharePanel({ threadId, onClose }: { threadId: string; onClose(): void }) {
  const rpc = useRpc<typeof rpcContract>();
  const { openUrl } = useBbNavigate();
  const [share, setShare] = useState<ShareStatus | null>(null);
  const [pending, setPending] = useState<PendingStart | null>(null);
  const [configuration, setConfiguration] =
    useState<ConfigurationState | null>(null);
  const [mode, setMode] = useState<ShareMode | null>(null);
  const [targetUrl, setTargetUrl] = useState<string | null>(null);
  const [checkingTarget, setCheckingTarget] = useState(true);
  const checkedTarget = useRef(false);
  const requestVersion = useRef(0);
  const operation = useRef(false);
  const [durationMinutes, setDurationMinutes] = useState("180");
  const [wayIn, setWayIn] = useState<WayInChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [messageIsError, setMessageIsError] = useState(false);
  // A cancel or revoke whose cleanup failed, such as Funnel still on. It is
  // the most important thing to read, so it gets the body, not the footer.
  const [cleanupWarning, setCleanupWarning] = useState<string | null>(null);
  // The server stores only a hash, so the code lives here until the dialog closes.
  const [shownCode, setShownCode] = useState<{ shareId: string; code: string } | null>(null);

  async function refresh() {
    const version = ++requestVersion.current;
    const result = await rpc.call("status", { threadId });
    if (version !== requestVersion.current) return;
    setShare(result.share);
    setPending(result.pending);
    const next: ConfigurationState = {
      customHostname: result.customHostname,
      cloudflaredAvailable: result.cloudflaredAvailable,
      customConfigured: result.customConfigured,
      waysIn: result.waysIn,
    };
    setConfiguration(next);
    // Start on the first way in that works. Cloudflare first, as before.
    setWayIn((current) => current
      ?? WAY_IN_CHOICES.find(({ choice }) => next.waysIn[tunnelModeFor(choice, next)].available)?.choice
      ?? "cloudflare");
    if (!checkedTarget.current) {
      checkedTarget.current = true;
      if (result.share) {
        setMode(result.share.mode);
        setCheckingTarget(false);
      } else {
        // Opening the dialog is the opt-in check. Closed UI never probes Pinpoint.
        void rpc.call("reviewTarget", { threadId }).then((target) => {
          setTargetUrl(target.url);
          setMode((current) => current ?? (target.url ? "review" : "view"));
        }, () => setMode((current) => current ?? "view")).finally(() => setCheckingTarget(false));
      }
    }
  }

  function reportRefreshError(error: unknown) {
    announce(error instanceof Error ? error.message : "Could not load sharing settings.", true);
  }
  useEffect(() => {
    void refresh().catch(reportRefreshError);
    return () => { requestVersion.current++; };
  }, [threadId]);
  useShareSignals(() => void refresh().catch(reportRefreshError), threadId);
  // Forget a shown code as soon as its share is revoked, replaced or ends.
  useEffect(() => {
    if (shownCode && shownCode.shareId !== share?.id) setShownCode(null);
  }, [share?.id, shownCode]);
  const preparing = share !== null && !share.ready;
  useEffect(() => {
    const timer = window.setInterval(
      () => void refresh().catch(reportRefreshError),
      preparing ? PREPARING_REFRESH_MS : PANEL_REFRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, [threadId, preparing]);

  async function selectReview() {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    try {
      const target = await rpc.call("reviewTarget", { threadId });
      if (!target.url) throw new Error("Open a site in this thread's Pinpoint panel first.");
      setTargetUrl(target.url);
      setMode("review");
      announce("");
    } catch (error) {
      announce(error instanceof Error ? error.message : "Pinpoint is unavailable.", true);
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }
  function announce(text: string, isError = false) {
    setMessage(text);
    setMessageIsError(isError);
  }

  async function start() {
    if (operation.current || !configuration || !mode || !wayIn) return;
    operation.current = true;
    requestVersion.current++;
    const tunnelMode = tunnelModeFor(wayIn, configuration);
    setBusy(true);
    announce("");
    setCleanupWarning(null);
    try {
      const result = await rpc.call("start", {
        threadId,
        durationMinutes: Number(durationMinutes),
        mode,
        tunnelMode,
      });
      setShare(result.share);
      setPending(result.pending);
      if (result.share) {
        announce(result.share.ready ? "Viewer is ready. Add a guest to get a link." : "Publishing DNS…");
      } else {
        // A public way in waits for the owner's OK in the thread composer,
        // which this dialog covers. Approving there opens the dialog again.
        onClose();
      }
    } catch (error) {
      announce(error instanceof Error ? error.message : String(error), true);
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }

  async function cancelPending() {
    if (operation.current) return;
    operation.current = true;
    requestVersion.current++;
    setBusy(true);
    try {
      const result = await rpc.call("cancelStart", { threadId });
      setPending(null);
      // A cleanup that failed, such as Funnel still on, is never a clean cancel.
      setCleanupWarning(result.warning ?? null);
      announce("");
    } catch (error) {
      announce(error instanceof Error ? error.message : String(error), true);
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }

  async function rotate() {
    if (operation.current || !share) return;
    const shareId = share.id;
    operation.current = true;
    requestVersion.current++;
    setBusy(true);
    announce("");
    try {
      const result = await rpc.call("rotate", { shareId });
      setShare(result.share);
      if (result.share.accessCode) setShownCode({ shareId, code: result.share.accessCode });
      announce(result.warning ?? "New access code created. The old code no longer works.", Boolean(result.warning));
    } catch (error) {
      announce(error instanceof Error ? error.message : String(error), true);
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }

  async function stop() {
    if (operation.current || !share) return;
    const shareId = share.id;
    operation.current = true;
    requestVersion.current++;
    setBusy(true);
    announce("");
    try {
      const result = await rpc.call("revoke", { shareId });
      setShare((current) => current?.id === shareId ? null : current);
      setCleanupWarning(result.warning ?? null);
      announce(result.warning ? "" : "Share revoked.");
    } catch (error) {
      announce(error instanceof Error ? error.message : String(error), true);
      throw error;
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }

  const statusMessage = (
    <p
      aria-live="polite"
      className={cn(
        "max-h-8 overflow-y-auto break-words text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring",
        messageIsError ? "text-destructive" : "text-muted-foreground",
      )}
      role="status"
      tabIndex={message ? 0 : undefined}
    >
      {message}
    </p>
  );

  if (share) {
    const remainingLabel = expiryLabel(share.expiresAt);
    const code = shownCode?.shareId === share.id ? shownCode.code : null;
    const locked = share.access === "password" && share.lockedUntil !== null && share.lockedUntil > Date.now();
    return (
      <>
      <div className="min-h-0 space-y-4 overflow-y-auto p-4">
        <section className="space-y-1.5">
          <SectionHeading>Status</SectionHeading>
          <div className="flex items-center gap-2 text-xs">
            <span
              className={cn(
                "size-2 rounded-full",
                share.ready
                  ? "bg-success shadow-[0_0_0_4px_color-mix(in_srgb,var(--success)_12%,transparent)]"
                  : "bg-muted-foreground/50",
              )}
            />
            <span className="font-medium text-foreground">
              {share.ready ? "Live" : "Preparing"}
            </span>
            <span className="ml-auto whitespace-nowrap text-muted-foreground">
              {share.mode === "review" ? "Review" : "View"}
              {" · "}
              {WAY_IN_SHORT[share.tunnelMode]}
              {" · "}
              {remainingLabel}
            </span>
          </div>
        </section>

        <CopyField
          label={share.tunnelMode === "serve" ? "Tailnet link" : "Public link"}
          onCopied={() => announce("Link copied.")}
          onCopyFailed={() => announce("Could not copy the link.", true)}
          value={share.publicUrl}
        />
        {share.addressChanged && (
          <Warning role="alert">
            <p>The address changed after a restart. Links you have not sent yet name the old address: resend them.</p>
          </Warning>
        )}
        {share.tunnelMode === "quick" || share.tunnelMode === "custom" ? (
          <p className="text-xs text-muted-foreground">Cloudflare can read this traffic. Use Funnel or Tailnet to avoid that.</p>
        ) : null}
        {share.access === "invite" ? (
          <GuestsSection announce={announce} key={share.id} reviewEnabled={share.mode === "review"} shareId={share.id} tailnet={share.tunnelMode === "serve"} />
        ) : code ? (
          <div className="space-y-1.5">
            <CopyField
              label="Access code"
              onCopied={() => announce("Access code copied.")}
              onCopyFailed={() => announce("Could not copy the access code.", true)}
              value={code}
            />
            <p className="text-xs text-muted-foreground">
              Copy it now. It is shown once and is not stored.
            </p>
          </div>
        ) : (
          <section className="space-y-1.5">
            <SectionHeading>Access code</SectionHeading>
            <p className="text-xs text-muted-foreground">
              Hidden. Rotate the code to get a new one.
            </p>
          </section>
        )}
        {share.access === "password" && <CodeWatching key={share.id} shareId={share.id} />}

        {locked && (
          <Warning role="alert">
            <p>This link is locked after too many wrong codes. Rotate the code to unlock it now.</p>
          </Warning>
        )}

        <div className="flex items-center gap-2">
          <Button
            className="flex-1"
            disabled={!share.ready}
            onClick={() => openUrl(share.publicUrl)}
            type="button"
          >
            Open viewer
            <Icon name="ExternalLink" />
          </Button>
          {share.access === "password" && (
            <Button disabled={busy} onClick={() => void rotate()} type="button" variant="outline">
              <Icon name="RotateCcw" />
              Rotate code
            </Button>
          )}
          <RevokeConfirmation title={share.title} onConfirm={stop}>
            <Button className="text-destructive hover:text-destructive" disabled={busy} type="button" variant="outline">
              <ActivityMotion motion="spin" active={busy} icon={busy ? "Loading" : "CircleX"} className="size-4" aria-hidden />
              Revoke
            </Button>
          </RevokeConfirmation>
        </div>
        <AuditSection threadId={threadId} />
      </div>
      <ShareDialogFooter status={statusMessage} />
      </>
    );
  }

  if (!configuration) {
    return (
      <>
      <div
        className="flex min-h-32 items-center justify-center gap-2 p-4 text-muted-foreground"
        role="status"
      >
        <ActivityMotion motion="spin" icon="Loading" className="size-4" aria-hidden />
        <span className="sr-only">Loading share settings</span>
      </div>
      <ShareDialogFooter status={statusMessage} />
      </>
    );
  }

  if (pending) {
    return (
      <>
      <div className="space-y-3 p-4">
        <section className="space-y-1.5">
          <SectionHeading>Status</SectionHeading>
          <div className="flex items-center gap-2 text-xs">
            <span className="size-2 rounded-full bg-muted-foreground/50" />
            <span className="font-medium text-foreground">
              {pending.error ? "Did not start" : "Waiting for your OK"}
            </span>
            <span className="ml-auto whitespace-nowrap text-muted-foreground">{WAY_IN_SHORT[pending.tunnelMode]}</span>
          </div>
        </section>
        {pending.error ? (
          <Warning role="alert"><p>{pending.error}</p></Warning>
        ) : (
          <p className="text-xs text-muted-foreground">
            Approve the public link in the thread composer. Nothing opens until you do.
            No answer by {new Date(pending.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} means no.
          </p>
        )}
        <div className="flex justify-end">
          <Button disabled={busy} onClick={() => void cancelPending()} type="button" variant="outline">
            {pending.error ? "Dismiss" : "Cancel"}
          </Button>
        </div>
      </div>
      <ShareDialogFooter status={statusMessage} />
      </>
    );
  }

  const missingPinpointTarget = mode === "review" && !targetUrl;
  const chosen = wayIn ? WAY_IN_CHOICES.find(({ choice }) => choice === wayIn)! : null;
  const chosenAvailability = wayIn ? configuration.waysIn[tunnelModeFor(wayIn, configuration)] : null;
  const sharingUnavailable =
    !mode ||
    !chosenAvailability?.available ||
    missingPinpointTarget;

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void start();
      }}
    >
      <div className="min-h-0 space-y-4 overflow-y-auto p-4">

      {cleanupWarning && (
        <Warning role="alert" tone="error">
          <p>
            {cleanupWarning}
            {/Funnel|Tailnet|Tailscale/i.test(cleanupWarning) && (
              <>
                {!cleanupWarning.includes("tailscale serve status") && <>{" "}Run <code>tailscale serve status</code> to see what is still on.</>}{" "}
                <SetupLink onNavigate={onClose} />
              </>
            )}
          </p>
        </Warning>
      )}

      <div className="space-y-2">
        <span className="text-xs font-medium text-muted-foreground">Access</span>
        <div className="grid grid-cols-2 gap-1 rounded-md border border-border bg-muted/20 p-1">
          <ChoiceButton
            active={mode === "view"}
            disabled={busy}
            label="Conversation"
            onClick={() => { setMode("view"); announce(""); }}
          />
          <ChoiceButton
            active={mode === "review"}
            disabled={busy || checkingTarget}
            label="Pinpoint review"
            onClick={() => void selectReview()}
          />
        </div>
      </div>

      <div className="space-y-2">
        <span className="text-xs font-medium text-muted-foreground">Way in</span>
        <div className="grid grid-cols-3 gap-1 rounded-md border border-border bg-muted/20 p-1">
          {WAY_IN_CHOICES.map(({ choice, label }) => (
            <ChoiceButton
              active={wayIn === choice}
              disabled={busy}
              key={choice}
              label={label}
              onClick={() => { setWayIn(choice); announce(""); }}
            />
          ))}
        </div>
        {chosen && <p className="text-xs text-muted-foreground">{chosen.detail}</p>}
      </div>

      <div className="space-y-2">
        <span className="text-xs font-medium text-muted-foreground">
          Duration
        </span>
        <DurationSelect
          onValueChange={setDurationMinutes}
          value={durationMinutes}
        />
      </div>

      {chosen && chosenAvailability && !chosenAvailability.available && (
        <Warning>
          <p>
            {chosen.label} is not available. {chosenAvailability.reason}{" "}
            <SetupLink onNavigate={onClose} />
          </p>
        </Warning>
      )}
      {chosenAvailability?.available && wayIn !== "serve" && (
        <p className="text-xs text-muted-foreground">
          You approve the public link in the thread composer before it opens.
        </p>
      )}
      {missingPinpointTarget && (
        <Warning>
          <p>
            Open the site in this thread&apos;s Pinpoint panel before creating
            a Review link.
          </p>
        </Warning>
      )}
      </div>
      <ShareDialogFooter status={statusMessage}>
        <Button disabled={busy || sharingUnavailable} type="submit">
          {busy ? "Starting…" : "Start sharing"}
        </Button>
      </ShareDialogFooter>
    </form>
  );
}

function SessionShareOverlay() {
  const pluginId = experimental_usePluginId();
  const context = useBbContext();
  const opener = useRef<HTMLElement | null>(null);
  const outsideFocus = useRef<HTMLElement | null>(null);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [viewport] = useState(() => window.matchMedia("(max-width: 767px), (pointer: coarse)"));
  const [isCompactViewport, setIsCompactViewport] = useState(viewport.matches);

  useEffect(() => {
    const update = () => setIsCompactViewport(viewport.matches);
    viewport.addEventListener("change", update);
    return () => viewport.removeEventListener("change", update);
  }, [viewport]);
  useEffect(() => {
    const remember = (event: Event) => {
      const target = event.target instanceof Element
        ? event.target.closest("button, a[href], input, select, textarea, [tabindex]") : null;
      if (target instanceof HTMLElement && target !== document.body
        && !target.closest('[role="menu"], [role="dialog"]')) {
        outsideFocus.current = target;
      }
    };
    document.addEventListener("focusin", remember);
    document.addEventListener("pointerdown", remember, true);
    return () => {
      document.removeEventListener("focusin", remember);
      document.removeEventListener("pointerdown", remember, true);
    };
  }, []);
  useEffect(() => {
    const handler = (event: Event) => {
      const request = (event as CustomEvent<OpenShareRequest>).detail;
      if (typeof request?.threadId !== "string" || !request.threadId) return;
      const target = request.returnFocusTo;
      // Compact menus may not link their trigger with aria-labelledby.
      opener.current = target instanceof HTMLElement && target !== document.body
        && !target.closest('[role="menu"], [role="dialog"]') ? target : outsideFocus.current;
      setThreadId(request.threadId);
      setOpen(true);
    };
    window.addEventListener(OPEN_SHARE, handler);
    return () => window.removeEventListener(OPEN_SHARE, handler);
  }, []);
  useEffect(() => { setOpen(false); }, [context.threadId]);

  if (!threadId) return null;
  return (
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay data-bb-plugin={pluginId} data-bb-plugin-root="" data-bb-portaled-overlay="" className="fixed inset-0 z-50 bg-black/40" />
        <DialogPrimitive.Content data-bb-plugin={pluginId} data-bb-plugin-root="" data-bb-portaled-overlay=""
          onCloseAutoFocus={(event) => {
            if (opener.current?.isConnected) {
              event.preventDefault();
              opener.current.focus();
            }
          }}
          className={cn("fixed z-[51] flex max-h-[90dvh] flex-col border border-border bg-background text-foreground shadow-lg outline-none",
            isCompactViewport ? "bottom-0 left-0 w-full rounded-t-md" : "left-1/2 top-1/2 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-md")}>
          <div className="border-b border-border px-4 py-3">
            <DialogPrimitive.Title className="text-sm font-semibold">Session Share</DialogPrimitive.Title>
            <DialogPrimitive.Description className="sr-only">Share the conversation or collect app feedback.</DialogPrimitive.Description>
          </div>
          <SessionSharePanel key={threadId} onClose={() => setOpen(false)} threadId={threadId} />
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/**
 * The owner's answer before a public way in opens. It renders in the thread
 * composer from bb.ui.requestInput. No answer in 5 minutes means no.
 */
function PublicShareConfirm({ interaction, submit }: PluginPendingInteractionProps) {
  const [sending, setSending] = useState(false);
  const payload = interaction.payload;
  const raw = payload && typeof payload === "object" && !Array.isArray(payload) ? payload.tunnelMode : null;
  const tunnelMode = typeof raw === "string" && raw in WAY_IN_NAMES ? raw as TunnelMode : null;
  function answer(approve: boolean) {
    if (sending) return;
    setSending(true);
    void submit({ approve }).then(() => {
      if (!approve) return;
      const detail: OpenShareRequest = { threadId: interaction.threadId, returnFocusTo: null };
      window.dispatchEvent(new CustomEvent(OPEN_SHARE, { detail }));
    }, () => undefined).finally(() => setSending(false));
  }
  return (
    <div className="space-y-2 p-3 text-sm">
      <p className="font-medium text-foreground">{interaction.title}</p>
      <p className="text-muted-foreground">
        Session Share wants to open a public link to this thread through {tunnelMode ? WAY_IN_NAMES[tunnelMode] : "a public way in"}.
        Anyone with a guest link can reach it.
      </p>
      {(tunnelMode === "quick" || tunnelMode === "custom") && (
        <p className="text-muted-foreground">Cloudflare can read this traffic. Use Funnel or Tailnet to avoid that.</p>
      )}
      <p className="text-xs text-muted-foreground">No answer in 5 minutes means no.</p>
      <div className="flex justify-end gap-2">
        <Button disabled={sending} onClick={() => answer(false)} type="button" variant="outline">Deny</Button>
        <Button disabled={sending} onClick={() => answer(true)} type="button">Approve</Button>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "more", component: LazyMoreSettings });
  app.slots.navPanel({
    id: "setup",
    title: "Session Share setup",
    icon: "session-share/share",
    path: SETUP_PANEL_PATH,
    component: LazySetupPage,
    experimental_hideFromNavigation: true,
  });
  // Must match PUBLIC_CONFIRM_RENDERER in server.ts.
  app.slots.pendingInteraction({ id: "public-share-confirm", component: PublicShareConfirm });
  app.slots.experimental_appOverlay({ id: "session-share", component: SessionShareOverlay });
  app.slots.experimental_threadContextCardRow({
    id: "share",
    group: experimental_THREAD_INFO_ROW_GROUPS.lifecycle,
    order: 10,
    component: LazyShareThreadContextCardRow,
  });
  app.slots.experimental_threadRowMetadata({
    id: "share",
    order: 30,
    useData: useShareRowMetadata,
    component: ShareRowMetadataBadge,
  });
  app.slots.experimental_threadAction({
    id: "session-share",
    title: "Session Share",
    icon: "session-share/share",
    group: "machine",
    item: ({ thread }) => ({
      label: "Session Share",
      icon: "session-share/share",
      run: () => {
        const active = document.activeElement;
        const triggerId = active?.closest('[role="menu"]')?.getAttribute("aria-labelledby");
        const returnFocusTo = (triggerId ? document.getElementById(triggerId) : null)
          ?? (active instanceof HTMLElement ? active : null);
        const detail: OpenShareRequest = { threadId: thread.id, returnFocusTo };
        // Remember the trigger before the menu unmounts; open after it closes.
        setTimeout(() => window.dispatchEvent(new CustomEvent(OPEN_SHARE, { detail })), 0);
      },
    }),
  });
});
