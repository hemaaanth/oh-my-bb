import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  guestRoleSchema,
  rpcContract,
  tailnetLoginSchema,
  tunnelModeSchema,
  type PendingStart,
  type ShareMode,
  type ShareStatus,
  type TunnelMode,
  type WayInAvailability,
} from "./contract.js";
import { AUDIT_EVENT_LABELS } from "./audit-labels.js";
import type { GuestRole } from "./guest-role.js";
import {
  bbLocalPorts,
  connectSharePort,
  effectivePort,
  isIpLiteral,
  isLoopbackHost,
  normalizeHostname,
  sameServer,
} from "./lib/host-names.js";
import {
  createGuestServer,
  GuestAccessEndedError,
  type StillAllowed,
  hashAccessCode,
  hashSecret,
  type GuestMessage,
  type GuestNavigation,
  type GuestServerHandle,
  type GuestProxyRequest,
  type GuestProxyResponse,
} from "./guest-server.js";
import { generateAccessCode } from "./access-code.js";
import { executableAvailable } from "./executable.js";
import { hostContract } from "./host-contract.js";
import {
  renderSharedMarkdown,
} from "./markdown.js";
import { startCloudflareTunnel, type TunnelHandle } from "./tunnel.js";
import { startTailscaleWayIn, TAILSCALE_PORTS, tailscaleAvailability, TailscalePortChanged } from "./tailscale.js";
import {
  SHARE_MIGRATIONS,
  createShareStore,
  discardFreedPlaintext,
  scrubPending,
  type AuditEvent,
  type AuditRow,
  type PersistentShare,
  type ShareGuest,
} from "./share-store.js";
import { preparedPreviewSchema, PREVIEW_MAX_BYTES } from "./preview-contract.js";
import { guestListOutputSchema, guestCaptureOutputSchema } from "./guest-review-contract.js";

interface ActiveShare {
  status: ShareStatus;
  expiryTimer: NodeJS.Timeout | null;
  /** The share's Pinpoint review, or "" for a view share. */
  reviewRef: string;
  /** Start a new guest epoch and drop every guest's preview position. */
  endGuestActions(): void;
  /** Drop one guest's preview position and error. Other guests keep theirs. */
  forgetGuest(participantRef: string): void;
  /**
   * Replace the review's Pinpoint pass and wait for it. Pinpoint then refuses
   * every call that still carries the old pass, so nothing an ended guest
   * sent is stored after this resolves. Resolves false when Pinpoint did not
   * confirm. A view share resolves true at once.
   */
  cutOffGuests(): Promise<boolean>;
}

interface TunnelState {
  handle: TunnelHandle | null;
  ready: boolean;
  retryCount: number;
}

const pinpointGuestPassOutputSchema = z.object({ reviewRef: z.string(), pass: z.string(), expiresAt: z.number() });
const pinpointOkOutputSchema = z.object({ ok: z.literal(true) });
/** Ways in anyone on the internet can reach. Each needs the owner's confirm. */
const PUBLIC_WAYS_IN: ReadonlySet<TunnelMode> = new Set(["quick", "custom", "funnel"]);
const ADDRESS_CHANGED_NOTE = "The address changed after a restart. Links you have not sent yet name the old address: resend them.";
export const PUBLIC_CONFIRM_RENDERER = "public-share-confirm";
const PUBLIC_CONFIRM_TIMEOUT_MS = 5 * 60_000;
const START_CANCELLED = "The start was cancelled.";
const isApproval = (value: unknown): boolean =>
  value !== null && typeof value === "object" && (value as { approve?: unknown }).approve === true;
/** Renew a Pinpoint guest pass when less than this much of its hour is left. */
const GUEST_PASS_RENEW_MS = 5 * 60_000;
/** One preview position per guest session, at most. Matches the guest session cap. */
const MAX_GUEST_POSITIONS = 2_000;

const pinpointLiveTargetOutputSchema = z.object({
  url: z.string().nullable(),
});

const pinpointPublicReviewControllerOutputSchema = z.object({
  script: z.string(),
});
const pinpointPublicReviewStylesOutputSchema = z.object({ css: z.string() });
const pinpointScreenshotOutputSchema = z.object({
  shot: z.object({ mime: z.string(), data: z.string() }).nullable(),
});
export const pinpointPickPayloadSchema = z.looseObject({
  url: z.string(),
  pathname: z.string().optional(),
  title: z.string().optional(),
  selector: z.string().optional(),
  elementPath: z.string().optional(),
  tag: z.string().optional(),
  cssClasses: z.array(z.string()).optional(),
  componentName: z.string().nullish(),
  nearbyText: z.string().optional(),
  selectedText: z.string().nullish(),
  rect: z
    .object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() })
    .nullish(),
  x: z.number().optional(),
  y: z.number().optional(),
  anchorOffsetX: z.number().optional(),
  anchorOffsetY: z.number().optional(),
  screenshotExpected: z.boolean().optional(),
  comment: z.string().max(4_000).optional(),
  clientId: z.string().nullish(),
  computedStyles: z.string().nullish(),
  accessibility: z.string().nullish(),
  nearbyElements: z.string().nullish(),
  intent: z.enum(["fix", "change", "question", "approve"]).nullish(),
  severity: z.enum(["blocking", "important", "suggestion"]).nullish(),
  kind: z
    .enum(["feedback", "placement", "rearrange", "text-edit"])
    .nullish(),
  textOld: z.string().nullish(),
  textNew: z.string().nullish(),
}).superRefine((pick, context) => {
  if (pick.kind === "text-edit" && (typeof pick.textOld !== "string" || typeof pick.textNew !== "string")) {
    context.addIssue({ code: "custom", message: "Text edits require the original and replacement text." });
  }
});

/**
 * Run operations one at a time, in call order. A failed operation does not
 * stop the ones after it.
 */
/** The review a guest preview call belongs to, and how to send its pass. */
interface GuestPassReview {
  threadId: string;
  reviewRef: string;
  withPass<T>(call: (pass: string) => Promise<T>): Promise<T>;
}

/** Pinpoint refuses a dead pass with `forbidden`. */
function isForbidden(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "forbidden";
}

function createQueue(): <T>(operation: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation);
    tail = result.catch(() => undefined);
    return result;
  };
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Viewer port must be an integer between 1 and 65535.");
  }
  return port;
}

export function formatAuditRow(row: AuditRow): string {
  const guest = row.guestName ? ` · ${row.guestName}${row.guestId ? ` (${row.guestId})` : ""}` : "";
  return `${new Date(row.at).toISOString()}  ${AUDIT_EVENT_LABELS[row.event]}${guest}${row.reason ? ` · ${row.reason}` : ""}  [${row.shareId}]`;
}

function threadTitle(thread: {
  title?: string | null;
  titleFallback?: string | null;
}): string {
  return thread.title?.trim() || thread.titleFallback?.trim() || "Shared session";
}

interface TunnelConfiguration {
  cloudflaredPath: string;
  tailscalePath: string;
  /** The HTTPS port of each Tailscale way in. Null when the setting is not a port. */
  tailscalePorts: Record<"funnel" | "serve", number | null>;
  customHostname: string;
  tunnelToken: string;
}

function sharePath(shareId: string): string {
  return `/s/${encodeURIComponent(shareId)}/`;
}

function normalizeTunnelConfiguration(configuration: {
  cloudflaredPath: string;
  customHostname: string;
  tunnelToken?: string;
  tailscalePath?: string;
  tailscaleServePort?: string;
  tailscaleFunnelPort?: string;
}): TunnelConfiguration {
  const port = (value: string | undefined, fallback: number) => {
    const parsed = Number(value?.trim() || fallback);
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535 ? parsed : null;
  };
  return {
    cloudflaredPath: configuration.cloudflaredPath.trim() || "cloudflared",
    tailscalePath: configuration.tailscalePath?.trim() || "tailscale",
    tailscalePorts: {
      serve: port(configuration.tailscaleServePort, TAILSCALE_PORTS.serve),
      funnel: port(configuration.tailscaleFunnelPort, TAILSCALE_PORTS.funnel),
    },
    customHostname: configuration.customHostname
      .trim()
      .replace(/^https?:\/\//, "")
      .replace(/\/$/, ""),
    tunnelToken: configuration.tunnelToken?.trim() ?? "",
  };
}

export function approvedNavigationUrl(
  approvedTargetUrl: string,
  nextUrl: string,
): URL {
  const approvedOrigin = new URL(approvedTargetUrl).origin;
  const target = new URL(nextUrl);
  if (!/^https?:$/.test(target.protocol) || target.username || target.password ||
    !/^(?:[a-z0-9._-]+|\[[a-f0-9:.]+\])$/i.test(target.hostname) || target.origin !== approvedOrigin) {
    throw new Error("Shared navigation left the approved origin.");
  }
  return target;
}

export function hostFetchUrl(target: URL): URL {
  const fetchTarget = new URL(target);
  // One host rule for both plugins: lowercase, no trailing dots (lib/host-names.ts).
  const sharedPort = connectSharePort(fetchTarget.hostname);
  const host = normalizeHostname(fetchTarget.hostname);
  if (fetchTarget.protocol === "https:" && sharedPort) {
    fetchTarget.protocol = "http:";
    fetchTarget.hostname = "127.0.0.1";
    fetchTarget.port = sharedPort;
  } else if (host === "0.0.0.0" || (!isIpLiteral(host) && isLoopbackHost(host))) {
    fetchTarget.hostname = "127.0.0.1";
  }
  return fetchTarget;
}

export function formatPublicProxyError(
  error: unknown,
  targetUrl: string | null,
): string {
  const detail = error instanceof Error ? error.message : String(error);
  let resource = "a preview resource";
  if (targetUrl) {
    try {
      resource = new URL(targetUrl).pathname.slice(0, 160) || "/";
    } catch {
      /* keep the generic resource label */
    }
  }
  const sizeMessage = detail.match(
    /Shared preview response (?:is [\d.]+ MiB; the limit is \d+ MiB|exceeded the \d+ MiB limit)\.?/i,
  )?.[0];
  if (sizeMessage) {
    return `Session Share could not load ${resource}. ${sizeMessage} Reduce that asset or raise the Session Share response limit.`;
  }
  if (detail.includes("fetch failed")) {
    let port = "";
    if (targetUrl) {
      try {
        const target = new URL(targetUrl);
        port =
          target.port ||
          target.hostname.match(/--([1-9]\d{0,4})(?:\.|$)/)?.[1] ||
          "";
      } catch {
        /* keep the port unknown */
      }
    }
    const portLabel = port ? ` on port ${port}` : "";
    return `Session Share could not reach ${resource}${portLabel}. Make sure the preview server is running, then reload this page.`;
  }
  if (detail.includes("Shared preview host is busy")) {
    return `Session Share could not load ${resource} because the preview host is busy. Reload the page to try again.`;
  }
  return `Session Share could not load ${resource}. Reload the page; if it fails again, check the Session Share plugin logs.`;
}

const previewHostBusyRetryDelaysMs = [50, 150, 500, 1_000] as const;

export async function retryPreviewHostBusy<T>(
  operation: () => Promise<T>,
  wait: (milliseconds: number) => Promise<unknown> = delay,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        !String(error).includes("Shared preview host is busy") ||
        attempt >= previewHostBusyRetryDelaysMs.length
      ) {
        throw error;
      }
      await wait(previewHostBusyRetryDelaysMs[attempt]!);
    }
  }
}

// shortcut: a fixed cap on live shares; make it a setting if owners need more.
const MAX_LIVE_SHARES = 100;
const SCRUB_RETRY_FIRST_MS = 1_000;
const SCRUB_RETRY_MAX_MS = 5 * 60_000;
const DELETE_RETRY_FIRST_MS = 1_000;
const DELETE_RETRY_MAX_MS = 5 * 60_000;
const REVOKE_MARKER_PREFIX = "revoked-share:";
/** A Pinpoint pass revoke with no stored row. Key suffix: the reviewRef. */
const PASS_REVOKE_PREFIX = "pass-revoke:";
const PASS_REVOKE_TIMEOUT_MS = 15_000;
/** At most this many revoke calls wait for Pinpoint at once. */
export const MAX_PASS_REVOKES_IN_FLIGHT = 8;
/** At most this many pass revokes wait in the queue. The oldest is dropped first. */
export const MAX_PENDING_PASS_REVOKES = 1_000;
/**
 * Each pass issue or renewal carries this deadline. Pinpoint refuses the
 * request after it, and refuses a deadline more than its
 * GUEST_PASS_ISSUE_MAX_WAIT_MS ahead. The call also aborts here.
 */
export const PASS_ISSUE_DEADLINE_MS = 30_000;
/** Mirrors Pinpoint's GUEST_PASS_TTL_MS: a pass lives one hour from issue. */
export const PINPOINT_PASS_TTL_MS = 60 * 60_000;
/**
 * Drop an undelivered revoke only after this age. The age counts from the
 * stop. No issue starts after the stop, because issuePass checks the share
 * first. An issue already in flight lands by its deadline or not at all, and
 * its pass expires one TTL after that. So the last pass for the review dies
 * by stop + PASS_ISSUE_DEADLINE_MS + PINPOINT_PASS_TTL_MS. One more hour is
 * margin for clock skew.
 */
