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
  type PluginTimelineRendererProps,
} from "@get-bb/plugin-sdk/app";
import { ActivityMotion } from "@/components/ui/activity-motion";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type {
  PendingStart,
  rpcContract,
  ShareGuestStatus,
  ShareMode,
  ShareStatus,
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
  /** Null when sharing can start. */
  unavailableReason: string | null;
}

function Warning({ children, role }: { children: React.ReactNode; role?: "alert" }) {
  return (
    <div className="flex gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs text-warning-text" role={role}>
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

function SectionHeading({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-5 items-center gap-2 text-xs">
      <span className="font-medium text-muted-foreground">{children}</span>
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

/**
 * Guests of a share. Reloads on share signals, such as a guest joining.
 * A guest added from the CLI sends no signal, so it also polls while shown.
 */
function useGuests(shareId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [guests, setGuests] = useState<ShareGuestStatus[]>([]);
  const version = useRef(0);
  async function load() {
    const current = ++version.current;
    const result = await rpc.call("guests", { shareId });
    if (current !== version.current) return;
    setGuests(result.guests);
  }
  useEffect(() => {
    void load().catch(() => undefined);
    const timer = window.setInterval(() => void load().catch(() => undefined), PANEL_REFRESH_MS);
    return () => {
      version.current++;
      window.clearInterval(timer);
    };
  }, [shareId]);
  useShareSignals(() => void load().catch(() => undefined));
  return { guests, load };
}

/** The short guest tag that Pinpoint shows on guest replies. */
function guestTag(guestId: string): string {
  return guestId.replace(/^guest-/, "").slice(0, 6);
}

/** Named guests of an invite share. Each guest gets one link that works once. */
function GuestsSection({
  shareId,
  ready,
  reviewEnabled,
  announce,
}: {
  shareId: string;
  /** No invite link while the share is preparing. */
  ready: boolean;
  reviewEnabled: boolean;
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
      const result = await rpc.call("addGuest", { shareId, name: trimmed, role });
      setShownLink({ guestId: result.guest.id, name: result.guest.name, link: result.link });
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

  return (
    <>
      <section className="space-y-1.5">
        <SectionHeading>Guests</SectionHeading>
        {guests.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No guests yet. Add one to get a link.
          </p>
        ) : (
          <ul className="m-0 list-none divide-y divide-border rounded-md border border-border p-0">
            {guests.map((guest) => (
              <li className="flex h-10 items-center gap-2 pl-3 pr-1 text-xs" key={guest.id}>
                <span
                  className="min-w-0 flex-1 truncate"
                  // A tooltip only when the name is cut off.
                  onMouseEnter={(event) => {
                    const cell = event.currentTarget;
                    cell.title = cell.scrollWidth > cell.clientWidth ? guest.name : "";
                  }}
                >
                  <span className="text-sm text-foreground">{guest.name}</span>
                  {" "}
                  <span className="font-mono text-muted-foreground" title={guest.id}>{guestTag(guest.id)}</span>
                </span>
                <span className="w-[4.5rem] shrink-0 rounded border border-border text-center leading-5 text-muted-foreground">
                  {guest.role === "reviewer" ? "Reviewer" : "Viewer"}
                </span>
                <span className="w-[5.25rem] shrink-0 whitespace-nowrap text-muted-foreground">{guest.redeemedAt ? "Joined" : "Link not used"}</span>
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
        {ready && shownLink && (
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
      {ready && <section className="space-y-1.5">
        <SectionHeading>Add guest</SectionHeading>
        <div className="flex h-8 items-stretch gap-2">
          <input
            aria-label="Guest name"
            className="min-w-0 flex-1 rounded-md border border-input bg-transparent px-3 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring"
            disabled={adding}
            maxLength={60}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void add();
              }
            }}
            placeholder="Guest name"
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
      </section>}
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
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [messageIsError, setMessageIsError] = useState(false);

  async function refresh() {
    const version = ++requestVersion.current;
    const result = await rpc.call("status", { threadId });
    if (version !== requestVersion.current) return;
    setShare(result.share);
    setPending(result.pending);
    setConfiguration({ unavailableReason: result.unavailableReason });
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
    if (operation.current || !configuration || !mode) return;
    operation.current = true;
    requestVersion.current++;
    setBusy(true);
    announce("");
    try {
      const result = await rpc.call("start", {
        threadId,
        durationMinutes: Number(durationMinutes),
        mode,
      });
      setShare(result.share);
      setPending(result.pending);
      if (result.share) {
        announce(result.share.ready ? "Viewer is ready. Add a guest to get a link." : "Preparing the link…");
      } else {
        // Every start waits for the owner's OK in the thread composer,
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
      await rpc.call("cancelStart", { threadId });
      setPending(null);
      announce("");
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
      announce(result.warning ?? "Share revoked.", Boolean(result.warning));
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
              {remainingLabel}
            </span>
          </div>
        </section>

        {/* No invite link while preparing: a browser that opens it too early can cache a miss. */}
        {!share.ready && (
          <p className="text-xs text-muted-foreground">
            Checking that the link answers. You can add guests once the share is live.
          </p>
        )}
        <GuestsSection announce={announce} key={share.id} ready={share.ready} reviewEnabled={share.mode === "review"} shareId={share.id} />

        <div className="flex items-center justify-end gap-2">
          <RevokeConfirmation title={share.title} onConfirm={stop}>
            <Button className="text-destructive hover:text-destructive" disabled={busy} type="button" variant="outline">
              <ActivityMotion motion="spin" active={busy} icon={busy ? "Loading" : "CircleX"} className="size-4" aria-hidden />
              Revoke
            </Button>
          </RevokeConfirmation>
        </div>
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
          </div>
        </section>
        {pending.error ? (
          <Warning role="alert"><p>{pending.error}</p></Warning>
        ) : (
          <p className="text-xs text-muted-foreground">
            Approve the share in the thread composer. Nothing opens until you do.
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
  const { unavailableReason } = configuration;
  const sharingUnavailable = !mode || unavailableReason !== null || missingPinpointTarget;

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void start();
      }}
    >
      <div className="min-h-0 space-y-4 overflow-y-auto p-4">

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
        <span className="text-xs font-medium text-muted-foreground">
          Duration
        </span>
        <DurationSelect
          onValueChange={setDurationMinutes}
          value={durationMinutes}
        />
      </div>

      <p className="text-xs text-muted-foreground">
        Guests see messages only. Secrets are removed automatically, but this is not a guarantee.
      </p>

      {unavailableReason !== null ? (
        <Warning>
          <p>
            Sharing is not available. {unavailableReason}{" "}
            <SetupLink onNavigate={onClose} />
          </p>
        </Warning>
      ) : (
        <p className="text-xs text-muted-foreground">
          You approve the share in the thread composer before it opens.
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
 * The owner's answer before a share opens. It renders in the thread
 * composer from bb.ui.requestInput. No answer in 5 minutes means no.
 */
function PublicShareConfirm({ interaction, submit }: PluginPendingInteractionProps) {
  const [sending, setSending] = useState(false);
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
        Session Share wants to share this thread through your Cloudflare custom hostname.
        Anyone with a guest link can reach it.
      </p>
      <p className="text-xs text-muted-foreground">No answer in 5 minutes means no.</p>
      <div className="flex justify-end gap-2">
        <Button disabled={sending} onClick={() => answer(false)} type="button" variant="outline">Deny</Button>
        <Button disabled={sending} onClick={() => answer(true)} type="button">Approve</Button>
      </div>
    </div>
  );
}

/** The message id a reviewer-message row holds. The text stays in Session Share. */
function guestMessageId(payload: unknown): string | null {
  const id = (payload as { messageId?: unknown } | null)?.messageId;
  return typeof id === "string" ? id : null;
}

/** The full text of one reviewer message, read from Session Share's store. */
export function GuestMessageBody({ payload }: Pick<PluginTimelineRendererProps, "payload">) {
  const rpc = useRpc<typeof rpcContract>();
  const messageId = guestMessageId(payload);
  const [state, setState] = useState<{ text: string } | "gone" | "loading">("loading");
  useEffect(() => {
    if (!messageId) {
      setState("gone");
      return;
    }
    let live = true;
    rpc.call("chatMessage", { messageId }).then(
      (result) => { if (live) setState(result.message ? { text: result.message.text } : "gone"); },
      () => { if (live) setState("gone"); },
    );
    return () => { live = false; };
  }, [messageId]);
  if (state === "loading") return null;
  if (state === "gone") return <p className="px-3 py-2 text-sm text-muted-foreground">Removed when the share ended.</p>;
  return <p className="whitespace-pre-wrap break-words px-3 py-2 text-sm text-foreground">{state.text}</p>;
}

/** Session Share answers this row at once, so it shows only its title meanwhile. */
function GuestMessagePending({ interaction }: PluginPendingInteractionProps) {
  return <p className="px-3 py-2 text-sm text-muted-foreground">{interaction.title}</p>;
}

function GuestMessageRow({ payload }: PluginTimelineRendererProps) {
  return <GuestMessageBody payload={payload} />;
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
  // Must match GUEST_MESSAGE_RENDERER in server.ts.
  app.slots.pendingInteraction({ id: "guest-message", component: GuestMessagePending });
  app.slots.experimental_timelineRenderer({ kind: "session-share/guest-message", component: GuestMessageRow });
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
