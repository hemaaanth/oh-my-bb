import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract, type ShareMode, type ShareStatus, type TunnelMode } from "./contract.js";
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
import {
  SHARE_MIGRATIONS,
  createShareStore,
  discardFreedPlaintext,
  scrubPending,
  type PersistentShare,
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
}

interface TunnelState {
  handle: TunnelHandle | null;
  ready: boolean;
  retryCount: number;
}

const pinpointGuestPassOutputSchema = z.object({ reviewRef: z.string(), pass: z.string(), expiresAt: z.number() });
const pinpointOkOutputSchema = z.object({ ok: z.literal(true) });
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
  return thread.title?.trim() || thread.titleFallback?.trim() || "Shared session";
}

function sharePath(shareId: string): string {
  return `/s/${encodeURIComponent(shareId)}/`;
}

function normalizeTunnelConfiguration(configuration: {
  cloudflaredPath: string;
  customHostname: string;
  tunnelToken?: string;
}): {
  cloudflaredPath: string;
  customHostname: string;
  tunnelToken: string;
} {
  return {
    cloudflaredPath: configuration.cloudflaredPath.trim() || "cloudflared",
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
/** A Pinpoint pass revoke that has not reached Pinpoint yet. Key suffix: the reviewRef. */
const PASS_REVOKE_PREFIX = "pass-revoke:";
const PASS_REVOKE_RETRY_FIRST_MS = 1_000;
const PASS_REVOKE_RETRY_MAX_MS = 5 * 60_000;
const PASS_REVOKE_TIMEOUT_MS = 15_000;
/** At most this many revoke calls wait for Pinpoint at once. The queue itself has no cap. */
export const MAX_PASS_REVOKES_IN_FLIGHT = 8;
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
/** A revoke result waits at most this long for the pass revoke to reach disk. */
const PASS_REVOKE_SAVE_WAIT_MS = 5_000;
const REVOKE_UNSAVED_WARNING =
  "Guest access is closed, but the revoke could not be saved to disk yet. The plugin keeps retrying.";
const PASS_REVOKE_UNSAVED_WARNING =
  "The Pinpoint guest pass revoke could not be saved to disk yet. The plugin keeps retrying. If BB restarts first, the pass stays valid until it expires within the hour.";
type StopResult = {
  state: "not-found" | "stopped" | "stopped-unsaved";
  /** Resolves true once the pass revoke is on disk or delivered. Absent when the share held no pass. */
  passRevokeSaved?: Promise<boolean>;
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

  // A revoke or expiry whose row delete failed. The id maps to its revoke
  // marker write. Access is already closed. Reads and restores skip these
  // rows, and a timer retries the delete with backoff.
  // The marker lives in kv (bb.db), not in data.db, so it survives a busy or
  // failing plugin database and a restart.
  // shortcut: a marker write that also fails leaves only the in-memory record;
  // a restart before the retry succeeds could then restore the row. Add a
  // third store if that ever matters.
  const pendingDeletes = new Map<string, Promise<void>>();
  let deleteTimer: NodeJS.Timeout | null = null;
  let deleteAttempt = 0;
  let disposed = false;
  const markerKey = (shareId: string) => `${REVOKE_MARKER_PREFIX}${shareId}`;
  const deleteStoredRow = (shareId: string): boolean => {
    try {
      shareStore.delete(shareId);
    } catch (error) {
      bb.log.warn(`could not remove shared session ${shareId} from disk: ${String(error)}`);
      return false;
    }
    const marker = pendingDeletes.get(shareId);
    if (marker) {
      pendingDeletes.delete(shareId);
      void marker
        .then(() => bb.storage.kv.delete(markerKey(shareId)))
        .catch((error) => bb.log.warn(`could not clear the revoke marker for ${shareId}: ${String(error)}`));
    }
    return true;
  };
  const scheduleDeleteRetry = (): void => {
    if (deleteTimer || disposed || pendingDeletes.size === 0) return;
    const wait = Math.min(DELETE_RETRY_MAX_MS, DELETE_RETRY_FIRST_MS * 2 ** deleteAttempt);
    deleteTimer = setTimeout(() => {
      deleteTimer = null;
      for (const shareId of [...pendingDeletes.keys()]) deleteStoredRow(shareId);
      if (pendingDeletes.size === 0) {
        deleteAttempt = 0;
        bb.log.info("removed revoked shared sessions from disk");
        return;
      }
      deleteAttempt += 1;
      scheduleDeleteRetry();
    }, wait);
    deleteTimer.unref?.();
  };
  const markDeletePending = (shareId: string): void => {
    if (!pendingDeletes.has(shareId)) {
      pendingDeletes.set(
        shareId,
        bb.storage.kv
          .set(markerKey(shareId), { revokedAt: Date.now() })
          .catch((error) => bb.log.warn(`could not record the revoke of ${shareId}: ${String(error)}`)),
      );
    }
    scheduleDeleteRetry();
  };
  // Finish deletes that a previous runtime could not complete.
  try {
    for (const key of await bb.storage.kv.list(REVOKE_MARKER_PREFIX)) {
      const shareId = key.slice(REVOKE_MARKER_PREFIX.length);
      pendingDeletes.set(shareId, Promise.resolve());
      deleteStoredRow(shareId);
    }
  } catch (error) {
    bb.log.warn(`could not read revoke markers: ${String(error)}`);
  }
  scheduleDeleteRetry();
  // Stored rows without the revoked ones. Use these for every read that can
  // show, restore, or reuse a share.
  const storedShare = (shareId: string) => {
    const share = shareStore.get(shareId);
    return share && !pendingDeletes.has(share.id) ? share : null;
  };
  const storedShareByThread = (threadId: string) => {
    const share = shareStore.getByThread(threadId);
    return share && !pendingDeletes.has(share.id) ? share : null;
  };
  const storedShares = () => shareStore.list().filter((share) => !pendingDeletes.has(share.id));

  // Pinpoint pass revokes that have not reached Pinpoint yet. Each is also in
  // kv, so a restart retries it. No count cap: an entry is dropped only when
  // it is delivered or older than PASS_REVOKE_MAX_AGE_MS, so no live pass
  // loses its revoke. `durable` is true once the kv write succeeded; `saving`
  // is the kv write in progress. Each entry keeps its own backoff for sends
  // (`sendAt`) and for kv writes (`saveAt`), so a failing entry never blocks
  // a healthy one. `delivered` resolves when Pinpoint accepts the revoke.
  type PassRevoke = {
    queuedAt: number;
    durable: boolean;
    saving: Promise<boolean> | null;
    saveFailures: number;
    saveAt: number;
    sendFailures: number;
    sendAt: number;
    delivered: PromiseWithResolvers<true>;
  };
  const newPassRevoke = (queuedAt: number, durable: boolean, sendAt: number): PassRevoke =>
    ({ queuedAt, durable, saving: null, saveFailures: 0, saveAt: 0, sendFailures: 0, sendAt, delivered: Promise.withResolvers<true>() });
  const passRevokeBackoff = (failures: number) =>
    Math.min(PASS_REVOKE_RETRY_MAX_MS, PASS_REVOKE_RETRY_FIRST_MS * 2 ** Math.max(0, failures - 1));
  const pendingPassRevokes = new Map<string, PassRevoke>();
  // Revokes waiting for Pinpoint now. Bounded by MAX_PASS_REVOKES_IN_FLIGHT.
  const passRevokesInFlight = new Set<string>();
  let passRevokeTimer: NodeJS.Timeout | null = null;
  let passRevokeTimerAt = Number.POSITIVE_INFINITY;
  // True while the startup read of stored revokes has not succeeded yet.
  let storedPassRevokesUnread = true;
  let storedPassRevokeReadFailures = 0;
  let storedPassRevokeReadAt = 0;
  const passRevokeKey = (reviewRef: string) => `${PASS_REVOKE_PREFIX}${reviewRef}`;
  const savePassRevoke = (reviewRef: string, entry: PassRevoke): Promise<boolean> => {
    if (entry.durable) return Promise.resolve(true);
    if (entry.saving) return entry.saving;
    const saving = bb.storage.kv.set(passRevokeKey(reviewRef), { queuedAt: entry.queuedAt }).then(
      () => {
        entry.durable = true;
        return true;
      },
      (error: unknown) => {
        bb.log.warn(`could not save a pending Pinpoint pass revoke; retrying: ${String(error)}`);
        entry.saveFailures += 1;
        entry.saveAt = Date.now() + passRevokeBackoff(entry.saveFailures);
        return false;
      },
    );
    entry.saving = saving;
    void saving.then(() => {
      if (entry.saving === saving) entry.saving = null;
      armPassRevokeTimer();
    });
    return saving;
  };
  const dropPassRevoke = (reviewRef: string): void => {
    const entry = pendingPassRevokes.get(reviewRef);
    if (!entry) return;
    pendingPassRevokes.delete(reviewRef);
    // Clear the key after any write in progress. Deleting a key that was
    // never written is harmless.
    void Promise.resolve(entry.saving)
      .then(() => bb.storage.kv.delete(passRevokeKey(reviewRef)))
      .catch((error) => bb.log.warn(`could not clear a delivered Pinpoint pass revoke: ${String(error)}`));
  };
  const trimPassRevokes = (now = Date.now()): void => {
    for (const [reviewRef, entry] of pendingPassRevokes) {
      if (now - entry.queuedAt < PASS_REVOKE_MAX_AGE_MS || passRevokesInFlight.has(reviewRef)) continue;
      bb.log.warn("dropped an undelivered Pinpoint pass revoke; its pass has expired");
      dropPassRevoke(reviewRef);
    }
  };
  /** The next time a send, a kv write or the stored read is due. */
  const nextPassRevokeWake = (): number => {
    let at = storedPassRevokesUnread ? storedPassRevokeReadAt : Number.POSITIVE_INFINITY;
    // With every slot busy, a finished call pumps again. No timer is needed.
    const slotFree = passRevokesInFlight.size < MAX_PASS_REVOKES_IN_FLIGHT;
    for (const [reviewRef, entry] of pendingPassRevokes) {
      if (slotFree && !passRevokesInFlight.has(reviewRef)) at = Math.min(at, entry.sendAt);
      if (!entry.durable && !entry.saving) at = Math.min(at, entry.saveAt);
    }
    return at;
  };
  const armPassRevokeTimer = (): void => {
    if (disposed) return;
    const at = nextPassRevokeWake();
    if (passRevokeTimer && passRevokeTimerAt <= at) return;
    if (passRevokeTimer) clearTimeout(passRevokeTimer);
    passRevokeTimer = null;
    passRevokeTimerAt = Number.POSITIVE_INFINITY;
    if (at === Number.POSITIVE_INFINITY) return;
    passRevokeTimerAt = at;
    passRevokeTimer = setTimeout(() => {
      passRevokeTimer = null;
      passRevokeTimerAt = Number.POSITIVE_INFINITY;
      void tickPassRevokes();
    }, Math.max(0, at - Date.now()));
    passRevokeTimer.unref?.();
  };
  async function tickPassRevokes(): Promise<void> {
    if (disposed) return;
    if (storedPassRevokesUnread && storedPassRevokeReadAt <= Date.now()) await readStoredPassRevokes();
    trimPassRevokes();
    const now = Date.now();
    for (const [reviewRef, entry] of pendingPassRevokes) {
      if (!entry.durable && !entry.saving && entry.saveAt <= now) void savePassRevoke(reviewRef, entry);
    }
    pumpPassRevokes();
  }
  /** Fill free slots with any due revoke, up to MAX_PASS_REVOKES_IN_FLIGHT at once. */
  const pumpPassRevokes = (): void => {
    const now = Date.now();
    for (const [reviewRef, entry] of pendingPassRevokes) {
      if (passRevokesInFlight.size >= MAX_PASS_REVOKES_IN_FLIGHT) break;
      if (passRevokesInFlight.has(reviewRef) || entry.sendAt > now) continue;
      void attemptPassRevoke(reviewRef);
    }
    armPassRevokeTimer();
  };
  async function attemptPassRevoke(reviewRef: string): Promise<void> {
    const entry = pendingPassRevokes.get(reviewRef);
    // One attempt per review at a time, and a bounded number in total.
    if (disposed || !entry || passRevokesInFlight.has(reviewRef)) return;
    if (passRevokesInFlight.size >= MAX_PASS_REVOKES_IN_FLIGHT) {
      // It runs when a slot frees.
      armPassRevokeTimer();
      return;
    }
    passRevokesInFlight.add(reviewRef);
    try {
      await bb.sdk.plugins.callRpc({
        pluginId: "pinpoint", method: "revokeGuestPass", input: { reviewRef }, outputSchema: pinpointOkOutputSchema,
        // A hanging Pinpoint counts as a failure, so the revoke is retried.
        signal: AbortSignal.timeout(PASS_REVOKE_TIMEOUT_MS),
      });
      dropPassRevoke(reviewRef);
      entry.delivered.resolve(true);
    } catch (error) {
      bb.log.warn(`could not revoke the Pinpoint guest pass; retrying: ${String(error)}`);
      entry.sendFailures += 1;
      entry.sendAt = Date.now() + passRevokeBackoff(entry.sendFailures);
    } finally {
      passRevokesInFlight.delete(reviewRef);
    }
    // The freed slot goes to any due revoke, not only the first in line.
    pumpPassRevokes();
  }
  /** Load revokes that a previous runtime could not deliver. A failed read is retried. */
  async function readStoredPassRevokes(): Promise<void> {
    try {
      const stored: Array<{ reviewRef: string; queuedAt: number }> = [];
      for (const key of await bb.storage.kv.list(PASS_REVOKE_PREFIX)) {
        const value = await bb.storage.kv.get<{ queuedAt?: unknown } | null>(key);
        // A bad timestamp counts as new, so it is kept for the full age.
        const queuedAt = typeof value?.queuedAt === "number" && value.queuedAt <= Date.now() ? value.queuedAt : Date.now();
        stored.push({ reviewRef: key.slice(PASS_REVOKE_PREFIX.length), queuedAt });
      }
      // The first send waits one backoff step, not during startup.
      const sendAt = Date.now() + PASS_REVOKE_RETRY_FIRST_MS;
      for (const { reviewRef, queuedAt } of stored) {
        if (!pendingPassRevokes.has(reviewRef)) pendingPassRevokes.set(reviewRef, newPassRevoke(queuedAt, true, sendAt));
      }
      storedPassRevokesUnread = false;
    } catch (error) {
      bb.log.warn(`could not read pending Pinpoint pass revokes; retrying: ${String(error)}`);
      storedPassRevokeReadFailures += 1;
      storedPassRevokeReadAt = Date.now() + passRevokeBackoff(storedPassRevokeReadFailures);
    }
  }
  await readStoredPassRevokes();
  trimPassRevokes();
  armPassRevokeTimer();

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
      onLockout: (shareId, lockedUntil) => {
        const share = shares.get(shareId);
        if (!share) return;
        share.status.lockedUntil = lockedUntil;
        share.endGuestActions();
        bb.log.warn(`shared session ${shareId} locked after repeated wrong access codes`);
        bb.realtime.publish("session-share", {
          shareId,
          threadId: share.status.threadId,
          state: "locked",
        });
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

  async function ensureTunnel(
    mode: TunnelMode,
    configuration: {
      cloudflaredPath: string;
      customHostname: string;
      tunnelToken: string;
    },
    localUrl: string,
  ): Promise<TunnelHandle> {
    const state = tunnelState[mode];
    if (state.handle) return state.handle;
    const tunnel = await startCloudflareTunnel({
      cloudflaredPath: configuration.cloudflaredPath,
      localUrl,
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
      guestServer.tunnelUrl,
    );
    for (const share of quickShares) {
      share.status.publicUrl = `${replacement.publicUrl}${sharePath(share.status.id)}`;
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
          guestServer.tunnelUrl,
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
  function stopUnusedInfrastructure(mode: TunnelMode): Promise<void> {
    const stops: Promise<unknown>[] = [];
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
        stops.push(tunnel.stop().catch((error) =>
          bb.log.warn(`could not stop ${mode} tunnel: ${String(error)}`),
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
    const done = Promise.all(stops).then(() => undefined);
    teardown = Promise.all([teardown, done]).then(() => undefined);
    return done;
  }

  /**
   * Ends a review's Pinpoint guest pass and tombstones the review. Runs after
   * guest access is already cut, and never waits: a slow or missing Pinpoint
   * must not delay the cut-off. A failed revoke stays queued in kv and is
   * retried with backoff, also after a restart.
   *
   * Resolves true once the revoke is on disk or delivered. False means a
   * restart now would lose it; the caller reports that to the owner.
   */
  function revokeGuestPass(reviewRef: string): Promise<boolean> {
    let entry = pendingPassRevokes.get(reviewRef);
    if (!entry) {
      entry = newPassRevoke(Date.now(), false, 0);
      pendingPassRevokes.set(reviewRef, entry);
    }
    const saving = savePassRevoke(reviewRef, entry);
    const sending = attemptPassRevoke(reviewRef);
    const { delivered } = entry;
    return new Promise<boolean>((resolve) => {
      // Delivery settles the wait, even while the kv write is still pending.
      void delivered.promise.then(resolve);
      void saving.then((saved) => {
        if (saved) resolve(true);
        // Not on disk. A delivery in this first send has resolved true above.
        else void sending.then(() => resolve(false));
      });
    });
  }

  /**
   * Revoke a share. It cuts access and persists the revoke at once, without
   * the owner queue, so a slow start never delays it. Dropping the unused
   * tunnel and server handles runs in queue order, so it cannot race a start
   * for the port; the slow stop itself is tracked by `teardown`.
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
    const saved = deleteStoredRow(shareId);
    if (!saved) markDeletePending(shareId);
    bb.log.info(`stopped shared session ${shareId}: ${reason}`);
    // Access is already cut. Only review shares hold a Pinpoint pass.
    // `||`, not `??`: an older row stores "" for its reviewRef.
    const reviewRef = persisted?.reviewRef || current?.reviewRef || "";
    const passRevokeSaved =
      (current?.status.previewUrl ?? persisted?.previewUrl) && reviewRef ? revokeGuestPass(reviewRef) : undefined;
    bb.realtime.publish("session-share", {
      shareId,
      threadId,
      state: "stopped",
    });
    if (current) {
      const mode = current.status.tunnelMode;
      // Drop the handles in queue order, but do not hold the queue while they
      // stop. A later start awaits `teardown` before it reuses the port.
      void serialize(async () => {
        void stopUnusedInfrastructure(mode);
      });
    }
    return { state: saved ? "stopped" : "stopped-unsaved", ...(passRevokeSaved ? { passRevokeSaved } : {}) };
  }

  /**
   * Owner-facing revoke. Access closes before this waits. It then waits
   * briefly for the pass revoke to reach disk and reports any revoke that is
   * not yet durable.
   */
  async function revokeShare(shareId: string, reason: string): Promise<{ stopped: boolean; warning?: string }> {
    // The wait limit counts from here, so the synchronous stop is inside it.
    const deadline = Date.now() + PASS_REVOKE_SAVE_WAIT_MS;
    const { state, passRevokeSaved } = stopShare(shareId, reason);
    if (state === "not-found") return { stopped: false };
    const warnings = state === "stopped-unsaved" ? [REVOKE_UNSAVED_WARNING] : [];
    if (passRevokeSaved) {
      let timer: NodeJS.Timeout | undefined;
      const passSaved = await Promise.race([
        passRevokeSaved,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (!passSaved) warnings.push(PASS_REVOKE_UNSAVED_WARNING);
    }
    return warnings.length > 0 ? { stopped: true, warning: warnings.join(" ") } : { stopped: true };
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
  ): Promise<ShareStatus> {
    if (restored && shares.has(restored.id)) {
      return shares.get(restored.id)!.status;
    }
    if (!restored) {
      const previousShare = shareStore.getByThread(input.threadId);
      // A revoked row still holds the thread's slot on disk until it is gone.
      const removed = !previousShare
        || (pendingDeletes.has(previousShare.id)
          ? deleteStoredRow(previousShare.id)
          : stopShare(previousShare.id, "replaced for thread").state !== "stopped-unsaved");
      if (!removed) {
        throw new Error("The previous share for this thread is still being removed. Try again shortly.");
      }
    }
    // A revoke may land during any await of a restore. Check the stored row
    // before each step that opens something, and again before saving.
    const assertStillStored = () => {
      if (restored && !storedShare(restored.id)) {
        throw new Error("This shared session was revoked while it was restoring.");
      }
    };

    // One admission limit for new and restored shares.
    if (shares.size >= MAX_LIVE_SHARES) {
      throw new Error(`Stop a shared session first. At most ${MAX_LIVE_SHARES} can be live.`);
    }
    const configuration = await settings.get();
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
        server.tunnelUrl,
      );

      const startedAt = restored?.startedAt ?? Date.now();
      const expiresAt = restored
        ? restored.expiresAt
        : input.durationMinutes === 0
          ? null
          : startedAt + input.durationMinutes * 60_000;
      // A restored share keeps its stored hash. Its code is never shown again.
      const accessCode = restored ? null : generateAccessCode();
      const path = sharePath(shareId);
      const status: ShareStatus = {
        id: shareId,
        threadId: input.threadId,
        title: threadTitle(thread),
        mode: input.mode,
        tunnelMode: input.tunnelMode,
        publicUrl: `${tunnel.publicUrl}${path}`,
        localUrl: `${server.localUrl}${path}`,
        previewUrl,
        ready: tunnelState[input.tunnelMode].ready,
        startedAt,
        expiresAt,
        lockedUntil: null,
      };
      const serializeGuest = createQueue();
      // The owner's Pinpoint panel position. Every guest follows it until the
      // guest moves on its own. Guests never move the owner or each other.
      let ownerNavigation: GuestNavigation | null = previewUrl
        ? { url: previewUrl, revision: 0 }
        : null;
      // One counter for owner and guest moves, so the newest move wins.
      let navigationRevision = 0;
      // Each guest session's own position. Rotate, lockout, revoke and expiry
      // start a new epoch and clear every position.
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
      // True once the share is in `shares`. A stop removes it from there.
      let registered = false;
      const issuePass = async (): Promise<string> => {
        // After a stop, no new pass. The revoke's drop age relies on this.
        // Before registration, a stop shows only as a deleted stored row.
        if (registered) assertReviewActive();
        else assertStillStored();
        const issued = await bb.sdk.plugins.callRpc({
          pluginId: "pinpoint", method: "issueGuestPass",
          input: { threadId: input.threadId, previewOrigin: new URL(previewUrl!).origin, reviewRef, deadline: Date.now() + PASS_ISSUE_DEADLINE_MS },
          outputSchema: pinpointGuestPassOutputSchema,
          signal: AbortSignal.timeout(PASS_ISSUE_DEADLINE_MS),
        });
        if (issued.reviewRef !== reviewRef) throw new Error("Pinpoint issued a pass for another review.");
        guestPass = { pass: issued.pass, expiresAt: issued.expiresAt };
        return issued.pass;
      };
      const currentPass = (): Promise<string> => {
        if (guestPass && guestPass.expiresAt - Date.now() > GUEST_PASS_RENEW_MS) return Promise.resolve(guestPass.pass);
        passRequest ??= issuePass().finally(() => { passRequest = null; });
        return passRequest;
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
      // Pinpoint replaces the pass on renewal and the old one dies at once.
      // A call that raced a renewal retries once with the new pass.
      const withPass = async <T>(call: (pass: string) => Promise<T>, allowed: StillAllowed, used?: string): Promise<T> => {
        assertGuestAllowed(allowed);
        const pass = used ?? await currentPass();
        assertGuestAllowed(allowed);
        try {
          return await call(pass);
        } catch (error) {
          if (!isForbidden(error)) throw error;
          assertGuestAllowed(allowed);
          const fresh = await currentPass();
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

      const accessCredentials = await server.addShare({
        id: shareId,
        publicHost: () => new URL(status.publicUrl).host,
        ...(restored
          ? { accessCredentials: restored.accessCredentials }
          : { accessCode: accessCode! }),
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
              throw new Error("This Pinpoint screenshot does not belong to the shared review page.");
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
                throw new Error("This guest cannot change that annotation.");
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
      });
      shareIdByThread.set(input.threadId, shareId);
      bb.log.info(`sharing thread ${status.threadId} at ${status.publicUrl}`);
      bb.realtime.publish("session-share", {
        shareId,
        threadId: status.threadId,
        state: "active",
      });
      // The plaintext code leaves the plugin only here, once, at creation.
      return accessCode ? { ...status, accessCode } : status;
    } catch (error) {
      // Do not leave a tunnel or viewer running for a share that never started.
      if (shareAdded) server.removeShare(shareId);
      // A new review that never started must not keep its pass. A restored
      // share keeps its review while its row is stored, so a later restore works.
      try {
        if (reviewRef && (!restored || !storedShare(restored.id))) void revokeGuestPass(reviewRef);
      } catch (revokeError) {
        // A failed row read must not skip the teardown below.
        bb.log.warn(`could not check the restored share ${restored?.id ?? shareId}: ${String(revokeError)}`);
      }
      await stopUnusedInfrastructure(input.tunnelMode);
      throw error;
    }
  }

  async function rotateShareCode(shareId: string): Promise<ShareStatus> {
    const active = shares.get(shareId);
    if (!active || !guestServer) {
      throw new Error("This share is not live. Start a new share to get a code.");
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
    bb.realtime.publish("session-share", {
      shareId,
      threadId: active.status.threadId,
      state: "rotated",
    });
    return { ...active.status, accessCode };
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
        pinpointTargetUrl: currentThreadShare(threadId)?.previewUrl ?? null,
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
    start(input) {
      return serialize(async () => ({ share: await startShare(input) }));
    },
    list() {
      return {
        shares: listKnownShares(),
        ...(scrubPending(database) ? { scrubPending: true } : {}),
      };
    },
    rotate({ shareId }) {
      return serialize(async () => ({ share: await rotateShareCode(shareId) }));
    },
    // Revokes skip the owner queue. See stopShare.
    revoke({ shareId }) {
      return revokeShare(shareId, "owner revoked");
    },
    stop({ threadId }) {
      const shareId = storedShareByThread(threadId)?.id;
      return shareId ? revokeShare(shareId, "owner stopped") : { stopped: false };
    },
  });

  // ---- Agent-facing CLI (`bb session-share …`) --------------------------------
  // Exposes create/inspect/stop over the bb CLI so the Handsfree voice agent
  // (via run_plugin_command) and any script can set up a share hands-free. It
  // wraps the exact startShare/stopShare the UI uses; the thread id defaults to
  // the caller's current thread context when omitted.
  function describeShare(share: ShareStatus): string {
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
      share.accessCode
        ? `  Code: ${share.accessCode}  (shown once; it is not stored)`
        : "  Code: hidden. Run `bb session-share rotate` for a new one.",
      ...locked,
      `  ${share.ready ? "Ready" : "Restoring…"} · ${expiry}`,
    ].join("\n");
  }

  bb.cli.register({
    name: "session-share",
    summary: "Create and manage shareable, password-protected links to a bb session",
    commands: [
      {
        name: "start",
        summary: "Start a share for a thread; prints its public URL and access code.",
        usage: "bb session-share start [<thread-id>] [--minutes N|0] [--mode view|review] [--tunnel quick|custom]",
      },
      { name: "list", summary: "List stored shares with their URLs.", usage: "bb session-share list" },
      { name: "status", summary: "Show the stored share for a thread, if any.", usage: "bb session-share status [<thread-id>]" },
      {
        name: "rotate",
        summary: "Replace a live share's access code; prints the new code once and signs out its guests.",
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
        "Session Share: shareable, password-protected links to a bb session",
        "",
        "Usage:",
        "  bb session-share start [<thread-id>] [--minutes N|0] [--mode view|review] [--tunnel quick|custom]",
        "  bb session-share list",
        "  bb session-share status [<thread-id>]",
        "  bb session-share rotate [<thread-id>]",
        "  bb session-share stop [<thread-id>]",
        "",
        "Thread id defaults to the current thread. Duration is 15–525600 minutes, or 0 for until revoked (default 60).",
        "The access code is shown once, by start or rotate. It is stored only as a hash.",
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
          const tunnelMode: TunnelMode = flags.tunnel === "custom" ? "custom" : "quick";
          const share = await serialize(() => startShare({ threadId, durationMinutes, mode, tunnelMode }));
          return { exitCode: 0, stdout: `Share started.\n${describeShare(share)}` };
        }
        if (command === "list") {
          const all = listKnownShares();
          return { exitCode: 0, stdout: all.length ? all.map(describeShare).join("\n\n") : "No stored shares." };
        }
        if (command === "status") {
          const threadId = positionals[0] ?? ctx.threadId;
          if (!threadId) return { exitCode: 1, stderr: "No thread id." };
          const persisted = storedShareByThread(threadId);
          const status =
            persisted && persistentShareIsCurrent(persisted)
              ? persistentShareStatus(persisted)
              : null;
          return { exitCode: 0, stdout: status ? describeShare(status) : "No stored share for that thread." };
        }
        if (command === "rotate") {
          const threadId = positionals[0] ?? ctx.threadId;
          if (!threadId) return { exitCode: 1, stderr: "No thread id." };
          const shareId = storedShareByThread(threadId)?.id;
          if (!shareId) return { exitCode: 1, stderr: "No stored share for that thread." };
          const share = await serialize(() => rotateShareCode(shareId));
          return { exitCode: 0, stdout: `Access code rotated. Guests must use the new code.\n${describeShare(share)}` };
        }
        if (command === "stop") {
          const threadId = positionals[0] ?? ctx.threadId;
          if (!threadId) return { exitCode: 1, stderr: "No thread id." };
          const shareId = storedShareByThread(threadId)?.id;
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
    if (deleteTimer) clearTimeout(deleteTimer);
    deleteTimer = null;
    if (passRevokeTimer) clearTimeout(passRevokeTimer);
    passRevokeTimer = null;
    await serialize(async () => stopAll("plugin disposed"));
  });
}
