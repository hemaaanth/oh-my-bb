import { z } from "zod";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import {
  GUEST_CONTENT_SECURITY_POLICY,
  LANDING_PAGE_HTML,
  renderGuestPage,
  renderUnavailablePage,
} from "./guest-page.js";
import {
  darkFavicon,
  favicon,
  renderOpenGraphImage,
} from "./social-assets.js";
import type { ShareStatus, TunnelMode } from "./contract.js";
import { PREVIEW_ERROR_HEADERS, preparedPreviewSchema, PREVIEW_MAX_BYTES } from "./preview-contract.js";
import type { GuestRow } from "./guest-review-contract.js";
import { guestCan, pinpointPermissions, type GuestAction, type GuestRole } from "./guest-role.js";

const COOKIE_NAME = "bb_session_share";
const MAX_BODY_BYTES = 64 * 1024;
const UNLOCK_BODY_BYTES = 1024;
const UNLOCK_BODY_TIMEOUT_MS = 10_000;
/** A password session. The guest can type the code again. */
const SESSION_TTL_MS = 4 * 60 * 60 * 1_000;
/** An invite session. The link works once, so the session must last. */
export const INVITE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1_000;
const MAX_ATTEMPTS = 12;
// A share locks after this many wrong codes in one attempt window, from any
// mix of clients. This bounds guessing even when many addresses are used.
const SHARE_LOCK_THRESHOLD = 30;
const SHARE_LOCK_MS = 15 * 60 * 1_000;
const MAX_SESSIONS = 2_000;
const MAX_SCREENSHOT_RECEIPTS = 50;
const MAX_GUEST_SHARES = 200;
const LOCKED_MESSAGE =
  "This link is locked after too many wrong codes. Ask the owner for a new code.";
const unlockBodySchema = z.object({ accessCode: z.string().catch("") });
const redeemBodySchema = z.object({ invite: z.string().min(1).max(128) });
const INVITE_FAILED_MESSAGE = "This invite link was already used or is not valid. Ask the owner for a new link.";
const navigationBodySchema = z.object({ url: z.string().url() }).strict();
const feedbackBodySchema = z.object({
  comment: z.string().max(4_000).optional(),
  messageId: z.string().nullable().optional(),
  selectedText: z.string().nullable().optional(),
  pinpoint: z.record(z.string(), z.unknown()).optional(),
  intent: z
    .object({
      id: z.string(),
      action: z.enum(["reply", "delete"]),
      text: z.string().max(4_000).optional(),
    }).strict()
    .optional(),
});
const screenshotUploadSchema = z.object({
  clientId: z.string().min(1).max(128),
  kind: z.enum(["element", "viewport"]),
  mime: z.enum(["image/png", "image/webp", "image/jpeg"]),
  screenshot: z.string().min(1).max(2 * 1024 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  url: z.string().url(),
}).strict();

interface GuestCaptureResult {
  captureId: string;
  pageUrl: string;
  screenshotUpload: { token: string; expiresAt: number } | null;
}

interface ScreenshotReceipt {
  token: string;
  expiresAt: number;
  pageUrl: string;
  kinds: Set<string>;
}

const SHARE_PATH_PATTERN = /^\/s\/([^/]+)(?:\/(.*))?$/;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}

export interface GuestMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  html: string;
  createdAt: number;
}

export interface GuestNavigation {
  url: string;
  revision: number;
}

type GuestShare = Omit<ShareStatus, "accessCode" | "localUrl" | "lockedUntil">;

export interface GuestState {
  share: GuestShare;
  thread: { status: string };
  messages: GuestMessage[];
  maxSeq: number;
  pinpointRows: GuestRow[];
  navigation: GuestNavigation | null;
  proxyError: string | null;
}

interface GuestFeedback {
  comment: string;
  messageId: string | null;
  selectedText: string | null;
  pinpointPayload: Record<string, unknown> | null;
  pinpointIntent: {
    id: string;
    action: "reply" | "delete";
    text?: string;
  } | null;
}

export interface GuestProxyRequest {
  route:
    | "proxy"
    | "picker-lib.js"
    | "pinpoint-controller.js"
    | "pinpoint-styles.css";
  targetUrl: string | null;
  publicOrigin: string;
  publicProxyBase: string;
  /** The guest session that asked, or null for a shared public asset. */
  participantRef: string | null;
  /** False once that guest's preview access, or the share, has ended. */
  stillAllowed: StillAllowed;
}

export interface GuestProxyResponse {
  status: number;
  contentType: string;
  body: Buffer;
  isolationVersion?: 1;
  headers?: Record<string, string>;
}

/**
 * Thrown when a guest's access ended while its request waited. The guest
 * server answers 401. Queued writes call `stillAllowed()` and throw this.
 */
export class GuestAccessEndedError extends Error {
  constructor() {
    super("Guest access expired.");
  }
}

/** A way-in listener, or the owner's loopback listener. */
export type Listener = TunnelMode | "local";

/** Returns false once the guest's session, or the share, has ended. */
export type StillAllowed = () => boolean;

export interface GuestShareRegistration {
  id: string;
  /** The way in this share was started with. Every other way-in listener answers 404 for it. */
  wayIn: TunnelMode;
  /** Only old password shares have a code. Invite-only shares have neither. */
  accessCode?: string;
  accessCredentials?: GuestAccessCredentials | null;
  expiresAt: number | null;
  reviewEnabled: boolean;
  previewUrl?: string | null;
  /**
   * The public host (host[:port]) of this share's tunnel. The tunnel listener
   * serves this share only for this Host. Null while no tunnel is known.
   */
  publicHost?(): string | null;
  /**
   * Ties a guest request to the share's guest actions as they are when the
   * request arrives. The guest server calls it before its first await, so a
   * rotate or revoke during a slow body still ends the request.
   */
  bindGuestRequest?(stillAllowed: StillAllowed): StillAllowed;
  getState(participantRef: string, stillAllowed: StillAllowed): Promise<GuestState>;
  submitFeedback(input: GuestFeedback, participantRef: string, stillAllowed: StillAllowed): Promise<GuestCaptureResult | void>;
  uploadScreenshot?(input: { token: string; url: string; kind: "element" | "viewport"; mime: "image/png" | "image/webp" | "image/jpeg"; screenshot: string }, stillAllowed: StillAllowed): Promise<void>;
  /** Moves only this guest's own preview. Other guests and the owner keep theirs. */
  navigate?(url: string, participantRef: string, stillAllowed: StillAllowed): Promise<GuestNavigation>;
  loadScreenshot?(input: {
    id: string;
    kind: "element" | "viewport";
  }, participantRef: string, stillAllowed: StillAllowed): Promise<{ mime: string; data: string } | null>;
  proxyRequest?(request: GuestProxyRequest): Promise<GuestProxyResponse>;
}

