import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  guestRoleSchema,
  rpcContract,
  tunnelModeSchema,
  type PendingStart,
  type ShareMode,
  type ShareStatus,
} from "./contract.js";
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
  GuestChatFullError,
  type StillAllowed,
  hashSecret,
  type GuestChatInput,
  type GuestMessage,
  type GuestNavigation,
  type GuestServerHandle,
  type GuestProxyRequest,
  type GuestProxyResponse,
} from "./guest-server.js";
import { executableAvailable } from "./executable.js";
import { hostContract } from "./host-contract.js";
import { renderSharedMarkdown, shareText } from "./markdown.js";
import { completeWords, redactSecrets } from "./redact.js";
import { checkedImage, imageSources, type ImageSource, type SharedImage } from "./shared-images.js";
import { startCloudflareTunnel, type TunnelHandle } from "./tunnel.js";
import { createFollower, mergeChat, FOLLOWED_EVENT_TYPES, type FollowedConversation, type FollowedEvent, type Follower, type FollowerListener } from "./follower.js";
import {
  SHARE_MIGRATIONS,
  createShareStore,
  type ChatMessage,
  type PersistentShare,
  type ShareGuest,
} from "./share-store.js";
import { preparedPreviewSchema, PREVIEW_MAX_BYTES } from "./preview-contract.js";
import { guestListOutputSchema, guestCaptureOutputSchema } from "./guest-review-contract.js";

/** What one share shows its guests: messages only. */
interface ShareView {
  renderMessage(messageId: string, markdown: string): Promise<string>;
  /** Image sources of the newest read, by message id. Guests never see them. */
  images: Map<string, ImageSource[]>;
  /** Bumped when the follower drops its copy. A read from before it keeps no images. */
  imageEpoch: number;
}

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
  /** The share's live-update follower. Every share has one. */
  follower: Follower;
  /** Aborts the share's reviewer-message rows in the owner chat. */
  ownerRows: AbortController;
}

interface TunnelState {
  handle: TunnelHandle | null;
  /** The tunnel's hostname. The health path answers only for it. */
  host: string | null;
  ready: boolean;
  retryCount: number;
}

const pinpointGuestPassOutputSchema = z.object({ reviewRef: z.string(), pass: z.string(), expiresAt: z.number() });
const pinpointOkOutputSchema = z.object({ ok: z.literal(true) });
export const PUBLIC_CONFIRM_RENDERER = "public-share-confirm";
/** The owner-chat row for one reviewer message. */
export const GUEST_MESSAGE_RENDERER = "guest-message";
/** A reviewer message row's title shows at most this many characters. */
export const GUEST_MESSAGE_TITLE_MAX = 60;
/** BB refuses a row label longer than this, counted in UTF-16 code units. */
export const GUEST_MESSAGE_LABEL_UNITS = 80;
/** How often, and how long apart, a new owner row is looked up so it can be answered. */
const OWNER_ROW_LOOKUPS = 50;
const OWNER_ROW_LOOKUP_MS = 20;
/** Row accents per guest tone. The guest page uses the same colours. */
export const GUEST_TONE_TINTS: ReadonlyArray<{ light: string; dark: string }> = [
  { light: "#2563eb", dark: "#60a5fa" },
  { light: "#7c3aed", dark: "#a78bfa" },
  { light: "#0f766e", dark: "#2dd4bf" },
  { light: "#b45309", dark: "#fbbf24" },
  { light: "#be123c", dark: "#fb7185" },
  { light: "#0369a1", dark: "#38bdf8" },
];

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * "<Name>: <first words>", on one line. A long line is cut at a whole
 * character, never inside an emoji or a surrogate pair, and ends with an
 * ellipsis. The result has at most GUEST_MESSAGE_TITLE_MAX characters and
 * GUEST_MESSAGE_LABEL_UNITS UTF-16 units.
 */
export function chatRowTitle(name: string, text: string): string {
  const line = `${name}: ${text}`.replace(/\s+/g, " ").trim();
  const parts = Array.from(graphemes.segment(line), (part) => part.segment);
  if (parts.length <= GUEST_MESSAGE_TITLE_MAX && line.length <= GUEST_MESSAGE_LABEL_UNITS) return line;
  let cut = "";
  for (const [index, part] of parts.entries()) {
    if (index >= GUEST_MESSAGE_TITLE_MAX - 1 || cut.length + part.length + 1 > GUEST_MESSAGE_LABEL_UNITS) break;
    cut += part;
  }
  return `${cut.trimEnd()}\u2026`;
}

/** A stored chat message as guests see it. */
function chatGuestMessage(message: ChatMessage): GuestMessage {
  return { id: message.id, role: "guest", text: message.text, html: "", createdAt: message.createdAt, name: message.name, tone: message.tone };
}

/** True for a child thread whose parent agent hears about new rows. */
function wakesParent(thread: { parentThreadId?: string | null; parentNotifications?: string }): boolean {
  return Boolean(thread.parentThreadId) && thread.parentNotifications !== "off";
}
const PUBLIC_CONFIRM_TIMEOUT_MS = 5 * 60_000;
/** Thread statuses in which the newest agent reply may still be streaming. */
const RUNNING_STATUSES = new Set(["pending", "starting", "active", "stopping"]);
/** How long `bb session-share start` waits for the link to answer before it gives up printing it. */
export const CLI_READY_WAIT_MS = 90_000;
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

function threadTitle(thread: {
  title?: string | null;
  titleFallback?: string | null;
}): string {
  return redactSecrets(thread.title?.trim() || thread.titleFallback?.trim() || "Shared session");
}