export const PASS_REVOKE_MAX_AGE_MS = PASS_ISSUE_DEADLINE_MS + PINPOINT_PASS_TTL_MS + 60 * 60_000;
/** A revoke result waits at most this long for the revoke to reach disk. */
const REVOKE_SAVE_WAIT_MS = 5_000;
/** Stop waits this long for Tailscale to confirm, then warns. */
const TAILSCALE_STOP_WAIT_MS = 20_000;
const WAY_IN_STOP_UNCONFIRMED = "Tailscale has not confirmed the stop yet. Check the activity log.";
export const REVOKE_NOT_SAVED_WARNING =
  "Guest access is closed now, but the revoke is not saved yet. The plugin keeps retrying. If BB restarts before a retry succeeds, guest access can come back.";
export const CUT_OFF_NOT_CONFIRMED_WARNING =
  "Access is closed. Pinpoint did not confirm the new guest pass, so feedback sent in the last moment may still be saved.";
export const PASS_NOT_CONFIRMED_WARNING =
  "Guest access is closed. Pinpoint has not confirmed the pass revoke yet, so feedback a guest sent in the last moment may still be saved. The plugin keeps retrying.";
export const PASS_REVOKE_NOT_SAVED_WARNING =
  "Guest access is closed. The Pinpoint guest pass revoke is not saved yet. The plugin keeps retrying. If BB restarts first, the pass stays valid until it expires within the hour.";
type StopResult = {
  state: "not-found" | "stopped" | "stopped-unsaved";
  /** Resolves true once the revoke is on disk or finished. Absent when nothing is left to do. */
  durable?: Promise<boolean>;
  /** True once Pinpoint confirmed the pass revoke; false after its first failure. */
  passRevoked?: Promise<boolean>;
  /** Why the way in did not close, or null once it did. Absent when the share was not live. */
  wayInClosed?: Promise<string | null>;
};