/** A signed-in guest, as the store keeps it. Tokens are stored only as hashes. */
export interface StoredGuestSession {
  tokenHash: Buffer;
  shareId: string;
  /** Null for a password guest of an old share. */
  guestId: string | null;
  name: string;
  role: GuestRole;
  participantRef: string;
  expiresAt: number;
  /** The listener the session was made on. Null for older sessions, which count as the share's own way in. */
  listener: string | null;
}

export interface AttemptState {
  count: number;
  resetsAt: number;
  lockedUntil: number;
}

/**
 * Durable guest sessions and wrong-code counters, so both survive a restart.
 * Every method may throw. The guest server then fails closed.
 */
export interface GuestStore {
  createSession(session: {
    tokenHash: Buffer;
    proxyHash: Buffer;
    shareId: string;
    participantRef: string;
    expiresAt: number;
    listener: Listener;
  }, now: number): void;
  /** Spends the invite and creates the session in one step. Null when already spent or unknown. */
  redeemInvite(input: {
    shareId: string;
    inviteHash: Buffer;
    tokenHash: Buffer;
    proxyHash: Buffer;
    expiresAt: number;
    listener: Listener;
  }, now: number): { id: string; name: string } | null;
  findSession(by: "token" | "proxy", hash: Buffer, now: number): StoredGuestSession | null;
  /** The allowed tailnet guest with this lowercased login on this share, or null. */
  tailnetGuest(shareId: string, login: string): { id: string; name: string; role: GuestRole } | null;
  /** A new session for a known guest, such as a tailnet guest. */
  createGuestSession(input: {
    shareId: string;
    guestId: string;
    tokenHash: Buffer;
    proxyHash: Buffer;
    expiresAt: number;
    listener: Listener;
  }, now: number): void;
  /** Ends every session and counter of the share. */
  endShareSessions(shareId: string): void;
  getAttempts(shareId: string, client: string): AttemptState | null;
  saveAttempts(shareId: string, client: string, state: AttemptState, now: number): void;
  clearAttempts(shareId: string, client: string): void;
}

/** The counter row that holds the share-wide lock. */
const SHARE_CLIENT = "*";