interface TunnelConfiguration {
  cloudflaredPath: string;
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
}): TunnelConfiguration {
  return {
    cloudflaredPath: configuration.cloudflaredPath.trim() || "cloudflared",
    customHostname: configuration.customHostname
      .trim()
      .replace(/^https?:\/\//, "")
      .replace(/\/$/, ""),
    tunnelToken: configuration.tunnelToken?.trim() ?? "",
  };
}

const SETUP_PAGE = "/plugins/session-share/setup";

/** True when the custom hostname or tunnel token is missing. There is no other way in. */
function setupMissing(configuration: TunnelConfiguration): boolean {
  return !configuration.customHostname || !configuration.tunnelToken;
}

/** Null when sharing can start. Otherwise what is missing. */
const SETUP_MISSING = "Sharing needs a custom tunnel hostname and a Cloudflare tunnel token.";

/** Start fails at once with this when the hostname or token is missing. */
export const SETUP_MISSING_ERROR = `${SETUP_MISSING} Open the setup guide: ${SETUP_PAGE}`;

async function setupProblem(configuration: TunnelConfiguration): Promise<string | null> {
  if (setupMissing(configuration)) return SETUP_MISSING;
  if (!(await executableAvailable(configuration.cloudflaredPath))) return "cloudflared is not installed.";
  return null;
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
/**
 * The oldest Pinpoint a new Review may use. Older ones send a guest preview
 * CSP that blocks the app's stylesheets and scripts.
 */
export const PINPOINT_REVIEW_MIN_VERSION = "0.3.2";
export const PINPOINT_UPDATE_ERROR = `Update Pinpoint to ${PINPOINT_REVIEW_MIN_VERSION} or newer to share a Review.`;

/** True when a Pinpoint version is at least PINPOINT_REVIEW_MIN_VERSION. A pre-release of the minimum is older. */
export function pinpointSupportsReview(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-)?/.exec(version.trim());
  if (!match) return false;
  const have = [Number(match[1]), Number(match[2]), Number(match[3])];
  const need = PINPOINT_REVIEW_MIN_VERSION.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (have[index] !== need[index]) return have[index]! > need[index]!;
  }
  return !match[4];
}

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
};