export default async function plugin(bb: BbPluginApi) {
  const database = bb.storage.database();
  bb.storage.migrate(database, [...SHARE_MIGRATIONS]);
  const shareStore = createShareStore(database);
  // Remove old plaintext codes from disk. A busy database is retried with
  // backoff while the runtime runs; settings show the pending state.
  let scrubTimer: NodeJS.Timeout | null = null;
  const scrubOldCodes = (attempt: number): void => {
    scrubTimer = null;
    let done = false;
    try {
      done = discardFreedPlaintext(database);
    } catch (error) {
      bb.log.warn(`could not remove old access codes from disk: ${String(error)}`);
    }
    if (done) {
      if (attempt > 0) bb.log.info("removed old access codes from disk");
      return;
    }
    if (attempt === 0) bb.log.warn("old access codes are still on disk; retrying while the database is busy");
    const wait = Math.min(SCRUB_RETRY_MAX_MS, SCRUB_RETRY_FIRST_MS * 2 ** attempt);
    scrubTimer = setTimeout(() => scrubOldCodes(attempt + 1), wait);
    scrubTimer.unref?.();
  };
  scrubOldCodes(0);

  // ---- Revokes ---------------------------------------------------------------
  // One queue for what a stop leaves behind: the stored row and the Pinpoint
  // pass. Access is already closed when an entry is added. Each entry is also
  // saved in kv (bb.db, not data.db), so a busy or failing plugin database
  // and a restart cannot bring a revoked share back.
  // kv keys: `revoked-share:<shareId>` -> { revokedAt, reviewRef } for a
  // stopped share; `pass-revoke:<reviewRef>` -> { queuedAt } for a pass with
  // no stored row. One timer retries all entries in batches with backoff.
  type Revoke = {
    key: string;
    /** Null for a pass with no stored row. */
    shareId: string | null;
    /** "" when there is no pass to revoke. */
    reviewRef: string;
    revokedAt: number;
    saved: boolean;
    saving: Promise<boolean> | null;
    rowGone: boolean;
    passGone: boolean;
    sending: boolean;
    /** True once the entry is on disk or finished. False when a full try did neither. */
    durable: PromiseWithResolvers<boolean>;
    /** True once Pinpoint confirmed the pass revoke, or there is no pass. False after the first failed try. */
    passRevoked: PromiseWithResolvers<boolean>;
  };
  const revokes = new Map<string, Revoke>();
  let revokeTimer: NodeJS.Timeout | null = null;
  let revokeTimerAt = Number.POSITIVE_INFINITY;
  let revokeAttempt = 0;
  // Fail closed: no stored share is read, shown or restored until the
  // revoke markers of the last runtime are read.
  let markersRead = false;
  let disposed = false;
  /**
   * Public starts that wait for the owner's OK, by thread. Memory only: a
   * restart forgets them, and the host closes their forms, so nothing opens.
   */
  /** `running` settles once an approved start ends, with its cleanup problem or null. */
  const pendingStarts = new Map<string, PendingStart & { controller: AbortController; running?: Promise<string | null> }>();
  const pendingStatus = (threadId: string): PendingStart | null => {
    const pending = pendingStarts.get(threadId);
    return pending ? { tunnelMode: pending.tunnelMode, expiresAt: pending.expiresAt, error: pending.error } : null;
  };
  /** Supersede the thread's waiting start. Its form closes and it opens nothing. */
  const supersedePending = (threadId: string): boolean => {
    const pending = pendingStarts.get(threadId);
    if (!pending) return false;
    pending.controller.abort();
    pendingStarts.delete(threadId);
    bb.realtime.publish("session-share", { shareId: null, threadId, state: "pending" });
    return true;
  };
  /** A start that waits for the owner. Any later start or stop for the thread supersedes it. */
  const addPending = (threadId: string, tunnelMode: TunnelMode) => {
    // The caller publishes the new state, which replaces the old one.
    pendingStarts.get(threadId)?.controller.abort();
    const pending = {
      tunnelMode,
      expiresAt: Date.now() + PUBLIC_CONFIRM_TIMEOUT_MS,
      error: null as string | null,
      controller: new AbortController(),
      running: undefined as Promise<string | null> | undefined,
    };
    pendingStarts.set(threadId, pending);
    bb.realtime.publish("session-share", { shareId: null, threadId, state: "pending" });
    return pending;
  };
  const markerKey = (shareId: string) => `${REVOKE_MARKER_PREFIX}${shareId}`;
  const assertMarkersRead = (): void => {
    if (!markersRead) throw new Error("Session Share is still reading its revoked shares. Try again shortly.");
  };
  const finishRevoke = (entry: Revoke): void => {
    if (!entry.rowGone || !entry.passGone || revokes.get(entry.key) !== entry) return;
    revokes.delete(entry.key);
    entry.durable.resolve(true);
    // Clear the key after any write in progress. Deleting a key that was
    // never written is harmless.
    void Promise.resolve(entry.saving)
      .then(() => bb.storage.kv.delete(entry.key))
      .catch((error) => bb.log.warn(`could not clear a finished revoke: ${String(error)}`));
  };
  const deleteStoredRow = (shareId: string): boolean => {
    try {
      shareStore.deleteShares([shareId]);
    } catch (error) {
      bb.log.warn(`could not remove shared session ${shareId} from disk: ${String(error)}`);
      return false;
    }
    const entry = revokes.get(markerKey(shareId));
    if (entry) {
      entry.rowGone = true;
      finishRevoke(entry);
      capPassRevokes();
    }
    return true;
  };
  const retryDelay = () => Math.min(DELETE_RETRY_MAX_MS, DELETE_RETRY_FIRST_MS * 2 ** Math.max(0, revokeAttempt - 1));
  /** Any failure moves the whole queue to the next backoff step. */
  const revokeFailed = (): void => {
    // Several failures in one round count as one step.
    if (revokeTimer) return;
    revokeAttempt += 1;
    scheduleRevokes(retryDelay());
  };
  const saveRevoke = (entry: Revoke): Promise<boolean> => {
    if (entry.saved) return Promise.resolve(true);
    if (entry.saving) return entry.saving;
    const value = entry.shareId
      ? { revokedAt: entry.revokedAt, reviewRef: entry.reviewRef }
      : { queuedAt: entry.revokedAt };
    const saving = bb.storage.kv.set(entry.key, value).then(
      () => {
        entry.saved = true;
        entry.durable.resolve(true);
        return true;
      },
      (error: unknown) => {
        bb.log.warn(`could not save a revoke to disk; retrying: ${String(error)}`);
        // A send in flight can finish the entry only if the row is gone.
        // Otherwise nothing is saved, so warn now.
        if (!entry.sending || !entry.rowGone) entry.durable.resolve(false);
        revokeFailed();
        return false;
      },
    );
    entry.saving = saving;
    void saving.then(() => {
      if (entry.saving === saving) entry.saving = null;
    });
    return saving;
  };
  const sendPassRevoke = async (entry: Revoke): Promise<void> => {
    entry.sending = true;
    try {
      await bb.sdk.plugins.callRpc({
        pluginId: "pinpoint", method: "revokeGuestPass", input: { reviewRef: entry.reviewRef }, outputSchema: pinpointOkOutputSchema,
        // A hanging Pinpoint counts as a failure, so the revoke is retried.
        signal: AbortSignal.timeout(PASS_REVOKE_TIMEOUT_MS),
      });
      entry.sending = false;
      entry.passGone = true;
      entry.passRevoked.resolve(true);
      finishRevoke(entry);
      // The row delete and the marker write both failed. Warn at once; a
      // finished entry already resolved true, so this does not change it.
      if (!entry.saved && !entry.saving) entry.durable.resolve(false);
      // A slot is free. Send the next waiting revoke now.
      if ([...revokes.values()].some((other) => !other.passGone && !other.sending)) scheduleRevokes(0);
    } catch (error) {
      entry.sending = false;
      bb.log.warn(`could not revoke the Pinpoint guest pass; retrying: ${String(error)}`);
      entry.passRevoked.resolve(false);
      if (!entry.saved && !entry.saving) entry.durable.resolve(false);
      // Move to the back, so the next batch tries other entries first.
      if (revokes.get(entry.key) === entry) {
        revokes.delete(entry.key);
        revokes.set(entry.key, entry);
      }
      revokeFailed();
    }
  };
  const scheduleRevokes = (wait: number): void => {
    if (disposed) return;
    const at = Date.now() + wait;
    if (revokeTimer && revokeTimerAt <= at) return;
    if (revokeTimer) clearTimeout(revokeTimer);
    revokeTimerAt = at;
    revokeTimer = setTimeout(() => {
      revokeTimer = null;
      revokeTimerAt = Number.POSITIVE_INFINITY;
      void runRevokes();
    }, wait);
    revokeTimer.unref?.();
  };
  /**
   * Add a revoke and start its work at once. `rowGone` is true when the
   * stored row is already deleted. Returns null when nothing is left to do.
   */
  const queueRevoke = (shareId: string | null, reviewRef: string, rowGone: boolean): Revoke | null => {
    if (rowGone && !reviewRef) return null;
    const key = shareId ? markerKey(shareId) : `${PASS_REVOKE_PREFIX}${reviewRef}`;
    let entry = revokes.get(key);
    if (!entry) {
      entry = {
        key, shareId, reviewRef, revokedAt: Date.now(), saved: false, saving: null,
        rowGone, passGone: !reviewRef, sending: false, durable: Promise.withResolvers<boolean>(),
        passRevoked: Promise.withResolvers<boolean>(),
      };
      if (entry.passGone) entry.passRevoked.resolve(true);
      revokes.set(key, entry);
      capPassRevokes();
    }
    void saveRevoke(entry);
    if (!entry.rowGone) scheduleRevokes(retryDelay());
    if (!entry.passGone && !entry.sending && sendingCount() < MAX_PASS_REVOKES_IN_FLIGHT) void sendPassRevoke(entry);
    return entry;
  };
  const sendingCount = () => [...revokes.values()].filter((entry) => entry.sending).length;
  // Row entries are bounded by the stored rows. Entries with only a pass
  // left are capped here; a dropped pass still dies within its hour, and
  // guests never hold it.
  const capPassRevokes = (): void => {
    let passOnly = 0;
    for (const entry of revokes.values()) if (entry.rowGone) passOnly += 1;
    for (const entry of revokes.values()) {
      if (passOnly <= MAX_PENDING_PASS_REVOKES) return;
      if (!entry.rowGone || entry.sending) continue;
      bb.log.warn("dropped the oldest pending Pinpoint pass revoke; too many are pending");
      entry.passGone = true;
      entry.passRevoked.resolve(false);
      finishRevoke(entry);
      passOnly -= 1;
    }
  };
  /** Load revokes that the last runtime could not finish. */
  async function readMarkers(): Promise<boolean> {
    try {
      const keys = [
        ...await bb.storage.kv.list(REVOKE_MARKER_PREFIX),
        ...await bb.storage.kv.list(PASS_REVOKE_PREFIX),
      ];
      for (const key of keys) {
        if (revokes.has(key)) continue;
        const value = await bb.storage.kv.get<{ revokedAt?: unknown; queuedAt?: unknown; reviewRef?: unknown } | null>(key);
        const isShare = key.startsWith(REVOKE_MARKER_PREFIX);
        const stamp = isShare ? value?.revokedAt : value?.queuedAt;
        // A bad timestamp counts as new, so a pass revoke is kept for the full age.
        const revokedAt = typeof stamp === "number" && stamp <= Date.now() ? stamp : Date.now();
        const reviewRef = isShare
          ? (typeof value?.reviewRef === "string" ? value.reviewRef : "")
          : key.slice(PASS_REVOKE_PREFIX.length);
        revokes.set(key, {
          key, shareId: isShare ? key.slice(REVOKE_MARKER_PREFIX.length) : null, reviewRef, revokedAt,
          saved: true, saving: null, rowGone: !isShare, passGone: !reviewRef, sending: false,
          durable: Promise.withResolvers<boolean>(), passRevoked: Promise.withResolvers<boolean>(),
        });
      }
      markersRead = true;
      dropExpiredPassRevokes();
      capPassRevokes();
      return true;
    } catch (error) {
      bb.log.warn(`could not read revoke markers; stored shares stay closed until they are read: ${String(error)}`);
      return false;
    }
  }
  /** A pass revoke older than PASS_REVOKE_MAX_AGE_MS has nothing left to end. */
  const dropExpiredPassRevokes = (): void => {
    const now = Date.now();
    for (const entry of revokes.values()) {
      if (entry.passGone || entry.sending || now - entry.revokedAt < PASS_REVOKE_MAX_AGE_MS) continue;
      bb.log.warn("dropped an undelivered Pinpoint pass revoke; its pass has expired");
      entry.passGone = true;
      finishRevoke(entry);
    }
  };
  /** One pass over the queue: read markers, save markers, delete rows in one batch, send a batch of pass revokes. */
  async function runRevokes(): Promise<void> {
    if (disposed) return;
    if (!markersRead && !(await readMarkers())) {
      revokeFailed();
      return;
    }
    dropExpiredPassRevokes();
    const entries = [...revokes.values()];
    for (const entry of entries) if (!entry.saved) void saveRevoke(entry);
    const rows = entries.filter((entry) => !entry.rowGone);
    if (rows.length > 0) {
      try {
        shareStore.deleteShares(rows.map((entry) => entry.shareId!));
        for (const entry of rows) {
          entry.rowGone = true;
          finishRevoke(entry);
        }
        // Those entries may now wait for their pass only. Keep the cap.
        capPassRevokes();
      } catch (error) {
        bb.log.warn(`could not remove revoked shared sessions from disk; retrying: ${String(error)}`);
        revokeFailed();
      }
    }
    let slots = MAX_PASS_REVOKES_IN_FLIGHT - sendingCount();
    for (const entry of entries) {
      if (slots <= 0) break;
      if (entry.passGone || entry.sending || revokes.get(entry.key) !== entry) continue;
      slots -= 1;
      void sendPassRevoke(entry);
    }
    if (revokes.size === 0) revokeAttempt = 0;
  }
  // Finish revokes that a previous runtime could not complete. A restart
  // waits one retry step before it sends, so startup stays quick.
  await readMarkers();
  if (!markersRead || revokes.size > 0) scheduleRevokes(DELETE_RETRY_FIRST_MS);
  // Stored rows without the revoked ones. Use these for every read that can
  // show, restore, or reuse a share.
  const isRevoked = (shareId: string) => revokes.has(markerKey(shareId));
  const storedShare = (shareId: string) => {
    assertMarkersRead();
    const share = shareStore.get(shareId);
    return share && !isRevoked(share.id) ? share : null;
  };
  const storedShareByThread = (threadId: string) => {
    assertMarkersRead();
    const share = shareStore.getByThread(threadId);
    return share && !isRevoked(share.id) ? share : null;
  };
  const storedShares = () => {
    assertMarkersRead();
    return shareStore.list().filter((share) => !isRevoked(share.id));
  };
  /** The share for a thread. The live map first, so a failing data.db cannot block a stop. */
  const shareIdForThread = (threadId: string): string | null => {
    const live = shareIdByThread.get(threadId);
    if (live) return live;
    try {
      return storedShareByThread(threadId)?.id ?? null;
    } catch (error) {
      bb.log.warn(`could not read the stored share for thread ${threadId}: ${String(error)}`);
      return null;
    }
  };

  const settings = bb.settings.define({
    tunnelToken: {
      type: "string",
      label: "Cloudflare tunnel token",
      description: "For named tunnels only.",
      secret: true,
    },
    customHostname: {
      type: "string",
      label: "Custom tunnel hostname",
      description: "Public hostname for your named tunnel.",
      default: "",
    },
    cloudflaredPath: {
      type: "string",
      label: "cloudflared executable",
      description: "Executable name or full path.",
      default: "cloudflared",
    },
    tailscalePath: {
      type: "string",
      label: "tailscale executable",
      description: "Executable name or full path. Used for Tailscale Funnel and Serve.",
      default: "tailscale",
    },
    tailscaleServePort: {
      type: "string",
      label: "Tailnet (Serve) port",
      description: "HTTPS port on this Tailscale node for tailnet links. It must not serve anything else.",
      default: String(TAILSCALE_PORTS.serve),
    },
    tailscaleFunnelPort: {
      type: "string",
      label: "Funnel port",
      description: "HTTPS port on this Tailscale node for public Funnel links. Tailscale allows 443, 8443 or 10000 by default.",
      default: String(TAILSCALE_PORTS.funnel),
    },
    viewerPort: {
      type: "string",
      label: "Viewer port",
      description: "Local-only port the tunnel connects to.",
      default: "43127",
    },
  });

  const shares = new Map<string, ActiveShare>();
  const shareIdByThread = new Map<string, string>();
  const hostClient = bb.hosts.experimental_client({ contract: hostContract });
  let guestServer: GuestServerHandle | null = null;
  /** Background stops of tunnels and the guest server. Await before reuse. */
  let teardown: Promise<void> = Promise.resolve();
  const tunnelState: Record<TunnelMode, TunnelState> = {
    quick: { handle: null, ready: false, retryCount: 0 },
    custom: { handle: null, ready: false, retryCount: 0 },
    funnel: { handle: null, ready: false, retryCount: 0 },
    serve: { handle: null, ready: false, retryCount: 0 },
  };
  // Owner actions (start, revoke, rotate, restore) share one queue. Guest
  // requests use a queue per share, so a busy guest never delays a revoke.
  const serialize = createQueue();

  async function conversation(
    threadId: string,
    renderMessage: (messageId: string, markdown: string) => Promise<string>,
  ): Promise<{
    messages: GuestMessage[];
    maxSeq: number;
  }> {
    const timeline = await bb.sdk.threads.timeline({
      threadId,
      includeNestedRows: "false",
      segmentLimit: "100",
    });
    const messages = await Promise.all(
      timeline.rows
        .filter((row) => row.kind === "conversation")
        .map(async (row): Promise<GuestMessage> => ({
          id: row.id,
          role: row.role,
          text: row.text,
          html: await renderMessage(row.id, row.text),
          createdAt: row.createdAt,
        })),
    );
    return { messages, maxSeq: timeline.maxSeq };
  }

  /** BB's local ports: its loopback port, plus a loopback or BB Connect app URL's port. */
  function bbPorts(): Set<string> {
    const urls = [bb.server.loopbackBaseUrl, bb.server.experimental_appUrl].filter((value): value is string => Boolean(value));
    return new Set([effectivePort(new URL(bb.server.loopbackBaseUrl)), ...bbLocalPorts(urls)]);
  }

  function assertGuestPreviewTarget(target: URL, viewerOrigin?: string): void {
    const servers = [bb.server.loopbackBaseUrl, viewerOrigin, bb.server.experimental_appUrl]
      .filter((origin): origin is string => Boolean(origin))
      .map((origin) => new URL(origin));
    // DNS cannot change a port, so no target may use one of BB's local ports.
    // The host worker checks the resolved address again when it connects.
    if (servers.some((server) => sameServer(target, server)) || bbPorts().has(effectivePort(hostFetchUrl(target)))) {
      throw new Error("The BB server cannot be a shared preview target.");
    }
  }

  async function proxyPinpointRequest(
    approvedTargetUrl: string,
    hostId: string,
    request: GuestProxyRequest,
    review: GuestPassReview,
  ): Promise<GuestProxyResponse> {
    const signal = AbortSignal.timeout(15_000);
    // Every Pinpoint guest call carries this review's pass. The preview calls
    // name their page in `targetUrl` only; Pinpoint's schemas are strict.
    const passScope = (pass: string) => ({ threadId: review.threadId, reviewRef: review.reviewRef, pass });
    const scope = (pass: string, url: string) => ({ ...passScope(pass), url });
    if (request.route === "pinpoint-controller.js") {
      const controller = await review.withPass((pass) => bb.sdk.plugins.callRpc({
        pluginId: "pinpoint", method: "publicReviewController", input: scope(pass, approvedTargetUrl),
        outputSchema: pinpointPublicReviewControllerOutputSchema, signal,
      }));
      return { status: 200, contentType: "text/javascript; charset=utf-8", body: Buffer.from(controller.script, "utf8") };
    }
    if (request.route === "pinpoint-styles.css") {
      const styles = await review.withPass((pass) => bb.sdk.plugins.callRpc({
        pluginId: "pinpoint", method: "publicReviewStyles", input: scope(pass, approvedTargetUrl),
        outputSchema: pinpointPublicReviewStylesOutputSchema, signal,
      }));
      return { status: 200, contentType: "text/css; charset=utf-8", body: Buffer.from(styles.css, "utf8") };
    }
    if (!request.targetUrl) throw new Error("Pinpoint preview request is missing its target URL.");
    let target = approvedNavigationUrl(approvedTargetUrl, request.targetUrl);
    assertGuestPreviewTarget(target, request.publicOrigin);
    let status = 200;
    let contentType: string;
    let body: Buffer;
    if (request.route === "picker-lib.js") {
      const pickerTarget = target.href;
      const prepared = await review.withPass((pass) => bb.sdk.plugins.callRpc({
        pluginId: "pinpoint", method: "prepareGuestPickerLibrary", signal,
        input: { ...passScope(pass), isolationVersion: 1, targetUrl: pickerTarget, proxyBase: request.publicProxyBase },
        outputSchema: preparedPreviewSchema,
      }));
      return { status: 200, isolationVersion: prepared.isolationVersion, headers: prepared.headers, contentType: prepared.contentType, body: Buffer.from(prepared.bodyBase64, "base64") };
    } else {
      let fetched: {
        status: number; contentType: string; location: string | null;
        bodyBase64: string; continuationToken: string | null;
      } | undefined;
      for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
        assertGuestPreviewTarget(target, request.publicOrigin);
        fetched = await retryPreviewHostBusy(() => hostClient.call("fetch", {
          url: hostFetchUrl(target).href,
          refusedPorts: [...bbPorts()].map(Number),
        }, { hostId, signal, timeoutMs: 15_000 }));
        if (fetched.status < 300 || fetched.status >= 400 || !fetched.location) break;
        if (fetched.continuationToken) await hostClient.call("discardResponse", { continuationToken: fetched.continuationToken }, { hostId, signal });
        if (redirectCount === 5) throw new Error("Pinpoint preview exceeded five redirects.");
        target = approvedNavigationUrl(approvedTargetUrl, new URL(fetched.location, target).href);
      }
      if (!fetched) throw new Error("Pinpoint preview fetch did not run.");
      const chunks = [Buffer.from(fetched.bodyBase64, "base64")];
      let bytes = chunks[0]!.length;
      let continuationToken = fetched.continuationToken;
      try {
        while (continuationToken) {
          if (bytes > PREVIEW_MAX_BYTES) throw new Error("Preview resource exceeds 32 MiB.");
          const chunk = await hostClient.call("fetchChunk", { continuationToken }, { hostId, signal });
          continuationToken = chunk.continuationToken;
          const decoded = Buffer.from(chunk.bodyBase64, "base64");
          bytes += decoded.length;
          chunks.push(decoded);
        }
        if (bytes > PREVIEW_MAX_BYTES) throw new Error("Preview resource exceeds 32 MiB.");
      } finally {
        if (continuationToken) void hostClient.call("discardResponse", { continuationToken }, { hostId, timeoutMs: 1_000 }).catch(() => undefined);
      }
      body = Buffer.concat(chunks, bytes);
      status = fetched.status;
      contentType = fetched.contentType;
    }
    const proxyTarget = target.href;
    const bodyBase64 = body.toString("base64");
    const prepared = await review.withPass((pass) => bb.sdk.plugins.callRpc({
      pluginId: "pinpoint", method: "prepareGuestProxy", signal,
      input: { ...passScope(pass), isolationVersion: 1, targetUrl: proxyTarget, proxyBase: request.publicProxyBase, contentType, bodyBase64 },
      outputSchema: preparedPreviewSchema,
    }));
    return { status, isolationVersion: prepared.isolationVersion, headers: prepared.headers, contentType: prepared.contentType, body: Buffer.from(prepared.bodyBase64, "base64") };
  }

  async function ensureGuestServer(port: number): Promise<GuestServerHandle> {
    if (guestServer) return guestServer;
    guestServer = await createGuestServer({
      port,
      log: (message) => bb.log.warn(message),
      store: shareStore,
      onLockout: (shareId, lockedUntil) => {
        const share = shares.get(shareId);
        if (!share) return;
        share.status.lockedUntil = lockedUntil;
        // Lockout stops guessing only. Guests already signed in keep access.
        bb.log.warn(`shared session ${shareId} locked after repeated wrong access codes`);
        bb.realtime.publish("session-share", {
          shareId,
          threadId: share.status.threadId,
          state: "locked",
        });
      },
      onAudit: (shareId, entry) => {
        const threadId = shares.get(shareId)?.status.threadId;
        if (!threadId) return;
        writeAudit(shareId, threadId, entry.event, entry);
        if (entry.event === "joined") {
          bb.realtime.publish("session-share", { shareId, threadId, state: "guest-joined" });
        }
      },
    });
    return guestServer;
  }

  function markTunnelReady(mode: TunnelMode): void {
    const state = tunnelState[mode];
    state.ready = true;
    state.retryCount = 0;
    for (const share of shares.values()) {
      if (share.status.tunnelMode !== mode || share.status.ready) continue;
      share.status.ready = true;
      bb.realtime.publish("session-share", {
        shareId: share.status.id,
        threadId: share.status.threadId,
        state: "ready",
      });
    }
  }

  /** Start the tunnel for one way in. Each way in points at its own listener. */
  async function ensureTunnel(
    mode: TunnelMode,
    configuration: TunnelConfiguration,
    server: GuestServerHandle,
    signal?: AbortSignal,
  ): Promise<TunnelHandle> {
    const state = tunnelState[mode];
    if (state.handle) return state.handle;
    const target = await server.openWayIn(mode);
    if (!target) throw new Error(`The ${mode} way in is not available on this platform.`);
    // The caller closes the listener. Open no tunnel for a cancelled start.
    if (signal?.aborted) throw new Error(START_CANCELLED);
    const tailscalePort = mode === "funnel" || mode === "serve" ? configuration.tailscalePorts[mode] : null;
    if ((mode === "funnel" || mode === "serve") && tailscalePort === null) {
      throw new Error(`The ${mode === "serve" ? "Tailnet" : "Funnel"} port must be an integer between 1 and 65535.`);
    }
    const tunnel = mode === "funnel" || mode === "serve"
      ? await startTailscaleWayIn({ tailscalePath: configuration.tailscalePath, wayIn: mode, port: tailscalePort!, target, signal })
      : await startCloudflareTunnel({
          cloudflaredPath: configuration.cloudflaredPath,
          localUrl: target,
          mode,
          ...(mode === "custom"
            ? {
                customHostname: configuration.customHostname,
                tunnelToken: configuration.tunnelToken,
              }
            : {}),
          log: (message) => bb.log.info(`[cloudflared:${mode}] ${message}`),
        });
    state.handle = tunnel;
    // Tailscale handlers live in tailscaled. There is nothing to recover.
    if (mode === "funnel" || mode === "serve") {
      void tunnel.reachable.then(() => {
        if (state.handle === tunnel) markTunnelReady(mode);
      });
      return tunnel;
    }
    void tunnel.reachable.then(
      () => {
        if (state.handle === tunnel) markTunnelReady(mode);
      },
      (error) => {
        bb.log.warn(`${mode} tunnel URL is unavailable: ${String(error)}`);
        void serialize(() =>
          mode === "quick"
            ? recoverQuickTunnel(tunnel)
            : recoverCustomTunnel(tunnel),
        );
      },
    );
    void tunnel.closed.then(() => {
      void serialize(() =>
        mode === "quick"
          ? recoverQuickTunnel(tunnel)
          : recoverCustomTunnel(tunnel),
      );
    });
    return tunnel;
  }

  async function recoverQuickTunnel(failed: TunnelHandle): Promise<void> {
    const state = tunnelState.quick;
    if (state.handle !== failed) return;
    state.handle = null;
    state.ready = false;
    await failed.stop().catch(() => undefined);
    const quickShares = Array.from(shares.values()).filter(
      (share) => share.status.tunnelMode === "quick",
    );
    if (quickShares.length === 0 || !guestServer) return;
    if (state.retryCount >= 3) {
      bb.log.warn("Quick Tunnel DNS failed after three automatic retries.");
      return;
    }
    state.retryCount += 1;
    const replacement = await ensureTunnel(
      "quick",
      normalizeTunnelConfiguration(await settings.get()),
      guestServer,
    );
    for (const share of quickShares) {
      share.status.publicUrl = `${replacement.publicUrl}${sharePath(share.status.id)}`;
      // Links sent before this point name the old address.
      share.status.addressChanged = true;
      shareStore.updatePublicUrl(share.status.id, share.status.publicUrl);
      share.status.ready = false;
      bb.realtime.publish("session-share", {
        shareId: share.status.id,
        threadId: share.status.threadId,
        state: "preparing",
      });
    }
  }

  async function recoverCustomTunnel(failed: TunnelHandle): Promise<void> {
    const state = tunnelState.custom;
    if (state.handle !== failed) return;
    state.handle = null;
    state.ready = false;
    await failed.stop().catch(() => undefined);
    const customShares = Array.from(shares.values()).filter(
      (share) => share.status.tunnelMode === "custom",
    );
    for (const share of customShares) {
      share.status.ready = false;
      bb.realtime.publish("session-share", {
        shareId: share.status.id,
        threadId: share.status.threadId,
        state: "preparing",
      });
    }
    if (customShares.length === 0 || !guestServer) return;
    const tunnelConfiguration = normalizeTunnelConfiguration(
      await settings.get(),
    );
    const { customHostname, tunnelToken } = tunnelConfiguration;
    if (!customHostname || !tunnelToken) {
      await stopUnusedInfrastructure("custom");
      return;
    }
    while (state.retryCount < 3 && !state.handle) {
      state.retryCount += 1;
      try {
        await ensureTunnel(
          "custom",
          tunnelConfiguration,
          guestServer,
        );
      } catch (error) {
        bb.log.warn(`could not restart custom tunnel: ${String(error)}`);
        await delay(1_000, undefined, { ref: false });
      }
    }
    if (!state.handle) {
      bb.log.warn("Custom tunnel failed after three automatic retries.");
    }
  }

  /**
   * Drop the handles no live share uses, at once, then stop them. Callers that
   * do not wait still see the handles gone; `teardown` tracks the slow part.
   */
  function stopUnusedInfrastructure(mode: TunnelMode): Promise<string | null> {
    const stops: Promise<unknown>[] = [];
    let problem: string | null = null;
    const modeStillUsed = Array.from(shares.values()).some(
      (share) => share.status.tunnelMode === mode,
    );
    // No live share means no tunnel and no guest server.
    if (!modeStillUsed) {
      const state = tunnelState[mode];
      const tunnel = state.handle;
      state.handle = null;
      state.ready = false;
      state.retryCount = 0;
      if (tunnel) {
        stops.push(tunnel.stop().catch((error) => {
          problem = error instanceof Error ? error.message : String(error);
          bb.log.warn(`could not stop ${mode} tunnel: ${problem}`);
        }));
      }
      // Its listener closes with its last share.
      if (guestServer && shares.size > 0) {
        stops.push(guestServer.closeWayIn(mode).catch((error) =>
          bb.log.warn(`could not close the ${mode} listener: ${String(error)}`),
        ));
      }
    }
    if (shares.size === 0 && guestServer) {
      const server = guestServer;
      guestServer = null;
      stops.push(server.close().catch((error) =>
        bb.log.warn(`could not stop guest server: ${String(error)}`),
      ));
    }
    const done = Promise.all(stops).then(() => problem);
    teardown = Promise.all([teardown, done]).then(() => undefined);
    return done;
  }

  /**
   * Revoke a share. It cuts access at once, then deletes the stored row and
   * queues what is left (row delete, Pinpoint pass revoke) in `revokes`.
   * Dropping the unused tunnel and server handles runs in queue order, so it
   * cannot race a start for the port; the slow stop itself is tracked by
   * `teardown`.
   */
  function stopShare(shareId: string, reason: string): StopResult {
    const current = shares.get(shareId);
    let persisted: PersistentShare | null = null;
    try {
      persisted = storedShare(shareId);
    } catch (error) {
      // A live share still closes. Its row delete is retried below.
      bb.log.warn(`could not read shared session ${shareId}: ${String(error)}`);
    }
    if (!current && !persisted) return { state: "not-found" };
    const threadId = current?.status.threadId ?? persisted!.threadId;
    // A restore in progress may have registered the share already.
    guestServer?.removeShare(shareId);
    if (current) {
      shares.delete(shareId);
      clearTimeout(current.expiryTimer ?? undefined);
      current.endGuestActions();
    }
    if (shareIdByThread.get(threadId) === shareId) {
      shareIdByThread.delete(threadId);
    }
    // Access is closed above. A failed delete must not skip the teardown.
    const rowGone = deleteStoredRow(shareId);
    // Only review shares hold a Pinpoint pass.
    // `||`, not `??`: an older row stores "" for its reviewRef.
    const reviewRef = (current?.status.previewUrl ?? persisted?.previewUrl)
      ? persisted?.reviewRef || current?.reviewRef || ""
      : "";
    const entry = queueRevoke(shareId, reviewRef, rowGone);
    bb.log.info(`stopped shared session ${shareId}: ${reason}`);
    writeAudit(shareId, threadId, reason.startsWith("expired") ? "share_expired" : "share_stopped", { reason });
    pruneAudit();
    bb.realtime.publish("session-share", {
      shareId,
      threadId,
      state: "stopped",
    });
    let wayInClosed: Promise<string | null> | undefined;
    if (current) {
      const mode = current.status.tunnelMode;
      // Drop the handles in queue order, but do not hold the queue while they
      // stop. A later start awaits `teardown` before it reuses the port.
      wayInClosed = new Promise((resolve) => {
        void serialize(async () => {
          resolve(stopUnusedInfrastructure(mode));
        }).catch(() => resolve("The way in did not close."));
      });
      // A way in that stays open, such as Funnel, is in the activity log.
      void wayInClosed.then((problem) => {
        if (problem) writeAudit(shareId, threadId, "stop_failed", { reason: problem });
      });
    }
    return {
      state: rowGone ? "stopped" : "stopped-unsaved",
      ...(entry ? { durable: entry.durable.promise, passRevoked: entry.passRevoked.promise } : {}),
      ...(wayInClosed ? { wayInClosed } : {}),
    };
  }

  /**
   * Owner-facing revoke. Access closes before this waits. It then waits
   * briefly for the revoke to reach disk, and warns when it is not durable.
   */
  async function revokeShare(shareId: string, reason: string): Promise<{ stopped: boolean; warning?: string }> {
    // The wait limit counts from here, so the synchronous stop is inside it.
    const deadline = Date.now() + REVOKE_SAVE_WAIT_MS;
    const tunnelMode = shares.get(shareId)?.status.tunnelMode;
    const { state, durable, passRevoked, wayInClosed } = stopShare(shareId, reason);
    if (state === "not-found") return { stopped: false };
    // A Tailscale handler outlives this plugin. Report a stop only once it is gone.
    const wayInWarning = async (): Promise<string | null> => {
      if (!wayInClosed || (tunnelMode !== "funnel" && tunnelMode !== "serve")) return null;
      const problem = await Promise.race([
        wayInClosed,
        delay(TAILSCALE_STOP_WAIT_MS, WAY_IN_STOP_UNCONFIRMED, { ref: false }),
      ]);
      return problem ? `Guests lost access, but ${problem}` : null;
    };
    const saveWarning = async (): Promise<string | null> => {
      if (!durable) return null;
      const saved = await beforeDeadline(durable, deadline);
      // Only a stored row can bring access back. A pass alone just runs out.
      if (!saved) return state === "stopped-unsaved" ? REVOKE_NOT_SAVED_WARNING : PASS_REVOKE_NOT_SAVED_WARNING;
      // Pinpoint checks the pass inside each write. Once it confirms the
      // revoke, nothing a guest sent before the stop can still be stored.
      return await beforeDeadline(passRevoked!, deadline) ? null : PASS_NOT_CONFIRMED_WARNING;
    };
    // The owner sees every warning, not just the first.
    const warnings = (await Promise.all([wayInWarning(), saveWarning()])).filter((warning) => warning !== null);
    return warnings.length ? { stopped: true, warning: warnings.join(" ") } : { stopped: true };
  }

  /** The value of `promise`, or false when it does not settle by `deadline`. */
  async function beforeDeadline(promise: Promise<boolean>, deadline: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Append an audit row. A failed write is logged; it never blocks the action. */
  function writeAudit(
    shareId: string,
    threadId: string,
    event: AuditEvent,
    detail: { guestId?: string | null; guestName?: string | null; reason?: string } = {},
  ): void {
    try {
      shareStore.appendAudit({
        at: Date.now(), shareId, threadId, event,
        guestId: detail.guestId ?? null, guestName: detail.guestName ?? null, reason: detail.reason ?? "",
      });
    } catch (error) {
      bb.log.warn(`could not write a Session Share audit row: ${String(error)}`);
    }
  }

  function pruneAudit(): void {
    try {
      shareStore.pruneAudit();
    } catch (error) {
      bb.log.warn(`could not prune the Session Share audit log: ${String(error)}`);
    }
  }

  function armExpiry(shareId: string, expiresAt: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      // A timer callback must never throw.
      try {
        const share = shares.get(shareId);
        if (!share) return;
        if (Date.now() < expiresAt) {
          share.expiryTimer = armExpiry(shareId, expiresAt);
        } else {
          stopShare(shareId, "expired");
        }
      } catch (error) {
        bb.log.warn(`could not expire shared session ${shareId}: ${String(error)}`);
      }
    }, Math.min(2_147_483_647, Math.max(1, expiresAt - Date.now())));
    timer.unref?.();
    return timer;
  }

  function persistentShareStatus(share: PersistentShare): ShareStatus {
    const active = shares.get(share.id)?.status;
    if (active) return active;
    return {
      id: share.id,
      threadId: share.threadId,
      title: share.title,
      mode: share.mode,
      tunnelMode: share.tunnelMode,
      publicUrl: share.publicUrl,
      localUrl: "",
      access: share.accessCredentials ? "password" : "invite",
      previewUrl: share.previewUrl,
      ready: false,
      startedAt: share.startedAt,
      expiresAt: share.expiresAt,
      lockedUntil: null,
    };
  }

  function persistentShareIsCurrent(share: PersistentShare): boolean {
    return share.expiresAt === null || share.expiresAt > Date.now();
  }

  function currentThreadShare(threadId: string): ShareStatus | null {
    const persistedShare = storedShareByThread(threadId);
    return persistedShare && persistentShareIsCurrent(persistedShare)
      ? persistentShareStatus(persistedShare)
      : null;
  }

  function listKnownShares(): ShareStatus[] {
    return storedShares()
      .filter(persistentShareIsCurrent)
      .map(persistentShareStatus);
  }

  async function startShare(
    input: {
      threadId: string;
      durationMinutes: number;
      mode: ShareMode;
      tunnelMode: TunnelMode;
    },
    restored?: PersistentShare,
    /** Aborts a new start. It is checked after every await, before anything is kept. */
    signal?: AbortSignal,
  ): Promise<ShareStatus> {
    if (restored && shares.has(restored.id)) {
      return shares.get(restored.id)!.status;
    }
    // A cancelled replacement leaves the current share exactly as it was.
    if (signal?.aborted) throw new Error(START_CANCELLED);
    if (!restored) {
      const previousShare = shareStore.getByThread(input.threadId);
      // A revoked row still holds the thread's slot on disk until it is gone.
      const removed = !previousShare
        || (isRevoked(previousShare.id)
          ? deleteStoredRow(previousShare.id)
          : stopShare(previousShare.id, "replaced for thread").state !== "stopped-unsaved");
      if (!removed) {
        throw new Error("The previous share for this thread is still being removed. Try again shortly.");
      }
    }
    // A revoke may land during any await of a restore. Check the stored row
    // before each step that opens something, and again before saving.
    // A cancelled start checks the same points. The catch below tears down
    // whatever an await had opened.
    const assertStillStored = () => {
      if (signal?.aborted) throw new Error(START_CANCELLED);
      if (restored && !storedShare(restored.id)) {
        throw new Error("This shared session was revoked while it was restoring.");
      }
    };

    // One admission limit for new and restored shares.
    if (shares.size >= MAX_LIVE_SHARES) {
      throw new Error(`Stop a shared session first. At most ${MAX_LIVE_SHARES} can be live.`);
    }
    assertStillStored();
    const configuration = await settings.get();
    assertStillStored();
    const port = parsePort(configuration.viewerPort);
    const tunnelConfiguration = normalizeTunnelConfiguration(configuration);
    const { customHostname, tunnelToken } = tunnelConfiguration;
    if (input.tunnelMode === "custom" && (!customHostname || !tunnelToken)) {
      throw new Error(
        "Custom sharing requires customHostname and tunnelToken in the Session Share plugin settings.",
      );
    }

    let previewUrl: string | null = restored?.previewUrl ?? null;
    if (!restored && input.mode === "review") {
      const target = await bb.sdk.plugins.callRpc({
        pluginId: "pinpoint",
        method: "liveTarget",
        input: { threadId: input.threadId },
        outputSchema: pinpointLiveTargetOutputSchema,
      });
      previewUrl = target.url;
      if (!previewUrl) {
        throw new Error(
          "Open the live site in this thread's Pinpoint panel before creating a Review link.",
        );
      }
    }
    if (previewUrl) assertGuestPreviewTarget(approvedNavigationUrl(previewUrl, previewUrl));
    const thread = await bb.sdk.threads.get({ threadId: input.threadId });
    const environment = thread.environmentId
      ? await bb.sdk.environments.get({ environmentId: thread.environmentId })
      : null;
    const hostId = environment?.hostId ?? null;
    if (previewUrl && !hostId) {
      throw new Error("The Pinpoint target thread has no connected environment host.");
    }
    assertStillStored();
    // A stopped server may still hold the viewer port.
    await teardown;
    assertStillStored();
    const server = await ensureGuestServer(port);
    let shareAdded = false;
    const shareId =
      restored?.id ?? `share_${randomBytes(18).toString("base64url")}`;
    // A new share always starts a new Pinpoint review, so no old pass applies to it.
    const reviewRef = previewUrl
      ? restored?.reviewRef || `review_${randomBytes(32).toString("hex")}`
      : "";
    try {
      assertStillStored();
      const tunnel = await ensureTunnel(
        input.tunnelMode,
        tunnelConfiguration,
        server,
        signal,
      );
      assertStillStored();

      const startedAt = restored?.startedAt ?? Date.now();
      const expiresAt = restored
        ? restored.expiresAt
        : input.durationMinutes === 0
          ? null
          : startedAt + input.durationMinutes * 60_000;
      // New shares use invite links only. An old restored share keeps its
      // stored code hash until v1.0.0. Its code is never shown again.
      const accessCredentials = restored?.accessCredentials ?? null;
      const path = sharePath(shareId);
      const status: ShareStatus = {
        id: shareId,
        threadId: input.threadId,
        title: threadTitle(thread),
        mode: input.mode,
        tunnelMode: input.tunnelMode,
        publicUrl: `${tunnel.publicUrl}${path}`,
        localUrl: `${server.localUrl}${path}`,
        access: accessCredentials ? "password" : "invite",
        previewUrl,
        ready: tunnelState[input.tunnelMode].ready,
        startedAt,
        expiresAt,
        lockedUntil: null,
        // A restart gave this quick share a new address. Old links fail.
        ...(restored && restored.publicUrl !== `${tunnel.publicUrl}${path}` ? { addressChanged: true } : {}),
      };
      const serializeGuest = createQueue();
      // The owner's Pinpoint panel position. Every guest follows it until the
      // guest moves on its own. Guests never move the owner or each other.
      let ownerNavigation: GuestNavigation | null = previewUrl
        ? { url: previewUrl, revision: 0 }
        : null;
      // One counter for owner and guest moves, so the newest move wins.
      let navigationRevision = 0;
      // Each guest session's own position. Rotate, revoke and expiry start a
      // new epoch and clear every position. A lockout does not: it stops
      // guessing only.
      const guestNavigation = new Map<string, GuestNavigation>();
      let guestEpoch = 0;
      const navigationFor = (participantRef: string): GuestNavigation | null => {
        if (!ownerNavigation) return null;
        const own = guestNavigation.get(participantRef);
        return own && own.revision > ownerNavigation.revision ? own : ownerNavigation;
      };
      // Pinpoint's pass for this review. It stays on this server; guests never see it.
      let guestPass: { pass: string; expiresAt: number } | null = null;
      let passRequest: Promise<string> | null = null;
      // A forced renewal bumps this, so an older issue in flight cannot set
      // a pass that the renewal is about to replace.
      let passGeneration = 0;
      // True once the share is in `shares`. A stop removes it from there.
      let registered = false;
      const issuePass = async (): Promise<string> => {
        // After a stop, no new pass. The revoke's drop age relies on this.
        // Before registration, a stop shows only as a deleted stored row.
        if (registered) assertReviewActive();
        else assertStillStored();
        const generation = passGeneration;
        const issued = await bb.sdk.plugins.callRpc({
          pluginId: "pinpoint", method: "issueGuestPass",
          input: { threadId: input.threadId, previewOrigin: new URL(previewUrl!).origin, reviewRef, deadline: Date.now() + PASS_ISSUE_DEADLINE_MS },
          outputSchema: pinpointGuestPassOutputSchema,
          signal: AbortSignal.timeout(PASS_ISSUE_DEADLINE_MS),
        });
        if (issued.reviewRef !== reviewRef) throw new Error("Pinpoint issued a pass for another review.");
        // An older issue that lands late may be the pass Pinpoint now holds.
        // Then the cache is unsure, so the next call gets a new pass.
        guestPass = generation === passGeneration ? { pass: issued.pass, expiresAt: issued.expiresAt } : null;
        return issued.pass;
      };
      const trackPass = (request: Promise<string>): Promise<string> => {
        const tracked: Promise<string> = request.finally(() => {
          if (passRequest === tracked) passRequest = null;
        });
        passRequest = tracked;
        return tracked;
      };
      const currentPass = (): Promise<string> => {
        if (guestPass && guestPass.expiresAt - Date.now() > GUEST_PASS_RENEW_MS) return Promise.resolve(guestPass.pass);
        return passRequest ?? trackPass(issuePass());
      };
      // Pinpoint replaces the pass on issue, and every older pass dies at
      // once. Issues can land in either order. `issuePass` clears the cache
      // when an older issue lands late, so the next call gets a new pass.
      const renewPass = async (): Promise<boolean> => {
        if (!previewUrl) return true;
        passGeneration += 1;
        guestPass = null;
        try {
          await trackPass(issuePass());
          return true;
        } catch (error) {
          bb.log.warn(`could not renew the Pinpoint guest pass for shared session ${shareId}: ${String(error)}`);
          return false;
        }
      };
      // A guest call is allowed while its session holds and no rotate, lock
      // or revoke started a new guest epoch since the call arrived.
      const guestAllowed = (stillAllowed: StillAllowed): StillAllowed => {
        const epoch = guestEpoch;
        return () => epoch === guestEpoch && stillAllowed();
      };
      // Throws when the share or the guest's access ended. Run it after every
      // await that gets a pass and right before every Pinpoint write.
      const assertGuestAllowed = (allowed: StillAllowed) => {
        assertReviewActive();
        if (!allowed()) throw new GuestAccessEndedError();
      };
      // Pinpoint refused `refused`. Drop it from the cache, so the next pass
      // is a new one. Calls refused together share one new issue.
      const passAfterRefusal = (refused: string): Promise<string> => {
        if (guestPass?.pass === refused) guestPass = null;
        return currentPass();
      };
      // Pinpoint replaces the pass on renewal and the old one dies at once.
      // A call that raced a renewal retries once with a newer pass.
      const withPass = async <T>(call: (pass: string) => Promise<T>, allowed: StillAllowed, used?: string): Promise<T> => {
        assertGuestAllowed(allowed);
        const pass = used ?? await currentPass();
        assertGuestAllowed(allowed);
        try {
          return await call(pass);
        } catch (error) {
          if (!isForbidden(error)) throw error;
          assertGuestAllowed(allowed);
          const fresh = await passAfterRefusal(pass);
          if (fresh === pass) throw error;
          // A rotate or revoke may land while the pass renews.
          assertGuestAllowed(allowed);
          return call(fresh);
        }
      };
      // Preview errors belong to one guest session in one epoch, like positions.
      const proxyErrors = new Map<string, { message: string; expiresAt: number }>();
      const renderedMessageCache = new Map<
        string,
        { markdown: string; html: string }
      >();
      const renderMessage = async (
        messageId: string,
        markdown: string,
      ): Promise<string> => {
        const cached = renderedMessageCache.get(messageId);
        if (cached?.markdown === markdown) return cached.html;
        const html = renderSharedMarkdown(markdown);
        renderedMessageCache.set(messageId, { markdown, html });
        if (renderedMessageCache.size > 200) {
          renderedMessageCache.delete(renderedMessageCache.keys().next().value!);
        }
        return html;
      };
      const syncOwnerNavigation = async (): Promise<void> => {
        if (!previewUrl) return;
        try {
          const liveTarget = await bb.sdk.plugins.callRpc({
            pluginId: "pinpoint",
            method: "liveTarget",
            input: { threadId: input.threadId },
            outputSchema: pinpointLiveTargetOutputSchema,
          });
          if (!liveTarget.url) return;
          const target = approvedNavigationUrl(previewUrl, liveTarget.url);
          if (ownerNavigation?.url === target.href) return;
          navigationRevision += 1;
          ownerNavigation = { url: target.href, revision: navigationRevision };
        } catch (error) {
          bb.log.debug(`could not synchronize owner navigation: ${String(error)}`);
        }
      };
      const assertReviewActive = () => {
        if (!shares.has(shareId) || (status.expiresAt !== null && status.expiresAt <= Date.now())) throw new Error("This shared review is no longer active.");
      };
      const guestScope = async (participantRef: string, allowed: StillAllowed) => {
        const navigation = navigationFor(participantRef);
        if (!previewUrl || !navigation) throw new Error("This share has no live Pinpoint capture.");
        assertGuestAllowed(allowed);
        const pass = await currentPass();
        // A revoke or rotate may land while the pass renews.
        assertGuestAllowed(allowed);
        const url = new URL(navigation.url);
        url.hash = "";
        return { isolationVersion: 1 as const, threadId: input.threadId, url: url.href, reviewRef, participantRef, pass };
      };
      const loadGuestRows = async (participantRef: string, allowed: StillAllowed) => {
        if (!previewUrl) return [];
        const scope = await guestScope(participantRef, allowed);
        // A preview asset fetch may renew the pass while this read waits.
        const result = await withPass((pass) => bb.sdk.plugins.callRpc({
          pluginId: "pinpoint", method: "listGuest", input: { ...scope, pass }, outputSchema: guestListOutputSchema,
        }), allowed, scope.pass);
        return result.rows.filter((row) => {
          if (!row.annotation.url) return false;
          let page: URL;
          try { page = new URL(row.annotation.url); } catch { return false; }
          page.hash = "";
          if (page.href !== scope.url) return false;
          row.guestCanDelete = row.guestCanDelete && row.authoredByGuest && row.guestPending;
          return true;
        });
      };
      if (previewUrl && !restored) {
        // A new review gets its pass now, so a refused preview fails here, not for guests.
        await currentPass();
        assertStillStored();
      }

      await server.addShare({
        id: shareId,
        wayIn: input.tunnelMode,
        publicHost: () => new URL(status.publicUrl).host,
        accessCredentials,
        expiresAt,
        reviewEnabled: input.mode === "review",
        previewUrl,
        bindGuestRequest: guestAllowed,
        getState(participantRef, stillAllowed) {
          const allowed = guestAllowed(stillAllowed);
          return serializeGuest(async () => {
            await syncOwnerNavigation();
            const [latestThread, pinpointRows, conversationState] = await Promise.all([
              bb.sdk.threads.get({ threadId: input.threadId }),
              loadGuestRows(participantRef, allowed),
              previewUrl
                ? Promise.resolve({ messages: [], maxSeq: 0 })
                : conversation(input.threadId, renderMessage),
            ]);
            const {
              accessCode: _accessCode,
              localUrl: _localUrl,
              lockedUntil: _lockedUntil,
              ...publicShare
            } = status;
            const ownError = proxyErrors.get(participantRef);
            if (ownError && ownError.expiresAt > 0 && Date.now() >= ownError.expiresAt) {
              proxyErrors.delete(participantRef);
            }
            return {
              share: publicShare,
              thread: { status: latestThread.status },
              ...conversationState,
              pinpointRows,
              navigation: (() => { const own = navigationFor(participantRef); return own ? { ...own } : null; })(),
              proxyError: proxyErrors.get(participantRef)?.message ?? null,
            };
          });
        },
        navigate(url, participantRef, stillAllowed) {
          // A move belongs to the epoch it arrived in. The guest server binds
          // the request before it reads the body; this binds direct calls.
          const allowed = guestAllowed(stillAllowed);
          return serializeGuest(async () => {
            if (!shares.has(shareId)) {
              throw new Error("This shared review is no longer active.");
            }
            const current = navigationFor(participantRef);
            if (!previewUrl || !current) {
              throw new Error("This share has no live Pinpoint capture.");
            }
            const target = approvedNavigationUrl(previewUrl, url);
            // The wait in the queue may outlast the guest's access.
            if (!allowed()) throw new GuestAccessEndedError();
            if (current.url === target.href) return current;
            proxyErrors.delete(participantRef);
            navigationRevision += 1;
            const next = { url: target.href, revision: navigationRevision };
            // Only this guest's own position changes.
            guestNavigation.delete(participantRef);
            guestNavigation.set(participantRef, next);
            if (guestNavigation.size > MAX_GUEST_POSITIONS) {
              guestNavigation.delete(guestNavigation.keys().next().value!);
            }
            return next;
          });
        },
        loadScreenshot({ id, kind }, participantRef, stillAllowed) {
          const allowed = guestAllowed(stillAllowed);
          return serializeGuest(async () => {
            if (!(await loadGuestRows(participantRef, allowed)).some((row) => row.annotation.id === id)) {
              throw Object.assign(new Error("This Pinpoint screenshot does not belong to the shared review page."), { code: "forbidden" });
            }
            const scope = await guestScope(participantRef, allowed);
            return (
              await withPass((pass) => bb.sdk.plugins.callRpc({
                pluginId: "pinpoint",
                method: "screenshotGuest",
                input: { ...scope, pass, id, kind },
                outputSchema: pinpointScreenshotOutputSchema,
              }), allowed, scope.pass)
            ).shot;
          });
        },
        submitFeedback(feedback, participantRef, stillAllowed) {
          const allowed = guestAllowed(stillAllowed);
          return serializeGuest(async () => {
            if (feedback.pinpointIntent) {
              const intent = feedback.pinpointIntent;
              // Loading rows can renew the pass, so read the scope after it.
              const row = (await loadGuestRows(participantRef, allowed)).find((candidate) => candidate.annotation.id === intent.id);
              if (!row || (intent.action === "delete" && !row.guestCanDelete)) {
                throw Object.assign(new Error("This guest cannot change that annotation."), { code: "forbidden" });
              }
              const scope = await guestScope(participantRef, allowed);
              await withPass((pass) => bb.sdk.plugins.callRpc({
                pluginId: "pinpoint",
                method: intent.action === "delete" ? "deleteGuest" : "replyGuest",
                input: { ...scope, pass, id: intent.id, ...(intent.action === "reply" ? { text: intent.text ?? "" } : {}) },
                outputSchema: pinpointOkOutputSchema,
              }), allowed, scope.pass);
              return;
            }
            const scope = await guestScope(participantRef, allowed);
            if (!feedback.pinpointPayload) throw new Error("Pinpoint capture payload is missing.");
            const pick = pinpointPickPayloadSchema.parse(feedback.pinpointPayload);
            const page = approvedNavigationUrl(previewUrl!, pick.url);
            page.hash = "";
            if (page.href !== scope.url) throw new Error("Pinpoint capture left the shared review page.");
            const capture = await withPass((pass) => bb.sdk.plugins.callRpc({
              pluginId: "pinpoint",
              method: "captureGuest",
              input: {
                ...scope,
                pass,
                comment: pick.comment ?? feedback.comment,
                pathname: page.pathname,
                title: pick.title ?? null,
                selector: pick.selector ?? null,
                elementPath: pick.elementPath ?? null,
                element: pick.tag ?? null,
                cssClasses: pick.cssClasses?.join(" ") ?? null,
                reactComponents: pick.componentName ?? null,
                nearbyText: pick.nearbyText ?? null,
                selectedText: pick.selectedText ?? null,
                x: pick.x ?? null,
                y: pick.y ?? null,
                anchorOffsetX: pick.anchorOffsetX ?? null,
                anchorOffsetY: pick.anchorOffsetY ?? null,
                screenshotExpected: pick.screenshotExpected ?? null,
                boundingBox: pick.rect
                  ? {
                      x: pick.rect.x,
                      y: pick.rect.y,
                      width: pick.rect.w,
                      height: pick.rect.h,
                    }
                  : null,
                clientId: pick.clientId ?? null,
                computedStyles: pick.computedStyles ?? null,
                accessibility: pick.accessibility ?? null,
                nearbyElements: pick.nearbyElements ?? null,
                intent: pick.intent ?? null,
                severity: pick.severity ?? null,
                kind: pick.kind ?? null,
                textOld: pick.textOld ?? null,
                textNew: pick.textNew ?? null,
              },
              outputSchema: guestCaptureOutputSchema,
            }), allowed, scope.pass);
            return { ...capture, pageUrl: scope.url };
          });
        },
        async uploadScreenshot(upload, stillAllowed) {
          const allowed = guestAllowed(stillAllowed);
          assertGuestAllowed(allowed);
          // A receipt dies with the pass that issued it, so a renewal is not retried here.
          const pass = await currentPass();
          assertGuestAllowed(allowed);
          await bb.sdk.plugins.callRpc({
            pluginId: "pinpoint", method: "uploadGuestScreenshot",
            input: { isolationVersion: 1, threadId: input.threadId, reviewRef, pass, ...upload },
            outputSchema: z.object({ ok: z.literal(true) }),
          });
        },
        ...(previewUrl
          ? {
              proxyRequest: async (request: GuestProxyRequest) => {
                if (!hostId) {
                  throw new Error("The Pinpoint target host is unavailable.");
                }
                // The result belongs to the guest and epoch that asked.
                // A request that outlives a rotate writes nothing.
                const epoch = guestEpoch;
                const participantRef = request.participantRef;
                const owns = () => epoch === guestEpoch && request.stillAllowed();
                try {
                  const proxyResponse = await proxyPinpointRequest(
                    previewUrl,
                    hostId,
                    request,
                    { threadId: input.threadId, reviewRef, withPass: (call) => withPass(call, owns) },
                  );
                  if (participantRef !== null && owns()) proxyErrors.delete(participantRef);
                  return proxyResponse;
                } catch (error) {
                  if (participantRef !== null && owns()) {
                    proxyErrors.delete(participantRef);
                    proxyErrors.set(participantRef, {
                      message: formatPublicProxyError(error, request.targetUrl),
                      expiresAt: String(error).includes("Shared preview host is busy") ? Date.now() + 6_000 : 0,
                    });
                    if (proxyErrors.size > MAX_GUEST_POSITIONS) {
                      proxyErrors.delete(proxyErrors.keys().next().value!);
                    }
                  }
                  throw error;
                }
              },
            }
          : {}),
      });
      shareAdded = true;
      // A lock from before a restart still holds. Show it.
      status.lockedUntil = server.lockedUntil(shareId);
      assertStillStored();
      shareStore.save({
        id: shareId,
        threadId: input.threadId,
        title: status.title,
        mode: input.mode,
        tunnelMode: input.tunnelMode,
        publicUrl: status.publicUrl,
        accessCredentials,
        previewUrl,
        startedAt,
        expiresAt,
        reviewRef,
      });
      const expiryTimer = expiresAt === null ? null : armExpiry(shareId, expiresAt);
      registered = true;
      shares.set(shareId, {
        status,
        expiryTimer,
        reviewRef,
        endGuestActions: () => {
          guestEpoch += 1;
          guestNavigation.clear();
          proxyErrors.clear();
        },
        forgetGuest: (participantRef) => {
          guestNavigation.delete(participantRef);
          proxyErrors.delete(participantRef);
        },
        cutOffGuests: renewPass,
      });
      shareIdByThread.set(input.threadId, shareId);
      if (!restored) {
        writeAudit(shareId, input.threadId, "share_started", {
          reason: `${input.mode} · ${expiresAt === null ? "until revoked" : `${input.durationMinutes} min`}`,
        });
      }
      pruneAudit();
      bb.log.info(`sharing thread ${status.threadId} at ${status.publicUrl}`);
      bb.realtime.publish("session-share", {
        shareId,
        threadId: status.threadId,
        state: "active",
      });
      return status;
    } catch (error) {
      // Do not leave a tunnel or viewer running for a share that never started.
      if (shareAdded) server.removeShare(shareId);
      // A new review that never started must not keep its pass. A restored
      // share keeps its review while its row is stored, so a later restore works.
      try {
        if (reviewRef && (!restored || !storedShare(restored.id))) queueRevoke(null, reviewRef, true);
      } catch (revokeError) {
        // A failed row read must not skip the teardown below.
        bb.log.warn(`could not check the restored share ${restored?.id ?? shareId}: ${String(revokeError)}`);
      }
      // Another app changed a Tailscale port mid-start. The owner sees why.
      if (error instanceof TailscalePortChanged) writeAudit(shareId, input.threadId, "start_failed", { reason: error.message });
      // A failed undo of that start already says what may still be on. A cancel reports it.
      const undo = error instanceof TailscalePortChanged ? error.cleanup : undefined;
      const problem = await stopUnusedInfrastructure(input.tunnelMode);
      if (problem) {
        writeAudit(shareId, input.threadId, "stop_failed", { reason: problem });
        throw Object.assign(new Error(`${error instanceof Error ? error.message : String(error)} ${problem}`), {
          cleanup: undo ? `${undo} ${problem}` : problem,
        });
      }
      throw error;
    }
  }

  /** Which ways in can start now, and why not. */
  async function waysIn(configuration: TunnelConfiguration): Promise<Record<TunnelMode, WayInAvailability>> {
    const cloudflared = await executableAvailable(configuration.cloudflaredPath);
    const missing = { available: false, reason: "cloudflared is not installed." };
    const ok = { available: true, reason: null };
    const tailscale = (wayIn: "funnel" | "serve"): Promise<WayInAvailability> => {
      // Funnel and Serve need a 0600 Unix socket, which the guest server
      // does not make on Windows. Do not probe Tailscale there.
      if (process.platform === "win32") {
        return Promise.resolve({ available: false, reason: "Tailscale ways in need Unix sockets, which this platform lacks." });
      }
      const port = configuration.tailscalePorts[wayIn];
      if (port === null) {
        return Promise.resolve({ available: false, reason: "The port setting must be an integer between 1 and 65535." });
      }
      return tailscaleAvailability(configuration.tailscalePath, wayIn, port, guestServer?.wayInTargets[wayIn] ?? null);
    };
    const [funnel, serve] = await Promise.all([tailscale("funnel"), tailscale("serve")]);
    return {
      quick: cloudflared ? ok : missing,
      custom: !cloudflared
        ? missing
        : configuration.customHostname && configuration.tunnelToken
          ? ok
          : { available: false, reason: "Add a custom hostname and tunnel token in settings." },
      funnel,
      serve,
    };
  }

  /**
   * Ask the owner in the thread composer before a public way in opens.
   * No answer in five minutes, a cancel, or anything but `approve: true` is no.
   * shortcut: an agent in the thread can answer this form with
   * `bb thread interactions respond`, or call the RPC through
   * `bb plugin rpc call`. Closing that needs an owner-only answer in BB Core.
   */
  async function confirmPublicStart(threadId: string, tunnelMode: TunnelMode, signal?: AbortSignal): Promise<void> {
    if (!PUBLIC_WAYS_IN.has(tunnelMode)) return;
    const result = await bb.ui.requestInput({
      threadId,
      rendererId: PUBLIC_CONFIRM_RENDERER,
      title: "Open a public share link",
      payload: { tunnelMode },
      timeoutMs: PUBLIC_CONFIRM_TIMEOUT_MS,
      describeSubmission: (value) => ({
        title: isApproval(value) ? "Approved a public share link" : "Denied a public share link",
      }),
    }, { signal });
    if (signal?.aborted) throw new Error(START_CANCELLED);
    if (result.outcome !== "submitted" || !isApproval(result.value)) {
      throw new Error("The owner did not approve a public link.");
    }
  }

  async function rotateShareCode(shareId: string): Promise<{ share: ShareStatus; warning?: string }> {
    const active = shares.get(shareId);
    if (!active || !guestServer) {
      throw new Error("This share is not live. Start a new share to get a code.");
    }
    if (active.status.access !== "password") {
      throw new Error("This share uses personal invite links. Add a guest instead.");
    }
    const server = guestServer;
    const accessCode = generateAccessCode();
    const credentials = await hashAccessCode(accessCode);
    if (shares.get(shareId) !== active || guestServer !== server) {
      throw new Error("This share is not live. Start a new share to get a code.");
    }
    // Save first. If the save fails, the old code keeps working everywhere.
    shareStore.updateCredentials(shareId, credentials);
    if (!server.replaceAccessCredentials(shareId, credentials)) {
      throw new Error("This share is not live. Start a new share to get a code.");
    }
    active.status.lockedUntil = null;
    active.endGuestActions();
    bb.log.info(`rotated the access code for shared session ${shareId}`);
    writeAudit(shareId, active.status.threadId, "code_rotated");
    bb.realtime.publish("session-share", {
      shareId,
      threadId: active.status.threadId,
      state: "rotated",
    });
    // Calls the old guests already sent to Pinpoint carry the old pass.
    const share = { ...active.status, accessCode };
    return await active.cutOffGuests() ? { share } : { share, warning: CUT_OFF_NOT_CONFIRMED_WARNING };
  }

  /**
   * Add a named guest and return its one-time link. The secret is in the
   * URL fragment, so it never reaches a server log. Only its hash is stored.
   */
  function addGuest(input: { shareId: string; name: string; role: GuestRole; login?: string }): {
    guest: ShareGuest;
    link: string | null;
  } {
    const stored = storedShare(input.shareId);
    if (!stored || !persistentShareIsCurrent(stored)) {
      throw new Error("This share is not live. Start a new share first.");
    }
    // Old access-code shares keep their code only. A rotate there would end
    // a named guest's session for good, because its link is already spent.
    if (stored.accessCredentials) {
      throw new Error("This share uses an access code. Start a new share to add named guests.");
    }
    // A Serve share admits tailnet logins only. Other ways in use invite links.
    const tailnet = stored.tunnelMode === "serve";
    if (tailnet && !input.login) throw new Error("This share is tailnet-only. Add the guest's Tailscale login.");
    if (!tailnet && input.login) throw new Error("Only a Tailscale Serve share admits guests by login.");
    const login = input.login?.toLowerCase() ?? null;
    if (login && shareStore.listGuests(input.shareId).some((guest) => guest.login === login)) {
      throw new Error(`${login} is already a guest of this share. Remove it first to change its role.`);
    }
    // A tailnet guest gets a random invite hash that no link carries. Redeem
    // also skips rows with a login, so it can never be spent.
    const secret = randomBytes(32).toString("base64url");
    // Pinpoint accepts [A-Za-z0-9._:-] in a participant id, so no underscore.
    const guest: ShareGuest = {
      id: `guest-${randomBytes(16).toString("hex")}`,
      name: input.name,
      role: input.role,
      login,
      createdAt: Date.now(),
      redeemedAt: null,
    };
    shareStore.addGuest({ ...guest, shareId: input.shareId, inviteHash: hashSecret(secret) });
    const { publicUrl } = persistentShareStatus(stored);
    bb.log.info(`added guest ${guest.id} to shared session ${input.shareId}`);
    writeAudit(input.shareId, stored.threadId, "invite_created", {
      guestId: guest.id,
      guestName: login ? `${guest.name} <${login}>` : guest.name,
      reason: guest.role,
    });
    return { guest, link: login ? null : `${publicUrl}#invite=${secret}` };
  }

  /**
   * Remove one guest. Its sessions, preview token and unused link end at
   * once. Then the review's Pinpoint pass is replaced, so a call the guest
   * already sent cannot be stored after this returns. Other guests keep
   * their sessions; their next Pinpoint call uses the new pass.
   */
  async function removeGuest(input: { shareId: string; guestId: string }): Promise<{ removed: boolean; warning?: string }> {
    const stored = storedShare(input.shareId);
    const guest = stored ? shareStore.listGuests(input.shareId).find((item) => item.id === input.guestId) : undefined;
    if (!stored || !guest || !shareStore.removeGuest(input.shareId, guest.id)) return { removed: false };
    // A named guest's participant ref is its guest id.
    guestServer?.endGuest(input.shareId, guest.id);
    const active = shares.get(input.shareId);
    active?.forgetGuest(guest.id);
    bb.log.info(`removed guest ${guest.id} from shared session ${input.shareId}`);
    writeAudit(input.shareId, stored.threadId, "guest_removed", { guestId: guest.id, guestName: guest.name, reason: "removed by owner" });
    bb.realtime.publish("session-share", { shareId: input.shareId, threadId: stored.threadId, state: "guest-removed" });
    // A review that is not restored yet cannot renew its pass, so this
    // cannot confirm that Pinpoint ended a call the guest already sent.
    const confirmed = active ? await active.cutOffGuests() : !stored.previewUrl;
    return confirmed ? { removed: true } : { removed: true, warning: CUT_OFF_NOT_CONFIRMED_WARNING };
  }

  function listGuests(shareId: string): Array<ShareGuest & { watching: boolean }> {
    if (!storedShare(shareId)) return [];
    const watching = new Set(guestServer?.watching(shareId).map((guest) => guest.guestId) ?? []);
    return shareStore.listGuests(shareId).map((guest) => ({ ...guest, watching: watching.has(guest.id) }));
  }

  /** Old password guests whose page is open now. */
  function watchingWithCode(shareId: string): number {
    return guestServer?.watching(shareId).filter((guest) => guest.guestId === null).length ?? 0;
  }

  /** Find a guest of the share by id, or by name when the name is unique. */
  function findGuest(shareId: string, key: string): ShareGuest | string {
    const guests = shareStore.listGuests(shareId);
    const byId = guests.find((guest) => guest.id === key);
    if (byId) return byId;
    const byName = guests.filter((guest) => guest.name.toLowerCase() === key.toLowerCase());
    if (byName.length === 1) return byName[0]!;
    return byName.length > 1
      ? `Several guests are named "${key}". Pass the guest id from \`bb session-share status\`.`
      : `No guest "${key}" on this share.`;
  }

  async function stopAll(reason: string): Promise<void> {
    for (const share of shares.values()) {
      if (share.expiryTimer) clearTimeout(share.expiryTimer);
    }
    shares.clear();
    shareIdByThread.clear();
    const server = guestServer;
    const tunnels = Object.values(tunnelState)
      .map((state) => state.handle)
      .filter((value): value is TunnelHandle => value !== null);
    guestServer = null;
    for (const state of Object.values(tunnelState)) {
      state.handle = null;
      state.ready = false;
      state.retryCount = 0;
    }
    await Promise.allSettled([
      teardown,
      ...tunnels.map((tunnel) => tunnel.stop()),
      ...(server ? [server.close()] : []),
    ]);
    bb.log.info(`stopped session-share runtime: ${reason}`);
  }

  bb.rpc.register(rpcContract, {
    async status({ threadId }) {
      const configuration = await settings.get();
      const tunnelConfiguration = normalizeTunnelConfiguration(configuration);
      return {
        share: currentThreadShare(threadId),
        customHostname: configuration.customHostname.trim(),
        customConfigured: Boolean(
          tunnelConfiguration.customHostname &&
            tunnelConfiguration.tunnelToken,
        ),
        cloudflaredAvailable: await executableAvailable(
          tunnelConfiguration.cloudflaredPath,
        ),
        waysIn: await waysIn(tunnelConfiguration),
        pinpointTargetUrl: currentThreadShare(threadId)?.previewUrl ?? null,
        pending: pendingStatus(threadId),
      };
    },
    async reviewTarget({ threadId }) {
      const target = await bb.sdk.plugins.callRpc({
        pluginId: "pinpoint",
        method: "liveTarget",
        input: { threadId },
        outputSchema: pinpointLiveTargetOutputSchema,
      });
      return { url: target.url };
    },
    // Lightweight per-thread lookup: no settings, executable probe or Pinpoint call.
    share({ threadId }) {
      return { share: currentThreadShare(threadId) };
    },
    async start(input) {
      const { threadId } = input;
      if (!PUBLIC_WAYS_IN.has(input.tunnelMode)) {
        supersedePending(threadId);
        return serialize(async () => ({ share: await startShare(input), pending: null }));
      }
      // Do not wait for the owner here: BB Connect ends an RPC with no answer
      // after 30 seconds. The confirm runs on its own; the dialog shows it.
      const pending = addPending(threadId, input.tunnelMode);
      const current = () => !disposed && !pending.controller.signal.aborted && pendingStarts.get(threadId) === pending;
      const signal = () => bb.realtime.publish("session-share", { shareId: null, threadId, state: "pending" });
      void (async () => {
        const approved = await confirmPublicStart(threadId, input.tunnelMode, pending.controller.signal).then(() => true, () => false);
        await serialize(async () => {
          // Cancelled, replaced or restarted while the owner answered: open nothing.
          if (!current()) return;
          if (!approved) {
            pendingStarts.delete(threadId);
            return;
          }
          try {
            // A cancel or a newer start or stop aborts this one at its next step.
            const run = startShare(input, undefined, pending.controller.signal);
            pending.running = run.then(() => null, (error: { cleanup?: string }) => error?.cleanup ?? null);
            await run;
            pendingStarts.delete(threadId);
          } catch (error) {
            if (current()) pending.error = error instanceof Error ? error.message : String(error);
          }
        }).catch(() => undefined);
        if (!disposed) signal();
      })();
      return { share: null, pending: pendingStatus(threadId) };
    },
    async cancelStart({ threadId }) {
      const pending = pendingStarts.get(threadId);
      const cancelled = supersedePending(threadId);
      // A start already opening its way in closes it now. Report a close that failed.
      const problem = pending?.running
        ? await Promise.race([pending.running, delay(TAILSCALE_STOP_WAIT_MS, WAY_IN_STOP_UNCONFIRMED, { ref: false })])
        : null;
      return problem ? { cancelled, warning: `The start was cancelled, but ${problem}` } : { cancelled };
    },
    list() {
      return {
        shares: listKnownShares(),
        ...(scrubPending(database) ? { scrubPending: true } : {}),
      };
    },
    rotate({ shareId }) {
      return serialize(() => rotateShareCode(shareId));
    },
    addGuest(input) {
      return addGuest(input);
    },
    guests({ shareId }) {
      return { guests: listGuests(shareId), watchingWithCode: watchingWithCode(shareId) };
    },
    removeGuest(input) {
      return removeGuest(input);
    },
    audit({ threadId }) {
      return { rows: shareStore.listAudit(threadId) };
    },
    // Revokes skip the owner queue. See stopShare.
    revoke({ shareId }) {
      let threadId = shares.get(shareId)?.status.threadId;
      try {
        threadId ??= storedShare(shareId)?.threadId;
      } catch {
        // A failed read must not block the revoke itself.
      }
      if (threadId) supersedePending(threadId);
      return revokeShare(shareId, "owner revoked");
    },
    stop({ threadId }) {
      supersedePending(threadId);
      const shareId = shareIdForThread(threadId);
      return shareId ? revokeShare(shareId, "owner stopped") : { stopped: false };
    },
  });

  // ---- Agent-facing CLI (`bb session-share …`) --------------------------------
  // Exposes create/inspect/stop over the bb CLI so the Handsfree voice agent
  // (via run_plugin_command) and any script can set up a share hands-free. It
  // wraps the exact startShare/stopShare the UI uses; the thread id defaults to
  // the caller's current thread context when omitted.
  function describeShare(share: ShareStatus, guests: Array<ShareGuest & { watching?: boolean }> = []): string {
    const expiry =
      share.expiresAt === null
        ? "until revoked"
        : `expires in ~${Math.max(0, Math.round((share.expiresAt - Date.now()) / 60_000))} min`;
    const locked =
      share.lockedUntil && share.lockedUntil > Date.now()
        ? ["  Locked after too many wrong codes. Rotate the code to unlock."]
        : [];
    return [
      `"${share.title}" (${share.mode} · ${share.tunnelMode})`,
      `  URL:  ${share.publicUrl}`,
      ...(share.addressChanged ? [`  ${ADDRESS_CHANGED_NOTE}`] : []),
      ...(share.tunnelMode === "serve"
        ? ["  Access: tailnet members you allow by login. Run `bb session-share guest --name <name> --login <login>` to add one."]
        : share.access === "invite"
        ? ["  Access: one personal invite link per guest. Run `bb session-share guest --name <name>` to add one."]
        : [share.accessCode
          ? `  Code: ${share.accessCode}  (shown once; it is not stored)`
          : "  Code: hidden. Run `bb session-share rotate` for a new one."]),
      ...locked,
      `  ${share.ready ? "Ready" : "Restoring…"} · ${expiry}`,
      ...guests.map((guest) =>
        `  Guest: ${guest.name}${guest.login ? ` <${guest.login}>` : ""} (${guest.role}) · ${guest.redeemedAt ? "joined" : guest.login ? "not seen yet" : "link not opened yet"}${guest.watching ? " · watching now" : ""} · ${guest.id}`),
    ].join("\n");
  }

  bb.cli.register({
    name: "session-share",
    summary: "Create and manage private links to a bb session, one invite per guest",
    commands: [
      {
        name: "start",
        summary: "Start a share for a thread; prints its public URL. Add guests to get links.",
        usage: "bb session-share start [<thread-id>] [--minutes N|0] [--mode view|review] [--tunnel quick|custom|funnel|serve]",
      },
      { name: "list", summary: "List stored shares with their URLs.", usage: "bb session-share list" },
      { name: "status", summary: "Show the stored share for a thread and its guests.", usage: "bb session-share status [<thread-id>]" },
      {
        name: "guest",
        summary: "Add a named guest and print its one-time link, or `guest remove` one guest; its sessions, preview and unused link end at once.",
        usage: "bb session-share guest [<thread-id>] --name <name> [--role viewer|reviewer] [--login <tailnet-login>] | bb session-share guest remove [<thread-id>] <guest-id-or-name>",
      },
      { name: "audit", summary: "Show the audit log of a thread's shares, newest first.", usage: "bb session-share audit [<thread-id>]" },
      {
        name: "rotate",
        summary: "Old password shares only: replace the access code; prints it once and signs out its guests.",
        usage: "bb session-share rotate [<thread-id>]",
      },
      { name: "stop", summary: "Revoke the stored share for a thread.", usage: "bb session-share stop [<thread-id>]" },
    ],
    async run(argv, ctx) {
      const [command, ...rest] = argv;
      // Parse "--name value" flags out; the first bare token is the thread id.
      const flags: Record<string, string> = {};
      const positionals: string[] = [];
      for (let i = 0; i < rest.length; i += 1) {
        const token = rest[i];
        if (token.startsWith("--")) {
          flags[token.slice(2)] = rest[i + 1] ?? "";
          i += 1;
        } else {
          positionals.push(token);
        }
      }
      const help = [
        "Session Share: private links to a bb session, one invite per guest",
        "",
        "Usage:",
        "  bb session-share start [<thread-id>] [--minutes N|0] [--mode view|review] [--tunnel quick|custom|funnel|serve]",
        "  bb session-share list",
        "  bb session-share status [<thread-id>]",
        "  bb session-share guest [<thread-id>] --name <name> [--role viewer|reviewer] [--login <tailnet-login>]",
        "  bb session-share guest remove [<thread-id>] <guest-id-or-name>",
        "  bb session-share audit [<thread-id>]",
        "  bb session-share rotate [<thread-id>]",
        "  bb session-share stop [<thread-id>]",
        "",
        "Thread id defaults to the current thread. Duration is 15–525600 minutes, or 0 for until revoked (default 60).",
        "Each guest link works once and is shown once. Only its hash is stored. Role defaults to viewer.",
        "Old password shares keep their code until v1.0.0; rotate shows a new code once.",
        "quick, custom and funnel are public and wait for the owner to approve in the thread. serve is tailnet-only.",
        "On a serve share, each guest is a tailnet login (--login); no link is made.",
      ].join("\n");
      try {
        if (!command || command === "help" || command === "--help" || command === "-h") {
          return { exitCode: 0, stdout: help };
        }
        if (command === "start") {
          const threadId = positionals[0] ?? ctx.threadId;
          if (!threadId) {
            return { exitCode: 1, stderr: "No thread id. Pass one: bb session-share start <thread-id>." };
          }
          const parsedMinutes = Number.parseInt(flags.minutes ?? "60", 10);
          const durationMinutes = Number.isFinite(parsedMinutes)
            ? parsedMinutes === 0
              ? 0
              : Math.min(525_600, Math.max(15, parsedMinutes))
            : 60;
          const mode: ShareMode = flags.mode === "review" ? "review" : "view";
          const tunnelMode = tunnelModeSchema.safeParse(flags.tunnel ?? "quick");
          if (!tunnelMode.success) {
            return { exitCode: 2, stderr: "--tunnel must be quick, custom, funnel or serve.\n" };
          }
          // The CLI may wait: its timeout is far longer than the confirm.
          // Like the dialog, a later start or stop for the thread supersedes it.
          const pending: { controller: AbortController; running?: Promise<string | null> } = PUBLIC_WAYS_IN.has(tunnelMode.data)
            ? addPending(threadId, tunnelMode.data)
            : (supersedePending(threadId), { controller: new AbortController() });
          const abort = () => pending.controller.abort();
          ctx.signal?.addEventListener("abort", abort, { once: true });
          if (ctx.signal?.aborted) abort();
          try {
            await confirmPublicStart(threadId, tunnelMode.data, pending.controller.signal);
            const share = await serialize(() => {
              // The caller gave up while the owner answered: open nothing.
              const run = startShare({ threadId, durationMinutes, mode, tunnelMode: tunnelMode.data }, undefined, pending.controller.signal);
              // A UI Cancel of this start reports a failed cleanup, as for a dialog start.
              pending.running = run.then(() => null, (error: { cleanup?: string }) => error?.cleanup ?? null);
              return run;
            });
            return { exitCode: 0, stdout: `Share started.\n${describeShare(share)}` };
          } finally {
            ctx.signal?.removeEventListener("abort", abort);
            if (pendingStarts.get(threadId) === pending) supersedePending(threadId);
          }
        }
        if (command === "list") {
          const all = listKnownShares();
          return { exitCode: 0, stdout: all.length ? all.map((share) => describeShare(share)).join("\n\n") : "No stored shares." };
        }
        if (command === "status") {
          const threadId = positionals[0] ?? ctx.threadId;
          if (!threadId) return { exitCode: 1, stderr: "No thread id." };
          const persisted = storedShareByThread(threadId);
          const status =
            persisted && persistentShareIsCurrent(persisted)
              ? persistentShareStatus(persisted)
              : null;
          const available = await waysIn(normalizeTunnelConfiguration(await settings.get()));
          const wayInLines = (Object.keys(available) as TunnelMode[]).map((wayIn) =>
            `  ${wayIn}: ${available[wayIn].available ? "available" : `not available. ${available[wayIn].reason}`}`);
          return {
            exitCode: 0,
            stdout: `${status ? describeShare(status, listGuests(status.id)) : "No stored share for that thread."}\nWays in:\n${wayInLines.join("\n")}`,
          };
        }
        if (command === "guest" && positionals[0] === "remove") {
          const [threadArg, guestArg] = positionals.length >= 3 ? positionals.slice(1) : [ctx.threadId, positionals[1]];
          if (!threadArg) return { exitCode: 1, stderr: "No thread id." };
          if (!guestArg) return { exitCode: 1, stderr: "Pass the guest id or name: bb session-share guest remove <guest>." };
          const shareId = shareIdForThread(threadArg);
          if (!shareId) return { exitCode: 1, stderr: "No stored share for that thread." };
          const guest = findGuest(shareId, guestArg);
          if (typeof guest === "string") return { exitCode: 1, stderr: guest };
          const result = await removeGuest({ shareId, guestId: guest.id });
          if (!result.removed) return { exitCode: 1, stderr: `No guest "${guestArg}" on this share.` };
          const stdout = `Guest removed: ${guest.name}. Their sessions, preview and link no longer work.`;
          return result.warning ? { exitCode: 1, stdout, stderr: result.warning } : { exitCode: 0, stdout };
        }
        if (command === "audit") {
          const threadId = positionals[0] ?? ctx.threadId;
          if (!threadId) return { exitCode: 1, stderr: "No thread id." };
          const rows = shareStore.listAudit(threadId);
          return { exitCode: 0, stdout: rows.length ? rows.map(formatAuditRow).join("\n") : "No audit rows for that thread." };
        }
        if (command === "guest") {
          const threadId = positionals[0] ?? ctx.threadId;
          if (!threadId) return { exitCode: 1, stderr: "No thread id." };
          const name = (flags.name ?? "").trim();
          if (!name || name.length > 60) return { exitCode: 1, stderr: "Pass --name with 1 to 60 characters." };
          const role = guestRoleSchema.safeParse(flags.role ?? "viewer");
          if (!role.success) return { exitCode: 1, stderr: "--role must be viewer or reviewer." };
          const shareId = shareIdForThread(threadId);
          if (!shareId) return { exitCode: 1, stderr: "No stored share for that thread." };
          let login: string | undefined;
          if (flags.login !== undefined) {
            const parsed = tailnetLoginSchema.safeParse(flags.login);
            if (!parsed.success) return { exitCode: 1, stderr: "--login must be a Tailscale login like name@example.com." };
            login = parsed.data;
          }
          const { guest, link } = addGuest({ shareId, name, role: role.data, ...(login ? { login } : {}) });
          return {
            exitCode: 0,
            stdout: link
              ? `Guest added: ${guest.name} (${guest.role})\n  Link: ${link}\n  The link works once and is shown once. Send it only to ${guest.name}.`
              : `Guest added: ${guest.name} <${guest.login}> (${guest.role})\n  They open the share URL while signed in to the tailnet as ${guest.login}.`,
          };
        }
        if (command === "rotate") {
          const threadId = positionals[0] ?? ctx.threadId;
          if (!threadId) return { exitCode: 1, stderr: "No thread id." };
          const shareId = shareIdForThread(threadId);
          if (!shareId) return { exitCode: 1, stderr: "No stored share for that thread." };
          const { share, warning } = await serialize(() => rotateShareCode(shareId));
          return {
            exitCode: warning ? 1 : 0,
            stdout: `Access code rotated. Guests must use the new code.\n${describeShare(share)}`,
            ...(warning ? { stderr: warning } : {}),
          };
        }
        if (command === "stop") {
          const threadId = positionals[0] ?? ctx.threadId;
          if (!threadId) return { exitCode: 1, stderr: "No thread id." };
          supersedePending(threadId);
          const shareId = shareIdForThread(threadId);
          const result = shareId ? await revokeShare(shareId, "stopped via CLI") : { stopped: false };
          if (result.warning) return { exitCode: 1, stdout: "Share revoked.", stderr: result.warning };
          return { exitCode: 0, stdout: result.stopped ? "Share revoked." : "No stored share for that thread." };
        }
        return { exitCode: 1, stderr: `Unknown command "${command}".\n\n${help}` };
      } catch (error) {
        return { exitCode: 1, stderr: error instanceof Error ? error.message : String(error) };
      }
    },
  });

  async function reconcilePersistentShares(): Promise<void> {
    const now = Date.now();
    for (const persisted of storedShares()) {
      if (persisted.expiresAt !== null && persisted.expiresAt <= now) {
        stopShare(persisted.id, "expired while runtime was stopped");
        continue;
      }
      if (shares.has(persisted.id)) continue;
      try {
        await startShare(
          {
            threadId: persisted.threadId,
            durationMinutes: 0,
            mode: persisted.mode,
            tunnelMode: persisted.tunnelMode,
          },
          persisted,
        );
        bb.log.info(`restored shared session ${persisted.id}`);
      } catch (error) {
        bb.log.warn(
          `could not restore shared session ${persisted.id}: ${String(error)}`,
        );
      }
    }
  }

  bb.background.service("restore-shares", {
    async start(signal) {
      while (!signal.aborted) {
        await serialize(reconcilePersistentShares).catch((error) =>
          bb.log.warn(`could not reconcile persistent shares: ${String(error)}`),
        );
        try {
          await delay(30_000, undefined, { signal, ref: false });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      }
    },
  });

  bb.onDispose(async () => {
    if (scrubTimer) clearTimeout(scrubTimer);
    disposed = true;
    for (const pending of pendingStarts.values()) pending.controller.abort();
    pendingStarts.clear();
    if (revokeTimer) clearTimeout(revokeTimer);
    revokeTimer = null;
    await serialize(async () => stopAll("plugin disposed"));
  });
}