export function hashSecret(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** The csrf and proxy tokens come from the cookie token, so only its hash is stored. */
function sessionKeys(token: string) {
  const proxyToken = hashSecret(`proxy:${token}`).toString("base64url");
  return {
    tokenHash: hashSecret(token),
    csrfToken: hashSecret(`csrf:${token}`).toString("base64url"),
    proxyToken,
    proxyHash: hashSecret(proxyToken),
  };
}

export interface GuestAuditEntry {
  event: "joined" | "redeem_refused" | "refused";
  guestId: string | null;
  guestName: string | null;
  /** A short reason, such as "role" or "origin". */
  reason: string;
}

/** A repeated refusal adds an audit row at most this often. */
export const AUDIT_REPEAT_MS = 60_000;

/** A guest counts as watching while its page polled within this time. */
export const WATCHING_MS = 10_000;

export interface WatchingGuest {
  /** Null for a password guest of an old share. */
  guestId: string | null;
  name: string;
  seenAt: number;
}

interface GuestServerOptions {
  /**
   * The custom Cloudflare tunnel's port. cloudflared sends guest traffic
   * here. Quick tunnels get their own random port, and Funnel and Serve get
   * their own Unix sockets. Only the Cloudflare listeners read
   * `cf-connecting-ip`, and only the Serve socket reads Tailscale identity
   * headers. A separate loopback listener on a random port serves local
   * requests and never reads either.
   */
  port: number;
  log(message: string): void;
  store: GuestStore;
  /** Called once when a share locks after too many wrong codes. */
  onLockout?(shareId: string, lockedUntil: number): void;
  /** Called for guest events the owner's audit log keeps. Never carries secrets. */
  onAudit?(shareId: string, entry: GuestAuditEntry): void;
  /** How long an unlock body may take to arrive. Tests shorten it. */
  unlockBodyTimeoutMs?: number;
}

interface RegisteredGuestShare extends GuestShareRegistration {
  /** Null for an invite-only share. */
  credentials: GuestAccessCredentials | null;
  /** Wrong codes confirmed by the hash check in this window. */
  failedAttempts: number;
  /** Unlock checks still running. They count toward the burst limit only. */
  pendingChecks: number;
  failuresResetAt: number;
  lockedUntil: number;
}

interface GuestSession extends StoredGuestSession {
  csrfToken: string;
  proxyToken: string;
}

export interface GuestServerHandle {
  /** Loopback listener for local use. It never trusts tunnel headers. */
  localUrl: string;
  /**
   * The open listener of each way in: `http://127.0.0.1:<port>` for
   * Cloudflare, `unix:<path>` for Tailscale. Null while it is closed.
   */
  readonly wayInTargets: Record<TunnelMode, string | null>;
  /**
   * Open a way in's listener, if it is not open yet, and return its target.
   * Null when this platform has no Unix sockets. Adding a share opens its
   * way in too.
   */
  openWayIn(mode: TunnelMode): Promise<string | null>;
  /** Close a way in's listener. Call it when no live share uses that way in. */
  closeWayIn(mode: TunnelMode): Promise<void>;
  /** Returns the hashed code, or null for an invite-only share. */
  addShare(
    registration: GuestShareRegistration,
  ): Promise<GuestAccessCredentials | null>;
  /**
   * Replace a share's access credentials. Ends its guest sessions and clears
   * any lockout. Returns false when the share is not registered.
   */
  replaceAccessCredentials(
    shareId: string,
    credentials: GuestAccessCredentials,
  ): boolean;
  removeShare(shareId: string): void;
  /** When the share's lock ends, or null when it is not locked. */
  lockedUntil(shareId: string): number | null;
  /** Guests whose page polled in the last WATCHING_MS. Memory only. */
  watching(shareId: string): WatchingGuest[];
  /** Forget one guest's receipts and presence, after the guest was removed. */
  endGuest(shareId: string, participantRef: string): void;
  close(): Promise<void>;
}

export interface GuestAccessCredentials {
  salt: Buffer;
  hash: Buffer;
}

const scryptAsync = promisify(scrypt) as (
  accessCode: string,
  salt: Buffer,
  keyLength: number,
) => Promise<Buffer>;

function scryptBuffer(accessCode: string, salt: Buffer): Promise<Buffer> {
  return scryptAsync(accessCode, salt, 32);
}

export async function hashAccessCode(
  accessCode: string,
): Promise<GuestAccessCredentials> {
  const salt = randomBytes(16);
  return { salt, hash: await scryptBuffer(accessCode, salt) };
}

async function verifyAccessCode(
  accessCode: string,
  salt: Buffer,
  expected: Buffer,
): Promise<boolean> {
  const actual = await scryptBuffer(accessCode, salt);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function setCommonHeaders(response: ServerResponse): void {
  response.setHeader("cache-control", "no-store");
  if (!response.hasHeader("content-security-policy")) {
    response.setHeader(
      "content-security-policy",
      GUEST_CONTENT_SECURITY_POLICY,
    );
  }
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("x-frame-options", "DENY");
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  setCommonHeaders(response);
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(JSON.stringify(value));
}

function sendHtml(
  response: ServerResponse,
  status: number,
  html: string,
  method: string | undefined = "GET",
): void {
  setCommonHeaders(response);
  response.statusCode = status;
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.setHeader("content-length", Buffer.byteLength(html));
  response.end(method === "HEAD" ? undefined : html);
}

function sendPng(
  response: ServerResponse,
  body: Buffer,
  method: string | undefined = "GET",
): void {
  setCommonHeaders(response);
  response.statusCode = 200;
  response.setHeader("content-type", "image/png");
  response.setHeader("content-length", body.byteLength);
  response.end(method === "HEAD" ? undefined : body);
}

function isPublicRead(request: IncomingMessage): boolean {
  return request.method === "GET" || request.method === "HEAD";
}

export function formatExpiryLabel(
  expiresAt: number | null,
  now = Date.now(),
): string {
  if (expiresAt === null) return "Shared until revoked";
  const remainingMinutes = Math.max(
    0,
    Math.ceil((expiresAt - now) / 60_000),
  );
  if (remainingMinutes < 1) return "Session expires in less than a minute";
  if (remainingMinutes < 60) {
    return `Session expires in ${remainingMinutes} min`;
  }
  const hours = Math.round((remainingMinutes / 60) * 2) / 2;
  return `Session expires in ${Number.isInteger(hours) ? hours.toFixed(0) : hours.toFixed(1)} hr`;
}

function requestCookie(request: IncomingMessage): string | null {
  const cookies = request.headers.cookie?.split(";") ?? [];
  for (const cookie of cookies) {
    const [name, ...value] = cookie.trim().split("=");
    if (name === COOKIE_NAME) return decodeURIComponent(value.join("="));
  }
  return null;
}

async function readBody(
  request: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
  timeoutMs?: number,
): Promise<Buffer> {
  // A slow sender loses its connection when the time is up.
  const timer = timeoutMs === undefined
    ? null
    : setTimeout(() => request.destroy(new Error("request body timed out")), timeoutMs);
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) throw new Error("request body is too large");
      chunks.push(buffer);
    }
    return Buffer.concat(chunks);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readJson(
  request: IncomingMessage,
  maxBytes?: number,
  timeoutMs?: number,
): Promise<unknown> {
  const body = await readBody(request, maxBytes, timeoutMs);
  if (body.length === 0) return {};
  return JSON.parse(body.toString("utf8")) as unknown;
}

interface RequestAccess {
  /** The Host header, lowercased. */
  host: string;
  /** The origin the browser used. Every write must send it as Origin. */
  origin: string;
  /** The address used for per-client attempt limits. */
  client: string;
}


const TAILNET_LOGIN_PATTERN = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;

/**
 * Read the Tailscale identity of a request on the Serve socket. Call it for
 * that socket only: tailscaled strips client-sent Tailscale-* headers, and
 * only tailscaled can open the 0600 socket. Fails closed: a Funnel request,
 * a missing, empty, repeated, encoded or malformed login all give no login.
 */
export function tailnetIdentity(headers: IncomingHttpHeaders): { login: string } | { refused: string } {
  if (headers["tailscale-funnel-request"] !== undefined) return { refused: "Funnel request on the tailnet way in" };
  const login = headers["tailscale-user-login"];
  if (login === undefined) return { refused: "no Tailscale login" };
  if (typeof login !== "string" || login === "") return { refused: "empty Tailscale login" };
  // Node joins repeated headers with ", ", which the pattern refuses.
  if (login.length > 254 || !TAILNET_LOGIN_PATTERN.test(login)) return { refused: "malformed Tailscale login" };
  return { login: login.toLowerCase() };
}

/**
 * Decide who sent a request. `x-forwarded-*` is never read.
 *
 * The local listener accepts only its own loopback Host and uses the socket
 * address. A Cloudflare listener accepts only a live share's public Host and
 * reads `cf-connecting-ip`, which the Cloudflare edge sets.
 *
 * Tailscale sends `Host: localhost` to a Unix socket backend, so the Funnel
 * and Serve sockets ignore Host. Only tailscaled can open the 0600 socket,
 * so the socket is the boundary. Their host is the node's public host, taken
 * from a live share on that socket.
 *
 * shortcut: the Funnel socket has no per-guest address, so every Funnel
 * client shares one attempt counter. A flood can slow invite redemption for a
 * minute. Read the address tailscaled forwards if that becomes a problem.
 *
 * shortcut: the tunnel listener is a loopback TCP port, so a local process
 * can also reach it and set `cf-connecting-ip`. cloudflared quick tunnels
 * cannot target a Unix socket (`--url` is required and `--unix-socket` must
 * be used alone). The share-wide lock does not depend on this header, so it
 * still bounds guessing. Move to a 0600 Unix socket if cloudflared allows it.
 */
function requestAccess(
  request: IncomingMessage,
  listener: Listener,
  localPort: number,
  publicHosts: ReadonlySet<string>,
  socketHost: string | null,
): RequestAccess | null {
  if (listener === "funnel" || listener === "serve") {
    return socketHost ? { host: socketHost, origin: `https://${socketHost}`, client: listener } : null;
  }
  const host = request.headers.host?.toLowerCase();
  if (!host) return null;
  const socketAddress = request.socket.remoteAddress ?? "unknown";
  if (listener === "local") {
    return host === `127.0.0.1:${localPort}` || host === `localhost:${localPort}`
      ? { host, origin: `http://${host}`, client: socketAddress }
      : null;
  }
  if (!publicHosts.has(host)) return null;
  const cloudflareAddress = request.headers["cf-connecting-ip"];
  return {
    host,
    origin: `https://${host}`,
    client:
      typeof cloudflareAddress === "string" && cloudflareAddress
        ? cloudflareAddress
        : socketAddress,
  };
}

/** Drop the oldest entries (Map insertion order) above the limit. */
export function capMap<K, V>(
  map: Map<K, V>,
  limit: number,
  onEvict?: (key: K, value: V) => void,
): void {
  for (const [key, value] of map) {
    if (map.size <= limit) return;
    map.delete(key);
    onEvict?.(key, value);
  }
}

export async function createGuestServer(
  options: GuestServerOptions,
): Promise<GuestServerHandle> {
  const shares = new Map<string, RegisteredGuestShare>();
  const { store } = options;
  // Short-lived upload receipts stay in memory, keyed by session token hash.
  const receipts = new Map<string, { shareId: string; participantRef: string; byCapture: Map<string, ScreenshotReceipt> }>();
  // Who has the page open now, by share and participant. Never stored.
  const presence = new Map<string, Map<string, WatchingGuest>>();
  let localPort = 0;
  let openGraphImage: Promise<Buffer> | null = null;

  function publicHosts(): Set<string> {
    const hosts = new Set<string>();
    for (const share of shares.values()) {
      const host = share.publicHost?.()?.toLowerCase();
      if (host) hosts.add(host);
    }
    return hosts;
  }

  /** The public host of a live share on this socket. One node serves them all. */
  function socketHost(listener: Listener): string | null {
    if (listener !== "funnel" && listener !== "serve") return null;
    for (const share of shares.values()) {
      const host = share.wayIn === listener ? share.publicHost?.()?.toLowerCase() : null;
      if (host) return host;
    }
    return null;
  }

  /** A session counts only on the listener it was made on. */
  function sessionHere(found: StoredGuestSession | null, listener: Listener): StoredGuestSession | null {
    if (!found) return null;
    return (found.listener ?? shares.get(found.shareId)?.wayIn) === listener ? found : null;
  }

  function dropReceipts(shareId: string, participantRef?: string): void {
    for (const [key, entry] of receipts) {
      if (entry.shareId === shareId && (participantRef === undefined || entry.participantRef === participantRef)) receipts.delete(key);
    }
  }

  function markSeen(session: GuestSession, now: number): void {
    let seen = presence.get(session.shareId);
    if (!seen) {
      seen = new Map();
      presence.set(session.shareId, seen);
    }
    for (const [ref, guest] of seen) if (now - guest.seenAt > WATCHING_MS) seen.delete(ref);
    seen.delete(session.participantRef);
    seen.set(session.participantRef, { guestId: session.guestId, name: session.name, seenAt: now });
    capMap(seen, MAX_SESSIONS);
  }

  // Refusals come from outside, so repeat rows are thinned: one row per
  // share, guest, event and reason each minute.
  const lastRefusal = new Map<string, number>();
  function audit(shareId: string, entry: GuestAuditEntry): void {
    if (entry.event !== "joined") {
      const key = `${shareId}|${entry.guestId ?? ""}|${entry.event}|${entry.reason}`;
      const now = Date.now();
      if (now - (lastRefusal.get(key) ?? 0) < AUDIT_REPEAT_MS) return;
      lastRefusal.delete(key);
      lastRefusal.set(key, now);
      capMap(lastRefusal, MAX_SESSIONS);
    }
    try {
      options.onAudit?.(shareId, entry);
    } catch (error) {
      options.log(`could not write a guest audit row: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function receiptsFor(session: GuestSession): Map<string, ScreenshotReceipt> {
    const key = session.tokenHash.toString("hex");
    let entry = receipts.get(key);
    if (!entry) {
      entry = { shareId: session.shareId, participantRef: session.participantRef, byCapture: new Map() };
      receipts.set(key, entry);
      capMap(receipts, MAX_SESSIONS);
    }
    return entry.byCapture;
  }

  /** The session for this hash, or null. A store error counts as no session. */
  function liveSession(by: "token" | "proxy", hash: Buffer, shareId: string): boolean {
    try {
      return store.findSession(by, hash, Date.now())?.shareId === shareId;
    } catch {
      return false;
    }
  }

  function saveShareLock(share: RegisteredGuestShare, now: number): void {
    store.saveAttempts(share.id, SHARE_CLIENT, {
      count: share.failedAttempts,
      resetsAt: share.failuresResetAt,
      lockedUntil: share.lockedUntil,
    }, now);
  }

  function setSessionCookie(response: ServerResponse, shareId: string, token: string, expiresAt: number, now: number): void {
    // Strict: the page loads as a shell and checks the session with a
    // same-origin call, so a link opened from another site still works.
    response.setHeader(
      "set-cookie",
      `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/s/${encodeURIComponent(shareId)}/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.max(1, Math.floor((expiresAt - now) / 1_000))}`,
    );
  }

  /** Per-client counter for unlock and redeem. Returns null when the client is over the limit. */
  function countAttempt(shareId: string, client: string, now: number): AttemptState | null {
    const current = store.getAttempts(shareId, client);
    const bucket = current && current.resetsAt > now
      ? current
      : { count: 0, resetsAt: now + ATTEMPT_WINDOW_MS, lockedUntil: 0 };
    if (bucket.count >= MAX_ATTEMPTS) return null;
    bucket.count += 1;
    store.saveAttempts(shareId, client, bucket, now);
    return bucket;
  }

  const handle = (listener: Listener) => async (request: IncomingMessage, response: ServerResponse) => {
    // The signed-in guest, so a refusal caught below can name them.
    let actor: { guestId: string | null; guestName: string } | null = null;
    try {
      const url = new URL(request.url ?? "/", "http://session-share.local");
      if (/^\/s\/[^/]+\/(?:sandbox|preview)\//.test(url.pathname)) {
        for (const [name, value] of Object.entries(PREVIEW_ERROR_HEADERS)) response.setHeader(name, value);
      }
      // Fail closed on the Serve socket: no well-formed identity, no answer.
      let tailnetLogin: string | null = null;
      if (listener === "serve") {
        const identity = tailnetIdentity(request.headers);
        if ("refused" in identity) {
          const refusedShare = url.pathname.match(SHARE_PATH_PATTERN)?.[1];
          const refusedId = refusedShare ? safeDecode(refusedShare) : null;
          if (refusedId && shares.get(refusedId)?.wayIn === "serve") {
            audit(refusedId, { event: "refused", guestId: null, guestName: null, reason: identity.refused });
          }
          sendJson(response, 403, { error: "This share needs a Tailscale sign-in." });
          return;
        }
        tailnetLogin = identity.login;
      }
      const access = requestAccess(request, listener, localPort, publicHosts(), socketHost(listener));
      if (!access) {
        sendJson(response, 421, { error: "Unknown host." });
        return;
      }
      if (!isPublicRead(request) && request.headers.origin !== access.origin) {
        // Audit only a live share's path. The cookie is SameSite=Strict, so
        // the guest is unknown here.
        const refusedShare = url.pathname.match(SHARE_PATH_PATTERN)?.[1];
        if (refusedShare && shares.has(safeDecode(refusedShare))) {
          audit(safeDecode(refusedShare), { event: "refused", guestId: null, guestName: null, reason: "wrong origin" });
        }
        sendJson(response, 403, { error: "Cross-origin guest action is not allowed." });
        return;
      }
      if (isPublicRead(request) && url.pathname === "/favicon-32x32.png") {
        sendPng(response, favicon, request.method);
        return;
      }
      if (
        isPublicRead(request) &&
        url.pathname === "/favicon-32x32-dark.png"
      ) {
        sendPng(response, darkFavicon, request.method);
        return;
      }
      if (isPublicRead(request) && url.pathname === "/") {
        sendHtml(response, 200, LANDING_PAGE_HTML, request.method);
        return;
      }
      const pathMatch = url.pathname.match(SHARE_PATH_PATTERN);
      if (!pathMatch) {
        sendJson(response, 404, { error: "Not found." });
        return;
      }
      const shareId = decodeURIComponent(pathMatch[1]!);
      const route = pathMatch[2] ?? "";
      const registered = shares.get(shareId);
      // A share is reachable only through the way in it was started with.
      const share = registered && (listener === "local" || registered.wayIn === listener) ? registered : undefined;
      if (!share) {
        if (isPublicRead(request) && route === "") {
          sendHtml(response, 404, renderUnavailablePage(), request.method);
        } else {
          sendJson(response, 404, { error: "This shared session is unavailable." });
        }
        return;
      }
      // A share answers on its way-in listener only under its own public host.
      if (listener !== "local" && share.publicHost?.()?.toLowerCase() !== access.host) {
        sendJson(response, 421, { error: "Unknown host." });
        return;
      }

      const now = Date.now();
      if (share.expiresAt !== null && now >= share.expiresAt) {
        if (isPublicRead(request) && route === "") {
          sendHtml(response, 410, renderUnavailablePage(), request.method);
        } else {
          sendJson(response, 410, { error: "This shared session has expired." });
        }
        return;
      }
      if (request.method === "POST" && route.startsWith("api/")) {
        if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
          if (route === "api/redeem") {
            audit(shareId, { event: "redeem_refused", guestId: null, guestName: null, reason: "not JSON" });
          }
          sendJson(response, 415, { error: "Guest actions require JSON." });
          return;
        }
      }
      // A tailnet guest must be on the share's list. Removal deletes the row,
      // so the next request is refused.
      const tailnetGuest = tailnetLogin === null ? null : store.tailnetGuest(shareId, tailnetLogin);
      if (tailnetLogin !== null && !tailnetGuest) {
        audit(shareId, { event: "refused", guestId: null, guestName: tailnetLogin, reason: "login not on the list" });
        sendJson(response, 403, { error: "Your Tailscale login is not on this share's guest list." });
        return;
      }
      // Tailnet guests never redeem or unlock. Refuse before any session or cookie.
      if (listener === "serve" && request.method === "POST" && (route === "api/redeem" || route === "api/unlock")) {
        sendJson(response, 403, { error: "Tailnet guests are let in by Tailscale login." });
        return;
      }
      if (isPublicRead(request) && route === "og.png") {
        // One generic image for every share. It names no project or thread.
        openGraphImage ??= renderOpenGraphImage();
        sendPng(response, await openGraphImage, request.method);
        return;
      }
      let token = requestCookie(request);
      let keys = token ? sessionKeys(token) : null;
      let found = sessionHere(keys ? store.findSession("token", keys.tokenHash, now) : null, listener);
      // On Serve a cookie counts only for the login that sent it.
      if (tailnetGuest && found?.guestId !== tailnetGuest.id) found = null;
      if (tailnetGuest && !found && route.startsWith("api/")) {
        token = randomBytes(32).toString("base64url");
        keys = sessionKeys(token);
        const expiresAt = Math.min(share.expiresAt ?? Number.POSITIVE_INFINITY, now + INVITE_SESSION_TTL_MS);
        store.createGuestSession({
          shareId, guestId: tailnetGuest.id, tokenHash: keys.tokenHash, proxyHash: keys.proxyHash, expiresAt, listener,
        }, now);
        found = store.findSession("token", keys.tokenHash, now);
        if (found) {
          audit(shareId, { event: "joined", guestId: tailnetGuest.id, guestName: tailnetGuest.name, reason: "Tailscale login" });
          setSessionCookie(response, shareId, token, expiresAt, now);
        }
      }
      const session: GuestSession | undefined = found && found.shareId === shareId
        ? { ...found, csrfToken: keys!.csrfToken, proxyToken: keys!.proxyToken }
        : undefined;
      if (session) actor = { guestId: session.guestId, guestName: session.name };
      const can = (action: GuestAction) =>
        session !== undefined && guestCan(session.role, action, share.reviewEnabled);
      const refused = (reason: string) => audit(shareId, {
        event: "refused", guestId: session?.guestId ?? null, guestName: session?.name ?? null, reason,
      });
      // Rotate and revoke can land while a request waits. Check again after
      // every await, and right before every queued write.
      const shareLive = (at: number) =>
        shares.get(shareId) === share && (share.expiresAt === null || share.expiresAt > at);
      // Bound before the first await: a body that arrives after a rotate or
      // revoke belongs to the guest actions that it ended.
      const bind = (allowed: StillAllowed) => share.bindGuestRequest?.(allowed) ?? allowed;
      const stillAllowed = bind(() => {
        const at = Date.now();
        return shareLive(at) && session !== undefined && session.expiresAt > at &&
          liveSession("token", session.tokenHash, shareId);
      });

      if (isPublicRead(request) && route === "") {
        setCommonHeaders(response);
        response.statusCode = 200;
        response.setHeader("content-type", "text/html; charset=utf-8");
        const publicOrigin = access.origin;
        const imageUrl = `${publicOrigin}/s/${encodeURIComponent(shareId)}/og.png`;
        // Always a plain shell. The page checks the session with a
        // same-origin call, which carries the SameSite=Strict cookie.
        const html = renderGuestPage(share.reviewEnabled, imageUrl);
        response.setHeader("content-length", Buffer.byteLength(html));
        response.end(request.method === "HEAD" ? undefined : html);
        return;
      }
      const publicAssetRoute =
        route === "pinpoint-controller.js" || route === "pinpoint-styles.css"
          ? route
          : null;
      if (request.method === "GET" && publicAssetRoute && share.proxyRequest) {
        const publicOrigin = access.origin;
        const asset = await share.proxyRequest({
          route: publicAssetRoute,
          targetUrl: null,
          publicOrigin,
          publicProxyBase: `${publicOrigin}/s/${encodeURIComponent(shareId)}/proxy`,
          participantRef: null,
          stillAllowed: () => shareLive(Date.now()),
        });
        response.statusCode = asset.status;
        response.setHeader("cache-control", "no-store");
        response.setHeader("content-type", asset.contentType);
        response.setHeader("x-content-type-options", "nosniff");
        response.end(asset.body);
        return;
      }

      // The stored counter key. The raw address is never stored.
      const client = hashSecret(`client:${access.client}`).toString("hex");

      if (request.method === "POST" && route === "api/redeem") {
        // Repeat rows are thinned in `audit`, so a flood adds one row a minute.
        if (!countAttempt(shareId, client, now)) {
          audit(shareId, { event: "redeem_refused", guestId: null, guestName: null, reason: "too many attempts" });
          sendJson(response, 429, { error: "Too many attempts. Try again later." });
          return;
        }
        let body: z.infer<typeof redeemBodySchema>;
        try {
          body = redeemBodySchema.parse(await readJson(
            request,
            UNLOCK_BODY_BYTES,
            options.unlockBodyTimeoutMs ?? UNLOCK_BODY_TIMEOUT_MS,
          ));
        } catch (error) {
          audit(shareId, { event: "redeem_refused", guestId: null, guestName: null, reason: "unreadable request" });
          throw error;
        }
        const redeemedAt = Date.now();
        if (!shareLive(redeemedAt)) {
          sendJson(response, 410, { error: "This shared session is unavailable." });
          return;
        }
        const newToken = randomBytes(32).toString("base64url");
        const newKeys = sessionKeys(newToken);
        const expiresAt = Math.min(share.expiresAt ?? Number.POSITIVE_INFINITY, redeemedAt + INVITE_SESSION_TTL_MS);
        const redeemed = store.redeemInvite({
          shareId,
          inviteHash: hashSecret(body.invite),
          tokenHash: newKeys.tokenHash,
          proxyHash: newKeys.proxyHash,
          expiresAt,
          listener,
        }, redeemedAt);
        if (!redeemed) {
          audit(shareId, { event: "redeem_refused", guestId: null, guestName: null, reason: "link unknown or already used" });
          sendJson(response, 401, { error: INVITE_FAILED_MESSAGE });
          return;
        }
        audit(shareId, { event: "joined", guestId: redeemed.id, guestName: redeemed.name, reason: "" });
        // The invite is spent now. Nothing may stop the cookie from going out.
        try {
          store.clearAttempts(shareId, client);
        } catch {
          // Old attempts expire on their own.
        }
        setSessionCookie(response, shareId, newToken, expiresAt, redeemedAt);
        sendJson(response, 200, { ok: true });
        return;
      }

      if (request.method === "POST" && route === "api/unlock") {
        if (!share.credentials) {
          sendJson(response, 403, { error: "This share uses personal invite links. Ask the owner for one." });
          return;
        }
        if (share.lockedUntil > now) {
          sendJson(response, 429, { error: LOCKED_MESSAGE });
          return;
        }
        if (!countAttempt(shareId, client, now)) {
          sendJson(response, 429, { error: "Too many attempts. Try again later." });
          return;
        }
        // Read the small body first. A slow sender must not hold a check slot.
        const body = unlockBodySchema.parse(await readJson(
          request,
          UNLOCK_BODY_BYTES,
          options.unlockBodyTimeoutMs ?? UNLOCK_BODY_TIMEOUT_MS,
        ));
        const readAt = Date.now();
        if (!shareLive(readAt)) {
          sendJson(response, 410, { error: "This shared session is unavailable." });
          return;
        }
        if (share.lockedUntil > readAt) {
          sendJson(response, 429, { error: LOCKED_MESSAGE });
          return;
        }
        if (share.failuresResetAt <= readAt) {
          share.failedAttempts = 0;
          share.failuresResetAt = readAt + ATTEMPT_WINDOW_MS;
        }
        // Burst limit: checks in flight plus confirmed failures. It refuses
        // parallel guesses before the slow hash, but never locks the share.
        if (share.failedAttempts + share.pendingChecks >= SHARE_LOCK_THRESHOLD) {
          sendJson(response, 429, { error: "Too many attempts. Try again later." });
          return;
        }
        share.pendingChecks += 1;
        let correct = false;
        const credentials = share.credentials;
        try {
          correct = await verifyAccessCode(body.accessCode, credentials.salt, credentials.hash);
        } finally {
          share.pendingChecks -= 1;
        }
        // A rotate during the check makes the result stale. Count nothing.
        const rotated = share.credentials !== credentials;
        if (!correct && !rotated && shares.get(shareId) === share) {
          const checkedAt = Date.now();
          if (share.failuresResetAt <= checkedAt) {
            share.failedAttempts = 0;
            share.failuresResetAt = checkedAt + ATTEMPT_WINDOW_MS;
          }
          share.failedAttempts += 1;
          if (share.failedAttempts >= SHARE_LOCK_THRESHOLD && share.lockedUntil <= checkedAt) {
            share.failedAttempts = 0;
            share.lockedUntil = checkedAt + SHARE_LOCK_MS;
            options.log(`share ${shareId} locked after repeated wrong access codes`);
            options.onLockout?.(shareId, share.lockedUntil);
            audit(shareId, { event: "refused", guestId: null, guestName: null, reason: "lockout after wrong codes" });
          }
          // The lock and count survive a restart.
          saveShareLock(share, checkedAt);
        }
        if (!correct || rotated) {
          sendJson(response, 401, { error: "Incorrect access code." });
          return;
        }
        if (share.lockedUntil > Date.now()) {
          // The share locked while this check ran.
          sendJson(response, 429, { error: LOCKED_MESSAGE });
          return;
        }
        if (!shareLive(Date.now())) {
          sendJson(response, 410, { error: "This shared session is unavailable." });
          return;
        }
        const createdAt = Date.now();
        store.clearAttempts(shareId, client);
        const newToken = randomBytes(32).toString("base64url");
        const newKeys = sessionKeys(newToken);
        const sessionExpiresAt = Math.min(
          share.expiresAt ?? Number.POSITIVE_INFINITY,
          createdAt + SESSION_TTL_MS,
        );
        store.createSession({
          tokenHash: newKeys.tokenHash,
          proxyHash: newKeys.proxyHash,
          shareId,
          participantRef: randomBytes(32).toString("hex"),
          expiresAt: sessionExpiresAt,
          listener,
        }, createdAt);
        setSessionCookie(response, shareId, newToken, sessionExpiresAt, createdAt);
        sendJson(response, 200, { ok: true });
        return;
      }

      const bootstrap = route.match(/^sandbox\/([A-Za-z0-9_-]+)\/proxy$/);
      const resource = route.match(/^preview\/([A-Za-z0-9_-]+)(\/.*)$/);
      if (bootstrap || resource) {
        const proxyToken = (bootstrap ?? resource)![1]!;
        const proxyHash = hashSecret(proxyToken);
        const proxySession = sessionHere(store.findSession("proxy", proxyHash, now), listener);
        const proxyStillAllowed = bind(() => {
          const at = Date.now();
          return shareLive(at) && proxySession !== null && proxySession.expiresAt > at &&
            liveSession("proxy", proxyHash, shareId);
        });
        if (!proxySession || proxySession.shareId !== shareId || (tailnetGuest && proxySession.guestId !== tailnetGuest.id)) {
          sendJson(response, 401, { error: "Shared preview access expired." });
          return;
        }
        if (!guestCan(proxySession.role, "preview", share.reviewEnabled) || !share.proxyRequest || !share.previewUrl) {
          sendJson(response, 404, { error: "Shared preview is unavailable." });
          return;
        }
        if (request.method !== "GET") {
          response.setHeader("allow", "GET");
          sendJson(response, 405, { error: "Shared previews allow only GET resources." });
          return;
        }
        const publicOrigin = access.origin;
        const publicProxyBase = `${publicOrigin}/s/${encodeURIComponent(shareId)}/preview/${proxyToken}`;
        const origin = new URL(share.previewUrl).origin;
        const target = bootstrap
          ? new URL(url.searchParams.get("u") ?? share.previewUrl)
          : new URL(resource![2]! + url.search, origin);
        if (!/^https?:$/.test(target.protocol) || target.origin !== origin || target.username || target.password || target.origin === publicOrigin) {
          sendJson(response, 403, { error: "Shared preview left its approved origin." });
          return;
        }
        if (bootstrap) {
          response.statusCode = 302;
          response.setHeader("location", publicProxyBase + target.pathname + target.search + target.hash);
          response.end();
          return;
        }
        const proxyResponse = await share.proxyRequest({
          route: resource![2] === "/.pinpoint/picker-lib.js" ? "picker-lib.js" : "proxy",
          targetUrl: target.href,
          publicOrigin,
          publicProxyBase,
          participantRef: proxySession.participantRef,
          stillAllowed: proxyStillAllowed,
        });
        if (!proxyStillAllowed()) {
          sendJson(response, 401, { error: "Shared preview access expired." });
          return;
        }
        if (proxyResponse.isolationVersion !== 1 || proxyResponse.body.length > PREVIEW_MAX_BYTES) {
          throw new Error("Pinpoint returned an incompatible preview isolation contract.");
        }
        const headers = preparedPreviewSchema.shape.headers.parse(proxyResponse.headers);
        response.statusCode = proxyResponse.status;
        for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
        response.setHeader("content-type", proxyResponse.contentType);
        response.end(proxyResponse.body);
        return;
      }

      if (!session) {
        // The page uses `access` to show the code form or ask for a new link.
        sendJson(response, 401, share.credentials
          ? { error: "Access code required.", access: "password" }
          : { error: "Open your personal invite link.", access: "invite" });
        return;
      }
      if (
        request.method === "POST" &&
        route === "api/navigation" &&
        share.navigate
      ) {
        if (!can("navigate")) {
          refused("role: navigate");
          sendJson(response, 403, {
            error: "Navigation is disabled for this link.",
          });
          return;
        }
        const csrf = request.headers["x-share-csrf"];
        if (typeof csrf !== "string" || csrf !== session.csrfToken) {
          sendJson(response, 403, { error: "Invalid navigation session." });
          return;
        }
        const body = navigationBodySchema.parse(await readJson(request));
        if (!stillAllowed()) throw new GuestAccessEndedError();
        const navigation = await share.navigate(body.url, session.participantRef, stillAllowed);
        if (!stillAllowed()) throw new GuestAccessEndedError();
        sendJson(response, 200, { navigation });
        return;
      }
      if (
        request.method === "GET" &&
        route === "api/pinpoint-screenshot" &&
        share.loadScreenshot
      ) {
        const id = url.searchParams.get("id") ?? "";
        const kind = url.searchParams.get("kind");
        if (!id || (kind !== "element" && kind !== "viewport")) {
          sendJson(response, 400, { error: "Invalid screenshot request." });
          return;
        }
        if (!can("screenshot")) {
          refused("role: screenshot");
          sendJson(response, 403, { error: "This guest cannot do that." });
          return;
        }
        const shot = await share.loadScreenshot({ id, kind }, session.participantRef, stillAllowed);
        if (!stillAllowed()) throw new GuestAccessEndedError();
        sendJson(response, 200, { shot });
        return;
      }

      if (request.method === "GET" && route === "api/state") {
        const state = await share.getState(session.participantRef, stillAllowed);
        if (!stillAllowed()) throw new GuestAccessEndedError();
        markSeen(session, Date.now());
        sendJson(response, 200, {
          ...state,
          expiresIn: formatExpiryLabel(state.share.expiresAt, now),
          csrfToken: session.csrfToken,
          proxyToken: can("preview") ? session.proxyToken : null,
          guest: {
            name: session.name,
            // A View share makes every guest a viewer, whatever its stored role.
            role: share.reviewEnabled ? session.role : "viewer",
            permissions: pinpointPermissions(session.role, share.reviewEnabled),
          },
        });
        return;
      }

      if (request.method === "POST" && route === "api/preview-screenshot-upload") {
        if (!can("capture") || !share.uploadScreenshot || request.headers["x-share-csrf"] !== session.csrfToken) {
          if (!can("capture")) refused("role: capture");
          sendJson(response, 403, { error: "Invalid screenshot session." });
          return;
        }
        const body = screenshotUploadSchema.parse(JSON.parse((await readBody(request, 2 * 1024 * 1024 + 4_096)).toString("utf8")));
        const sessionReceipts = receiptsFor(session);
        const receipt = sessionReceipts.get(body.clientId);
        if (receipt && receipt.expiresAt <= Date.now()) sessionReceipts.delete(body.clientId);
        const pageUrl = new URL(body.url);
        pageUrl.hash = "";
        if (!stillAllowed() || !receipt || receipt.expiresAt <= Date.now() || receipt.pageUrl !== pageUrl.href) {
          sendJson(response, 403, { error: "Screenshot capture authorization expired or does not match this session and page." });
          return;
        }
        if (receipt.kinds.has(body.kind)) {
          sendJson(response, 409, { error: "This screenshot has already been uploaded." });
          return;
        }
        receipt.kinds.add(body.kind);
        try {
          await share.uploadScreenshot({ token: receipt.token, url: receipt.pageUrl, kind: body.kind, mime: body.mime, screenshot: body.screenshot }, stillAllowed);
        } catch (error) {
          receipt.kinds.delete(body.kind);
          throw error;
        }
        sendJson(response, 200, { ok: true });
        return;
      }

      if (request.method === "POST" && route === "api/feedback") {
        if (!share.reviewEnabled) {
          refused("role: feedback on a view share");
          sendJson(response, 403, {
            error: "Pinpoint feedback is disabled for this link.",
          });
          return;
        }
        const csrf = request.headers["x-share-csrf"];
        if (typeof csrf !== "string" || csrf !== session.csrfToken) {
          sendJson(response, 403, { error: "Invalid feedback session." });
          return;
        }
        const body = feedbackBodySchema.parse(await readJson(request));
        if (!can(body.intent?.action ?? "capture")) {
          refused(`role: ${body.intent?.action ?? "capture"}`);
          sendJson(response, 403, { error: "This guest cannot do that." });
          return;
        }
        const pinpointPayload = body.pinpoint ?? null;
        const pinpointComment =
          pinpointPayload && typeof pinpointPayload.comment === "string"
            ? pinpointPayload.comment
            : "";
        const comment = (body.comment ?? pinpointComment).trim();
        if ((!comment && !body.intent && pinpointPayload?.kind !== "text-edit") || comment.length > 4_000) {
          sendJson(response, 400, {
            error: "Feedback must be between 1 and 4,000 characters.",
          });
          return;
        }
        if (!stillAllowed()) {
          sendJson(response, 401, { error: "Guest access expired." });
          return;
        }
        const capture = await share.submitFeedback({
          comment,
          messageId: body.messageId ?? null,
          selectedText: body.selectedText?.slice(0, 4_000) ?? null,
          pinpointPayload,
          pinpointIntent: body.intent ?? null,
        }, session.participantRef, stillAllowed);
        if (!stillAllowed()) throw new GuestAccessEndedError();
        if (capture?.screenshotUpload) {
          const sessionReceipts = receiptsFor(session);
          for (const [id, receipt] of sessionReceipts) {
            if (receipt.expiresAt <= Date.now()) sessionReceipts.delete(id);
          }
          const pageUrl = new URL(capture.pageUrl);
          pageUrl.hash = "";
          sessionReceipts.set(capture.captureId, {
            token: capture.screenshotUpload.token,
            expiresAt: Math.min(capture.screenshotUpload.expiresAt, Date.now() + 60_000, session.expiresAt),
            pageUrl: pageUrl.href,
            kinds: new Set(),
          });
          capMap(sessionReceipts, MAX_SCREENSHOT_RECEIPTS);
        }
        sendJson(response, 200, { ok: true, ...(capture ? { capture: { captureId: capture.captureId } } : {}) });
        return;
      }

      sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      if (error instanceof GuestAccessEndedError) {
        sendJson(response, 401, { error: error.message });
        return;
      }
      if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof URIError) {
        sendJson(response, 400, { error: "Invalid guest request." });
        return;
      }
      // Pinpoint refused the action, for example a reply on another guest's annotation.
      if ((error as { code?: unknown } | null)?.code === "forbidden") {
        const refusedShare = new URL(request.url ?? "/", "http://session-share.local").pathname.match(SHARE_PATH_PATTERN)?.[1];
        if (refusedShare && shares.has(safeDecode(refusedShare))) audit(safeDecode(refusedShare), { event: "refused", guestId: actor?.guestId ?? null, guestName: actor?.guestName ?? null, reason: "Pinpoint refused" });
        sendJson(response, 403, { error: "This guest cannot do that." });
        return;
      }
      options.log(
        `guest request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      sendJson(response, 500, {
        error: "The shared session could not process that request.",
      });
    }
  };

  const listen = async (server: Server, port: number) => {
    const { promise: listening, resolve, reject } = Promise.withResolvers<void>();
    server.once("listening", resolve);
    server.once("error", reject);
    server.listen(port, "127.0.0.1");
    await listening;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("session viewer did not bind a TCP port");
    return address.port;
  };
  const stop = async (server: Server) => {
    if (!server.listening) return;
    server.closeAllConnections();
    const { promise, resolve: closed } = Promise.withResolvers<void>();
    server.close(() => closed());
    await promise;
  };
  const listenSocket = async (server: Server, path: string) => {
    const { promise: listening, resolve, reject } = Promise.withResolvers<void>();
    server.once("listening", resolve);
    server.once("error", reject);
    server.listen(path);
    await listening;
    // The directory is 0700 already. 0600 keeps other local users from
    // sending forged Tailscale headers.
    await chmod(path, 0o600);
  };
  // Each way in has its own listener, so a share answers only where it was
  // started. A way-in listener opens with its first share and closes with its
  // last. Loopback guests use their own random port, so a forged tunnel
  // header on the local port is never trusted.
  const localServer = createServer(handle("local"));
  // shortcut: Windows has no 0600 Unix socket here, so Funnel and Serve are
  // not offered there.
  const socketDir = process.platform === "win32" ? null : await mkdtemp(join(tmpdir(), "bb-session-share-"));
  const open = new Map<TunnelMode, { server: Server; target: string }>();
  const opening = new Map<TunnelMode, Promise<string | null>>();
  try {
    localPort = await listen(localServer, 0);
  } catch (error) {
    if (socketDir) await rm(socketDir, { recursive: true, force: true });
    throw error;
  }

  async function openWayIn(mode: TunnelMode): Promise<string | null> {
    const current = open.get(mode);
    if (current) return current.target;
    const pending = opening.get(mode);
    if (pending) return pending;
    const started = (async () => {
      const server = createServer(handle(mode));
      let target: string;
      if (mode === "funnel" || mode === "serve") {
        if (!socketDir) return null;
        const path = join(socketDir, `${mode}.sock`);
        await rm(path, { force: true });
        await listenSocket(server, path);
        target = `unix:${path}`;
      } else {
        target = `http://127.0.0.1:${await listen(server, mode === "custom" ? options.port : 0)}`;
      }
      open.set(mode, { server, target });
      return target;
    })().finally(() => opening.delete(mode));
    opening.set(mode, started);
    return started;
  }

  async function closeWayIn(mode: TunnelMode): Promise<void> {
    await opening.get(mode)?.catch(() => null);
    const current = open.get(mode);
    if (!current) return;
    open.delete(mode);
    await stop(current.server);
  }

  return {
    localUrl: `http://127.0.0.1:${localPort}`,
    get wayInTargets() {
      return {
        custom: open.get("custom")?.target ?? null,
        quick: open.get("quick")?.target ?? null,
        funnel: open.get("funnel")?.target ?? null,
        serve: open.get("serve")?.target ?? null,
      };
    },
    openWayIn,
    closeWayIn,
    async addShare(registration) {
      if (!shares.has(registration.id) && shares.size >= MAX_GUEST_SHARES) {
        throw new Error("Too many live shared sessions.");
      }
      const credentials =
        registration.accessCredentials ??
        (registration.accessCode
          ? await hashAccessCode(registration.accessCode)
          : null);
      openGraphImage ??= renderOpenGraphImage();
      await openGraphImage;
      await openWayIn(registration.wayIn);
      // A lock from before a restart still holds.
      const lock = credentials ? store.getAttempts(registration.id, SHARE_CLIENT) : null;
      shares.set(registration.id, {
        ...registration,
        credentials,
        failedAttempts: lock?.count ?? 0,
        pendingChecks: 0,
        failuresResetAt: lock?.resetsAt ?? 0,
        lockedUntil: lock?.lockedUntil ?? 0,
      });
      return credentials;
    },
    replaceAccessCredentials(shareId, credentials) {
      const share = shares.get(shareId);
      if (!share) return false;
      share.credentials = credentials;
      share.failedAttempts = 0;
      share.failuresResetAt = 0;
      share.lockedUntil = 0;
      dropReceipts(shareId);
      presence.delete(shareId);
      store.endShareSessions(shareId);
      return true;
    },
    removeShare(shareId) {
      // Stored sessions stay until the share row is deleted. Without a
      // registered share they open nothing.
      shares.delete(shareId);
      dropReceipts(shareId);
      presence.delete(shareId);
    },
    watching(shareId) {
      const now = Date.now();
      return [...(presence.get(shareId)?.values() ?? [])]
        .filter((guest) => now - guest.seenAt <= WATCHING_MS)
        .map((guest) => ({ ...guest }));
    },
    endGuest(shareId, participantRef) {
      dropReceipts(shareId, participantRef);
      presence.get(shareId)?.delete(participantRef);
    },
    lockedUntil(shareId) {
      const lockedUntil = shares.get(shareId)?.lockedUntil ?? 0;
      return lockedUntil > Date.now() ? lockedUntil : null;
    },
    async close() {
      shares.clear();
      receipts.clear();
      presence.clear();
      await Promise.all([...open.keys()].map(closeWayIn));
      await stop(localServer);
      if (socketDir) await rm(socketDir, { recursive: true, force: true });
    },
  };
}