export default async function plugin(bb: BbPluginApi) {
  const database = bb.storage.database();
  bb.storage.migrate(database, [...SHARE_MIGRATIONS]);
  const shareStore = createShareStore(database);
  try {
    // Chat of a share whose row went away in a crash goes too.
    shareStore.deleteOrphanChat();
  } catch (error) {
    bb.log.warn(`could not clean up old reviewer messages: ${String(error)}`);
  }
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
  const pendingStarts = new Map<string, PendingStart & { controller: AbortController }>();
  const pendingStatus = (threadId: string): PendingStart | null => {
    const pending = pendingStarts.get(threadId);
    return pending ? { expiresAt: pending.expiresAt, error: pending.error } : null;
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
  const addPending = (threadId: string) => {
    // The caller publishes the new state, which replaces the old one.
    pendingStarts.get(threadId)?.controller.abort();
    const pending = {
      expiresAt: Date.now() + PUBLIC_CONFIRM_TIMEOUT_MS,
      error: null as string | null,
      controller: new AbortController(),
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
  // waits one retry step before it sends, so startup stays fast.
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
      description: "Token of your named Cloudflare tunnel. Required to share.",
      secret: true,
    },
    customHostname: {
      type: "string",
      label: "Custom tunnel hostname",
      description: "Public hostname of your named tunnel. Required to share.",
      default: "",
    },
    cloudflaredPath: {
      type: "string",
      label: "cloudflared executable",
      description: "Executable name or full path.",
      default: "cloudflared",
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
  const tunnelState: TunnelState = { handle: null, host: null, ready: false, retryCount: 0 };
  /** Aborts a recovery start that is still connecting when the last share stops. */
  let recovery: AbortController | null = null;
  // Owner actions (start, revoke, restore) share one queue. Guest
  // requests use a queue per share, so a busy guest never delays a revoke.
  const serialize = createQueue();

  /**
   * The thread's rows and status, as guests of one share may see them. Two
   * BB reads. Guests get plain user and agent messages only, whatever they
   * ask: no tool call, tool output, tool result or diff leaves this function.
   * Every text has cards and secrets removed before it leaves this function.
   */
  async function conversation(
    threadId: string,
    view: ShareView,
    signal: AbortSignal,
  ): Promise<FollowedConversation> {
    const epoch = view.imageEpoch;
    const [thread, timeline] = await Promise.all([
      bb.sdk.threads.get({ threadId, signal }),
      bb.sdk.threads.timeline({
        threadId,
        includeNestedRows: "false",
        segmentLimit: "100",
        signal,
      }),
    ]);
    // A turn row holds its rows as children. Shared rows are top level only.
    const rows = timeline.rows.flatMap((row) => row.kind === "turn" ? (row.children ?? []) : [row]);
    const shown = rows.flatMap((row) => guestMessageRow(row) ? [row] : []);
    const images = new Map<string, ImageSource[]>();
    // While the thread runs, the newest agent reply may still be streaming,
    // whatever rows follow it, even a steer message. It shows complete words
    // only, like a draft. A user message is never trimmed.
    const streaming = RUNNING_STATUSES.has(thread.status) ? shown.findLast((row) => row.role === "assistant") : undefined;
    const messages = await Promise.all(shown.map(async (row) => {
      // Images are indexed only for rows a guest may see.
      const sources = imageSources(row.attachments);
      if (sources.length) images.set(row.id, sources);
      const text = row === streaming ? completeWords(row.text) : row.text;
      return {
        id: row.id,
        role: row.role,
        text: shareText(text),
        html: await view.renderMessage(row.id, text),
        createdAt: row.createdAt,
        ...(sources.length ? { images: sources.length } : {}),
        sourceSeqStart: row.sourceSeqStart,
        sourceSeqEnd: row.sourceSeqEnd,
      };
    }));
    // Only the newest read decides which images a guest may fetch. A read
    // that started before the follower dropped its copy decides nothing.
    if (view.imageEpoch === epoch) view.images = images;
    return { messages, maxSeq: timeline.maxSeq, status: thread.status };
  }

  /**
   * A row a guest may see: an agent message, or a message the user typed.
   * BB also puts detached tool results, child outcomes, ownership notices,
   * steer input and messages from other threads in user rows. Those carry
   * another initiator or a system message kind, so they never pass.
   */
  function guestMessageRow<T extends { kind: string }>(row: T): row is Extract<T, { kind: "conversation" }> {
    if (row.kind !== "conversation") return false;
    const message = row as unknown as { role?: unknown; initiator?: unknown; systemMessageKind?: unknown };
    if (message.role === "assistant") return true;
    return message.role === "user" && message.initiator === "user" && message.systemMessageKind === "unlabeled";
  }

  /** Guests get the same message fields from the stream and from api/state. */
  function guestMessages(messages: FollowedConversation["messages"]): GuestMessage[] {
    return messages.map(({ sourceSeqStart: _start, sourceSeqEnd: _end, ...message }) => message);
  }

  /**
   * One follower per shared thread. Every guest stream of the share joins it,
   * so BB reads do not grow with the number of guests.
   */
  function threadFollower(threadId: string, view: ShareView, chatMessages?: () => GuestMessage[]): Follower {
    const toEvents = (rows: Awaited<ReturnType<typeof bb.sdk.threads.events.list>>): FollowedEvent[] =>
      rows.map((row) => ({ seq: row.seq, type: row.type, data: row.data }));
    return createFollower({
      subscribe(onChange) {
        const offThread = bb.sdk.subscribe({
          event: "thread:changed",
          threadId,
          callback: (event) => {
            if (event.id === threadId) onChange({ changes: event.changes });
          },
        });
        const offConnection = bb.sdk.subscribe({
          event: "realtime:connection",
          // Wake-ups are lost while realtime is away. The follower drops its copy.
          callback: (event) => onChange({ changes: [], connected: event.state === "connected", reconnected: event.reconnected }),
        });
        return () => {
          offThread();
          offConnection();
        };
      },
      // Each read passes the follower's signal. It aborts at the deadline and on stop.
      listEvents: async (afterSeq, signal) => toEvents(await bb.sdk.threads.events.list({
        threadId, afterSeq, limit: 100, types: FOLLOWED_EVENT_TYPES, signal,
      })),
      recentEvents: async (signal) => toEvents(await bb.sdk.threads.events.list({
        threadId, order: "desc", limit: 100, types: FOLLOWED_EVENT_TYPES, signal,
      })).reverse(),
      loadConversation: (signal) => conversation(threadId, view, signal),
      // A draft shows only complete words, so a half-streamed secret never leaves.
      render: (id, markdown) => view.renderMessage(id, completeWords(markdown)),
      // Removed rows must not keep their images. They come back with the next read.
      dropped: () => {
        view.imageEpoch += 1;
        view.images = new Map();
      },
      chatMessages,
    }, {
      log: (message) => bb.log.warn(`${message} (thread ${threadId})`),
    });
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
      healthHost: () => tunnelState.host,
      log: (message) => bb.log.warn(message),
      store: shareStore,
      onJoined: (shareId) => {
        const threadId = shares.get(shareId)?.status.threadId;
        if (threadId) bb.realtime.publish("session-share", { shareId, threadId, state: "guest-joined" });
      },
    });
    return guestServer;
  }

  function markTunnelReady(): void {
    tunnelState.ready = true;
    tunnelState.retryCount = 0;
    for (const share of shares.values()) {
      if (share.status.ready) continue;
      share.status.ready = true;
      bb.realtime.publish("session-share", {
        shareId: share.status.id,
        threadId: share.status.threadId,
        state: "ready",
      });
    }
  }

  function markTunnelPreparing(): void {
    tunnelState.ready = false;
    for (const share of shares.values()) {
      share.status.ready = false;
      bb.realtime.publish("session-share", {
        shareId: share.status.id,
        threadId: share.status.threadId,
        state: "preparing",
      });
    }
  }

  /**
   * Start the named tunnel to the way-in listener. A slow readiness check never
   * stops it: the tunnel keeps checking until the host answers. Only a
   * cloudflared exit starts a new one, with the same hostname.
   */
  async function ensureTunnel(
    configuration: TunnelConfiguration,
    server: GuestServerHandle,
    signal?: AbortSignal,
  ): Promise<TunnelHandle> {
    if (tunnelState.handle) return tunnelState.handle;
    await server.openWayIn("custom");
    // The caller closes the listener. Open no tunnel for a cancelled start.
    if (signal?.aborted) throw new Error(START_CANCELLED);
    // Live shares keep their hostname. A changed setting waits until none are left.
    if (shares.size === 0 || !tunnelState.host) tunnelState.host = configuration.customHostname;
    const tunnel = await startCloudflareTunnel({
      cloudflaredPath: configuration.cloudflaredPath,
      customHostname: tunnelState.host,
      tunnelToken: configuration.tunnelToken,
      heardNonce: (nonce) => server.takeHealthNonce(nonce),
      log: (message) => bb.log.info(`[cloudflared] ${message}`),
      signal,
    });
    tunnelState.handle = tunnel;
    void tunnel.reachable.then(
      () => {
        if (tunnelState.handle === tunnel) markTunnelReady();
      },
      (error) => bb.log.warn(`tunnel stopped before the public URL answered: ${String(error)}`),
    );
    // Not Ready from the moment cloudflared exits. The restart waits its turn.
    void tunnel.closed.then(() => {
      if (tunnelState.handle !== tunnel) return;
      markTunnelPreparing();
      void serialize(() => recoverTunnel(tunnel));
    });
    return tunnel;
  }

  async function recoverTunnel(failed: TunnelHandle): Promise<void> {
    if (tunnelState.handle !== failed) return;
    tunnelState.handle = null;
    await failed.stop().catch(() => undefined);
    // Live shares keep their URL. A changed hostname applies to new shares only.
    const tunnelConfiguration = {
      ...normalizeTunnelConfiguration(await settings.get()),
      customHostname: new URL(failed.publicUrl).host,
    };
    if (setupMissing(tunnelConfiguration)) return;
    const stop = recovery = new AbortController();
    // Stop when the last share stops, before and after each try.
    while (tunnelState.retryCount < 3 && !tunnelState.handle && shares.size > 0 && guestServer) {
      tunnelState.retryCount += 1;
      try {
        await ensureTunnel(tunnelConfiguration, guestServer, stop.signal);
        if (shares.size === 0) await stopUnusedInfrastructure();
      } catch (error) {
        bb.log.warn(`could not restart the tunnel: ${String(error)}`);
        await delay(1_000, undefined, { ref: false });
      }
    }
    if (recovery === stop) recovery = null;
    if (!tunnelState.handle && shares.size > 0) bb.log.warn("The tunnel failed after three automatic retries.");
  }

  /**
   * Drop the handles no live share uses, at once, then stop them. Callers that
   * do not wait still see the handles gone; `teardown` tracks the slow part.
   */
  function stopUnusedInfrastructure(): Promise<void> {
    const stops: Promise<unknown>[] = [];
    // No live share means no tunnel and no guest server.
    if (shares.size === 0) {
      const tunnel = tunnelState.handle;
      tunnelState.handle = null;
      tunnelState.ready = false;
      tunnelState.retryCount = 0;
      if (tunnel) {
        stops.push(tunnel.stop().catch((error) => bb.log.warn(`could not stop the tunnel: ${String(error)}`)));
      }
      if (guestServer) {
        const server = guestServer;
        guestServer = null;
        stops.push(server.close().catch((error) => bb.log.warn(`could not stop guest server: ${String(error)}`)));
      }
    }
    const done = Promise.all(stops).then(() => undefined);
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
      current.follower.stop();
      current.ownerRows.abort();
    }
    if (shareIdByThread.get(threadId) === shareId) {
      shareIdByThread.delete(threadId);
    }
    if (shares.size === 0) recovery?.abort();
    // Access is closed above. A failed delete must not skip the teardown.
    const rowGone = deleteStoredRow(shareId);
    // Only review shares hold a Pinpoint pass.
    // `||`, not `??`: an older row stores "" for its reviewRef.
    const reviewRef = (current?.status.previewUrl ?? persisted?.previewUrl)
      ? persisted?.reviewRef || current?.reviewRef || ""
      : "";
    const entry = queueRevoke(shareId, reviewRef, rowGone);
    bb.log.info(`stopped shared session ${shareId}: ${reason}`);
    bb.realtime.publish("session-share", {
      shareId,
      threadId,
      state: "stopped",
    });
    if (current) {
      // Drop the handles in queue order, but do not hold the queue while they
      // stop. A later start awaits `teardown` before it reuses the port.
      void serialize(async () => {
        void stopUnusedInfrastructure();
      }).catch(() => undefined);
    }
    return {
      state: rowGone ? "stopped" : "stopped-unsaved",
      ...(entry ? { durable: entry.durable.promise, passRevoked: entry.passRevoked.promise } : {}),
    };
  }

  /**
   * Owner-facing revoke. Access closes before this waits. It then waits
   * briefly for the revoke to reach disk, and warns when it is not durable.
   */
  async function revokeShare(shareId: string, reason: string): Promise<{ stopped: boolean; warning?: string }> {
    // The wait limit counts from here, so the synchronous stop is inside it.
    const deadline = Date.now() + REVOKE_SAVE_WAIT_MS;
    const { state, durable, passRevoked } = stopShare(shareId, reason);
    if (state === "not-found") return { stopped: false };
    if (!durable) return { stopped: true };
    const saved = await beforeDeadline(durable, deadline);
    // Only a stored row can bring access back. A pass alone just runs out.
    if (!saved) {
      return { stopped: true, warning: state === "stopped-unsaved" ? REVOKE_NOT_SAVED_WARNING : PASS_REVOKE_NOT_SAVED_WARNING };
    }
    // Pinpoint checks the pass inside each write. Once it confirms the
    // revoke, nothing a guest sent before the stop can still be stored.
    return await beforeDeadline(passRevoked!, deadline) ? { stopped: true } : { stopped: true, warning: PASS_NOT_CONFIRMED_WARNING };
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

  /** Every owner response goes through here. No link before Ready. */
  function ownerShare(status: ShareStatus): ShareStatus {
    return status.ready ? status : { ...status, publicUrl: "" };
  }

  function persistentShareStatus(share: PersistentShare): ShareStatus {
    const active = shares.get(share.id)?.status;
    if (active) return ownerShare(active);
    return {
      id: share.id,
      threadId: share.threadId,
      title: share.title,
      mode: share.mode,
      tunnelMode: share.tunnelMode,
      publicUrl: "",
      localUrl: "",
      previewUrl: share.previewUrl,
      ready: false,
      startedAt: share.startedAt,
      expiresAt: share.expiresAt,
    };
  }

  /**
   * Rows may name a way in that is gone: Tailscale (removed in 0.8.0) or a
   * quick tunnel (removed in 0.10.0). Such a share is never shown, restored
   * or given guests. Reconcile revokes it on load.
   */
  function removedWayIn(share: PersistentShare): boolean {
    return !tunnelModeSchema.safeParse(share.tunnelMode).success;
  }

  /**
   * Access codes were removed in 0.11.0. An old password share is never
   * shown, restored or given guests. Reconcile revokes it on load.
   */
  function persistentShareIsCurrent(share: PersistentShare): boolean {
    return !removedWayIn(share) && !share.passwordShare && (share.expiresAt === null || share.expiresAt > Date.now());
  }

  /** A share whose chat text the owner may still read: live, stored, not revoked or expired. */
  function chatShareLive(shareId: string): boolean {
    const live = shares.get(shareId);
    if (!live || live.status.expiresAt !== null && live.status.expiresAt <= Date.now()) return false;
    try {
      const stored = storedShare(shareId);
      return Boolean(stored && persistentShareIsCurrent(stored));
    } catch {
      return false;
    }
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
    if (setupMissing(tunnelConfiguration)) {
      throw new Error(SETUP_MISSING_ERROR);
    }

    let previewUrl: string | null = restored?.previewUrl ?? null;
    if (!restored && input.mode === "review") {
      // An older Pinpoint would serve the guest preview without its CSS and scripts.
      const { plugins } = await bb.sdk.plugins.list();
      const pinpoint = plugins.find((plugin) => plugin.id === "pinpoint");
      if (pinpoint && !pinpointSupportsReview(pinpoint.version)) {
        throw new Error(PINPOINT_UPDATE_ERROR);
      }
      assertStillStored();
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
      const tunnel = await ensureTunnel(tunnelConfiguration, server, signal);
      assertStillStored();

      const startedAt = restored?.startedAt ?? Date.now();
      const expiresAt = restored
        ? restored.expiresAt
        : input.durationMinutes === 0
          ? null
          : startedAt + input.durationMinutes * 60_000;
      const path = sharePath(shareId);
      const status: ShareStatus = {
        id: shareId,
        threadId: input.threadId,
        title: threadTitle(thread),
        mode: input.mode,
        tunnelMode: "custom",
        publicUrl: `${tunnel.publicUrl}${path}`,
        localUrl: `${server.localUrl}${path}`,
        previewUrl,
        // Set from the tunnel when the share is registered, after every wait.
        ready: false,
        startedAt,
        expiresAt,
      };
      const serializeGuest = createQueue();
      // The owner's Pinpoint panel position. Every guest follows it until the
      // guest moves on its own. Guests never move the owner or each other.
      let ownerNavigation: GuestNavigation | null = previewUrl
        ? { url: previewUrl, revision: 0 }
        : null;
      // One counter for owner and guest moves, so the newest move wins.
      let navigationRevision = 0;
      // Each guest session's own position. Revoke and expiry start a new
      // epoch and clear every position.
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
      // A guest call is allowed while its session holds and no revoke
      // started a new guest epoch since the call arrived.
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
          // A revoke may land while the pass renews.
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
        // A revoke may land while the pass renews.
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
      // Live updates for every share. A review share shows the conversation
      // beside the preview.
      const view: ShareView = { renderMessage, images: new Map(), imageEpoch: 0 };
      // Reviewer chat, oldest first. The store keeps it while the share is
      // live, so a restored share shows it again.
      // Reviewers may write only on a share created with chat. A share stored
      // before 0.14.0 has no flag, so an upgrade never turns writing on.
      const guestChat = input.mode === "review" && (restored ? restored.guestChat : true);
      const chat: GuestMessage[] = guestChat
        ? shareStore.listChatMessages(shareId).map(chatGuestMessage)
        : [];
      // Aborts the owner-row work of this share when it stops.
      const ownerRows = new AbortController();
      const follower = threadFollower(input.threadId, view, () => chat);
      // Show one reviewer message in the owner's chat as an answered form
      // row. The row holds only the message id; the text stays in the store.
      const postOwnerRow = async (message: ChatMessage): Promise<void> => {
        const signal = ownerRows.signal;
        const row = new AbortController();
        const stop = () => row.abort();
        signal.addEventListener("abort", stop, { once: true });
        let answered = false;
        try {
          const latest = await bb.sdk.threads.get({ threadId: input.threadId, signal });
          // A row would wake the parent agent of a child thread. Guests still see the message.
          if (wakesParent(latest)) return;
          if (signal.aborted) return;
          const title = chatRowTitle(message.name, message.text);
          const payload = { messageId: message.id };
          const pending = bb.ui.requestInput({
            threadId: input.threadId,
            rendererId: GUEST_MESSAGE_RENDERER,
            title,
            payload,
            timeoutMs: 60_000,
            presentation: {
              label: { pending: title, completed: title },
              icon: { glyph: "MessageSquare" },
              tint: GUEST_TONE_TINTS[message.tone % GUEST_TONE_TINTS.length]!,
            },
            describeSubmission: () => ({ title, payload }),
          }, { signal: row.signal });
          void pending.catch(() => {});
          for (let attempt = 0; attempt < OWNER_ROW_LOOKUPS && !answered && !signal.aborted; attempt += 1) {
            const listed: unknown = await bb.sdk.threads.interactions.list({ threadId: input.threadId, signal });
            const rows = (Array.isArray(listed) ? listed : []) as Array<{
              id: string; origin?: { kind?: string; rendererId?: string }; payload?: { kind?: string; data?: unknown };
            }>;
            const mine = rows.find((item) => item.origin?.kind === "plugin"
              && item.origin.rendererId === GUEST_MESSAGE_RENDERER
              && (item.payload?.data as { messageId?: unknown } | undefined)?.messageId === message.id);
            if (mine) {
              await bb.sdk.threads.interactions.respond({ threadId: input.threadId, interactionId: mine.id, value: { ok: true } });
              answered = true;
            } else {
              await delay(OWNER_ROW_LOOKUP_MS, undefined, { signal });
            }
          }
          // A row that was never found must not wait as a form.
          if (!answered) row.abort();
          const outcome = await pending;
          if (outcome.outcome !== "submitted" && !signal.aborted) {
            bb.log.warn(`reviewer message row for shared session ${shareId} ended: ${outcome.reason}`);
          }
        } catch (error) {
          if (!signal.aborted) bb.log.warn(`could not show a reviewer message in the owner chat for shared session ${shareId}: ${String(error)}`);
        } finally {
          // A failed list or respond must not leave the row waiting as a form either.
          if (!answered) row.abort();
          signal.removeEventListener("abort", stop);
        }
      };
      if (previewUrl && !restored) {
        // A new review gets its pass now, so a refused preview fails here, not for guests.
        await currentPass();
        assertStillStored();
      }

      await server.addShare({
        id: shareId,
        wayIn: "custom",
        publicHost: () => new URL(status.publicUrl).host,
        expiresAt,
        reviewEnabled: input.mode === "review",
        previewUrl,
        bindGuestRequest: guestAllowed,
        follow: (listener: FollowerListener, lastEventId: string | null) => follower.join(listener, lastEventId),
        async loadImage(messageId, index, stillAllowed) {
          const allowed = guestAllowed(stillAllowed);
          if (!allowed()) throw new GuestAccessEndedError();
          // Only an image of a message in the newest shared read. A guest
          // names a message and a number, never a path.
          const epoch = view.imageEpoch;
          const source = view.images.get(messageId)?.[index];
          if (!source) return null;
          let image: SharedImage | null;
          if (source.kind === "data") {
            image = checkedImage(source.bytes);
          } else {
            if (!thread.projectId) return null;
            const read = await bb.sdk.projects.attachments.read({
              projectId: thread.projectId, path: source.path, signal: AbortSignal.timeout(10_000),
            });
            // The row may be gone, or point at another file, by the time the read ends.
            const current = view.images.get(messageId)?.[index];
            if (view.imageEpoch !== epoch || current?.kind !== "attachment" || current.path !== source.path) return null;
            image = checkedImage(read.bytes);
          }
          if (!allowed()) throw new GuestAccessEndedError();
          return image;
        },
        getState(participantRef, stillAllowed) {
          const allowed = guestAllowed(stillAllowed);
          // The conversation read starts when the request arrives, outside the
          // queue. Overlapping polls share one BB read, and the read deadline
          // counts from now. It is the follower's copy while it is fresh, else
          // one direct BB read.
          const conversationRead = allowed() ? follower.load() : null;
          void conversationRead?.catch(() => {});
          return serializeGuest(async () => {
            // A request that waited here must not touch a share that ended.
            if (!allowed()) throw new GuestAccessEndedError();
            await syncOwnerNavigation();
            const [latestThread, pinpointRows, conversationState] = await Promise.all([
              previewUrl ? bb.sdk.threads.get({ threadId: input.threadId }) : null,
              loadGuestRows(participantRef, allowed),
              conversationRead ?? { messages: [], maxSeq: 0, status: "" },
            ]);
            // Access may have ended while BB answered.
            if (!allowed()) throw new GuestAccessEndedError();
            const { localUrl: _localUrl, ...publicShare } = status;
            const ownError = proxyErrors.get(participantRef);
            if (ownError && ownError.expiresAt > 0 && Date.now() >= ownError.expiresAt) {
              proxyErrors.delete(participantRef);
            }
            return {
              share: publicShare,
              thread: { status: latestThread?.status ?? conversationState.status },
              messages: mergeChat(guestMessages(conversationState.messages), chat),
              maxSeq: conversationState.maxSeq,
              pinpointRows,
              navigation: (() => { const own = navigationFor(participantRef); return own ? { ...own } : null; })(),
              proxyError: proxyErrors.get(participantRef)?.message ?? null,
            };
          });
        },
        ...(guestChat ? {
          async postMessage(message: GuestChatInput, stillAllowed: StillAllowed): Promise<GuestMessage | null> {
            const allowed = guestAllowed(stillAllowed);
            // No await before the write: each check holds when the row is stored.
            if (disposed || !shares.has(shareId) || (status.expiresAt !== null && status.expiresAt <= Date.now()) || !allowed()) {
              throw new GuestAccessEndedError();
            }
            const result = shareStore.addChatMessage({
              id: `gm_${randomBytes(12).toString("base64url")}`,
              shareId,
              guestId: message.guestId,
              clientId: message.clientId,
              text: redactSecrets(message.text),
              createdAt: Date.now(),
              admit: message.admit,
            });
            if (result.status === "gone") throw new GuestAccessEndedError();
            if (result.status === "full") throw new GuestChatFullError();
            if (result.status === "refused") return null;
            const shown = chatGuestMessage(result.message);
            if (result.status === "created") {
              chat.push(shown);
              follower.chatChanged();
              void postOwnerRow(result.message);
            }
            return shown;
          },
        } : {}),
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
                // A request that outlives a revoke writes nothing.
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
      assertStillStored();
      shareStore.save({
        id: shareId,
        threadId: input.threadId,
        title: status.title,
        mode: input.mode,
        savedBefore012: false,
        tunnelMode: "custom",
        publicUrl: status.publicUrl,
        passwordShare: false,
        previewUrl,
        startedAt,
        expiresAt,
        reviewRef,
        guestChat,
      });
      const expiryTimer = expiresAt === null ? null : armExpiry(shareId, expiresAt);
      status.ready = tunnelState.ready;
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
        follower,
        ownerRows,
      });
      shareIdByThread.set(input.threadId, shareId);
      bb.log.info(`sharing thread ${status.threadId}`);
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
      await stopUnusedInfrastructure();
      throw error;
    }
  }

  /** Fail fast before the owner is asked. A missing cloudflared fails at spawn. */
  async function assertSetup(): Promise<void> {
    if (setupMissing(normalizeTunnelConfiguration(await settings.get()))) throw new Error(SETUP_MISSING_ERROR);
  }

  /**
   * Ask the owner in the thread composer before a share opens. Every share
   * is public, so every new start asks.
   * No answer in five minutes, a cancel, or anything but `approve: true` is no.
   * shortcut: an agent in the thread can answer this form with
   * `bb thread interactions respond`, or call the RPC through
   * `bb plugin rpc call`. Closing that needs an owner-only answer in BB Core.
   */
  async function confirmPublicStart(threadId: string, signal?: AbortSignal): Promise<void> {
    const result = await bb.ui.requestInput({
      threadId,
      rendererId: PUBLIC_CONFIRM_RENDERER,
      title: "Open a public share link",
      payload: {},
      timeoutMs: PUBLIC_CONFIRM_TIMEOUT_MS,
      describeSubmission: (value) => ({
        title: isApproval(value) ? "Approved a public share link" : "Denied a public share link",
      }),
    }, { signal });
    if (signal?.aborted) throw new Error(START_CANCELLED);
    if (result.outcome !== "submitted" || !isApproval(result.value)) {
      throw new Error("The owner did not approve the share.");
    }
  }

  /**
   * Add a named guest and return its one-time link. The secret is in the
   * URL fragment, so it never reaches a server log. Only its hash is stored.
   */
  function addGuest(input: { shareId: string; name: string; role: GuestRole }): {
    guest: ShareGuest;
    link: string;
  } {
    const stored = storedShare(input.shareId);
    if (!stored || !persistentShareIsCurrent(stored)) {
      throw new Error("This share is not live. Start a new share first.");
    }
    // No invite link while preparing. It would name a link that does not answer yet.
    if (!persistentShareStatus(stored).ready) {
      throw new Error("The share is still preparing. Add guests once it is Ready.");
    }
    const secret = randomBytes(32).toString("base64url");
    // Pinpoint accepts [A-Za-z0-9._:-] in a participant id, so no underscore.
    const guest: ShareGuest = {
      id: `guest-${randomBytes(16).toString("hex")}`,
      name: input.name,
      role: input.role,
      createdAt: Date.now(),
      redeemedAt: null,
    };
    shareStore.addGuest({ ...guest, shareId: input.shareId, inviteHash: hashSecret(secret) });
    const { publicUrl } = persistentShareStatus(stored);
    bb.log.info(`added guest ${guest.id} to shared session ${input.shareId}`);
    return { guest, link: `${publicUrl}#invite=${secret}` };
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
    bb.realtime.publish("session-share", { shareId: input.shareId, threadId: stored.threadId, state: "guest-removed" });
    // A review that is not restored yet cannot renew its pass, so this
    // cannot confirm that Pinpoint ended a call the guest already sent.
    const confirmed = active ? await active.cutOffGuests() : !stored.previewUrl;
    return confirmed ? { removed: true } : { removed: true, warning: CUT_OFF_NOT_CONFIRMED_WARNING };
  }

  function listGuests(shareId: string): ShareGuest[] {
    return storedShare(shareId) ? shareStore.listGuests(shareId) : [];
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
      // Guest calls already queued end here. A follower holds a BB
      // subscription. None may outlive the plugin.
      share.endGuestActions();
      share.follower.stop();
      share.ownerRows.abort();
    }
    shares.clear();
    shareIdByThread.clear();
    const server = guestServer;
    const tunnel = tunnelState.handle;
    guestServer = null;
    Object.assign(tunnelState, { handle: null, host: null, ready: false, retryCount: 0 });
    recovery?.abort();
    await Promise.allSettled([
      teardown,
      ...(tunnel ? [tunnel.stop()] : []),
      ...(server ? [server.close()] : []),
    ]);
    bb.log.info(`stopped session-share runtime: ${reason}`);
  }

  bb.rpc.register(rpcContract, {
    async status({ threadId }) {
      // Read the share after the last await, so its Ready state is current.
      const unavailableReason = await setupProblem(normalizeTunnelConfiguration(await settings.get()));
      const share = currentThreadShare(threadId);
      return {
        share,
        unavailableReason,
        pinpointTargetUrl: share?.previewUrl ?? null,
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
      await assertSetup();
      // Do not wait for the owner here: BB Connect ends an RPC with no answer
      // after 30 seconds. The confirm runs on its own; the dialog shows it.
      const pending = addPending(threadId);
      const current = () => !disposed && !pending.controller.signal.aborted && pendingStarts.get(threadId) === pending;
      const signal = () => bb.realtime.publish("session-share", { shareId: null, threadId, state: "pending" });
      void (async () => {
        const approved = await confirmPublicStart(threadId, pending.controller.signal).then(() => true, () => false);
        await serialize(async () => {
          // Cancelled, replaced or restarted while the owner answered: open nothing.
          if (!current()) return;
          if (!approved) {
            pendingStarts.delete(threadId);
            return;
          }
          try {
            // A cancel or a newer start or stop aborts this one at its next step.
            await startShare(input, undefined, pending.controller.signal);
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
      // A start already opening its way in closes it at its next step.
      return { cancelled: supersedePending(threadId) };
    },
    list() {
      return { shares: listKnownShares() };
    },
    addGuest(input) {
      return addGuest(input);
    },
    guests({ shareId }) {
      return { guests: listGuests(shareId) };
    },
    removeGuest(input) {
      return removeGuest(input);
    },
    chatMessage({ messageId }, context) {
      // Only the owner's own app reads the text. Other plugins see the row id
      // in interaction events, and an id is not a credential.
      if (context.experimental_caller.kind !== "client") return { message: null };
      const message = shareStore.getChatMessage(messageId);
      if (!message || !chatShareLive(message.shareId)) return { message: null };
      return { message: { name: message.name, text: message.text, tone: message.tone } };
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
  /** True once the share's link answers. Polls, so the CLI prints a link only when it works. */
  async function waitForReady(shareId: string, signal?: AbortSignal): Promise<boolean> {
    for (let waited = 0; waited < CLI_READY_WAIT_MS && !signal?.aborted; waited += 500) {
      const share = shares.get(shareId);
      if (!share) return false;
      if (share.status.ready) return true;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return shares.get(shareId)?.status.ready === true;
  }

  function describeShare(share: ShareStatus, guests: ShareGuest[] = []): string {
    const expiry =
      share.expiresAt === null
        ? "until revoked"
        : `expires in ~${Math.max(0, Math.round((share.expiresAt - Date.now()) / 60_000))} min`;
    return [
      `"${share.title}" (${share.mode})`,
      // No link while preparing: a browser that opens it too early can cache a miss.
      share.ready
        ? "  Access: one personal invite link per guest. Run `bb session-share guest --name <name>` to add one."
        : "  Access: add guests once the share is Ready.",
      `  ${share.ready ? "Ready" : "Preparing…"} · ${expiry}`,
      ...guests.map((guest) =>
        `  Guest: ${guest.name} (${guest.role}) · ${guest.redeemedAt ? "joined" : "link not opened yet"} · ${guest.id}`),
    ].join("\n");
  }

  bb.cli.register({
    name: "session-share",
    summary: "Create and manage private links to a bb session, one invite per guest",
    commands: [
      {
        name: "start",
        summary: "Start a share for a thread and wait for Ready. Then add guests to get links.",
        usage: "bb session-share start [<thread-id>] [--minutes N|0] [--mode view|review]",
      },
      { name: "list", summary: "List stored shares.", usage: "bb session-share list" },
      { name: "status", summary: "Show the stored share for a thread and its guests.", usage: "bb session-share status [<thread-id>]" },
      {
        name: "guest",
        summary: "Add a named guest and print its one-time link, or `guest remove` one guest; its sessions, preview and unused link end at once.",
        usage: "bb session-share guest [<thread-id>] --name <name> [--role viewer|reviewer] | bb session-share guest remove [<thread-id>] <guest-id-or-name>",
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
        "  bb session-share start [<thread-id>] [--minutes N|0] [--mode view|review]",
        "  bb session-share list",
        "  bb session-share status [<thread-id>]",
        "  bb session-share guest [<thread-id>] --name <name> [--role viewer|reviewer]",
        "  bb session-share guest remove [<thread-id>] <guest-id-or-name>",
        "  bb session-share stop [<thread-id>]",
        "",
        "Thread id defaults to the current thread. Duration is 15–525600 minutes, or 0 for until revoked (default 60).",
        "Guests see messages only. Secrets are removed on the server. This is a safety net, not a guarantee.",
        "Each guest link works once and is shown once. Only its hash is stored. Role defaults to viewer.",
        "Every start is public and waits for the owner to approve in the thread.",
        `Sharing needs your Cloudflare custom hostname and tunnel token. Setup guide: ${SETUP_PAGE}`,
      ].join("\n");
      try {
        if (!command || command === "help" || command === "--help" || command === "-h") {
          return { exitCode: 0, stdout: help };
        }
        if (command === "start") {
          // A removed flag fails first, with or without a thread.
          if (Object.keys(flags).some((flag) => flag === "detail" || flag.startsWith("detail="))) return { exitCode: 2, stderr: "--detail was removed in 0.13.0. Guests see messages only.\n" };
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
          if ("tunnel" in flags) return { exitCode: 2, stderr: "--tunnel was removed in 0.10.0. Sharing uses your custom hostname only.\n" };
          await assertSetup();
          // The CLI may wait: its timeout is far longer than the confirm.
          // Like the dialog, a later start or stop for the thread supersedes it.
          const pending = addPending(threadId);
          const abort = () => pending.controller.abort();
          ctx.signal?.addEventListener("abort", abort, { once: true });
          if (ctx.signal?.aborted) abort();
          try {
            await confirmPublicStart(threadId, pending.controller.signal);
            // The caller gave up while the owner answered: open nothing.
            const share = await serialize(() =>
              startShare({ threadId, durationMinutes, mode }, undefined, pending.controller.signal));
            if (!(await waitForReady(share.id, ctx.signal))) {
              return {
                exitCode: 1,
                stdout: `Share started.\n${describeShare(shares.get(share.id)?.status ?? share)}`,
                stderr: `The link did not answer within ${CLI_READY_WAIT_MS / 1_000} seconds. It keeps checking. Run \`bb session-share status\` to see when it is Ready, then add guests.`,
              };
            }
            return { exitCode: 0, stdout: `Share started.\n${describeShare(shares.get(share.id)!.status)}` };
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
          const problem = await setupProblem(normalizeTunnelConfiguration(await settings.get()));
          const persisted = storedShareByThread(threadId);
          const status =
            persisted && persistentShareIsCurrent(persisted)
              ? persistentShareStatus(persisted)
              : null;
          return {
            exitCode: 0,
            stdout: `${status ? describeShare(status, listGuests(status.id)) : "No stored share for that thread."}\nSharing: ${problem ? `not available. ${problem} Setup guide: ${SETUP_PAGE}` : "available"}`,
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
        if (command === "guest") {
          if ("login" in flags) return { exitCode: 2, stderr: "--login was removed in 0.8.0. Use --name to make an invite link.\n" };
          const threadId = positionals[0] ?? ctx.threadId;
          if (!threadId) return { exitCode: 1, stderr: "No thread id." };
          const name = (flags.name ?? "").trim();
          if (!name || name.length > 60) return { exitCode: 1, stderr: "Pass --name with 1 to 60 characters." };
          const role = guestRoleSchema.safeParse(flags.role ?? "viewer");
          if (!role.success) return { exitCode: 1, stderr: "--role must be viewer or reviewer." };
          const shareId = shareIdForThread(threadId);
          if (!shareId) return { exitCode: 1, stderr: "No stored share for that thread." };
          const { guest, link } = addGuest({ shareId, name, role: role.data });
          return {
            exitCode: 0,
            stdout: `Guest added: ${guest.name} (${guest.role})\n  Link: ${link}\n  The link works once and is shown once. Send it only to ${guest.name}.`,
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
      if (removedWayIn(persisted)) {
        const removed = String(persisted.tunnelMode) === "quick" ? "Cloudflare quick tunnel" : "Tailscale way in";
        bb.log.warn(`revoking shared session ${persisted.id}: its ${removed} was removed`);
        stopShare(persisted.id, `${removed} removed`);
        continue;
      }
      if (persisted.passwordShare) {
        bb.log.warn(`revoking shared session ${persisted.id}: access codes were removed`);
        stopShare(persisted.id, "access codes removed");
        continue;
      }
      if (persisted.expiresAt !== null && persisted.expiresAt <= now) {
        stopShare(persisted.id, "expired while runtime was stopped");
        continue;
      }
      // A review share from before 0.12.0 showed only the preview. 0.12.0
      // added the conversation, so it ends and the owner starts it anew.
      if (persisted.savedBefore012 && persisted.mode === "review") {
        bb.log.warn(`revoking shared session ${persisted.id}: review shares from before 0.12.0 end on upgrade`);
        stopShare(persisted.id, "review share from before 0.12.0");
        continue;
      }
      if (shares.has(persisted.id)) continue;
      try {
        await startShare(
          {
            threadId: persisted.threadId,
            durationMinutes: 0,
            // A share stored at `tools` or `changes` restores as messages only.
            mode: persisted.mode,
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
    disposed = true;
    for (const pending of pendingStarts.values()) pending.controller.abort();
    pendingStarts.clear();
    if (revokeTimer) clearTimeout(revokeTimer);
    revokeTimer = null;
    await serialize(async () => stopAll("plugin disposed"));
  });
}
