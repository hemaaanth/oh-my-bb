import { z } from "zod";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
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
import type { ShareStatus } from "./contract.js";
import { PREVIEW_ERROR_HEADERS, preparedPreviewSchema, PREVIEW_MAX_BYTES } from "./preview-contract.js";
import type { GuestRow } from "./guest-review-contract.js";

const COOKIE_NAME = "bb_session_share";
const MAX_BODY_BYTES = 64 * 1024;
const UNLOCK_BODY_BYTES = 1024;
const UNLOCK_BODY_TIMEOUT_MS = 10_000;
const SESSION_TTL_MS = 4 * 60 * 60 * 1_000;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1_000;
const MAX_ATTEMPTS = 12;
// A share locks after this many wrong codes in one attempt window, from any
// mix of clients. This bounds guessing even when many addresses are used.
const SHARE_LOCK_THRESHOLD = 30;
const SHARE_LOCK_MS = 15 * 60 * 1_000;
const MAX_SESSIONS = 2_000;
const MAX_ATTEMPT_BUCKETS = 10_000;
const MAX_SCREENSHOT_RECEIPTS = 50;
const MAX_GUEST_SHARES = 200;
const LOCKED_MESSAGE =
  "This link is locked after too many wrong codes. Ask the owner for a new code.";
const unlockBodySchema = z.object({ accessCode: z.string().catch("") });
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

/** Returns false once the guest's session, or the share, has ended. */
export type StillAllowed = () => boolean;

export interface GuestShareRegistration {
  id: string;
  accessCode?: string;
  accessCredentials?: GuestAccessCredentials;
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
   * rotate or lockout during a slow body still ends the request.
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

interface GuestServerOptions {
  /**
   * The tunnel listener's port. cloudflared sends guest traffic here. Only
   * this listener reads `cf-connecting-ip`, and only for a share's own
   * public Host. A separate loopback listener on a random port serves local
   * requests and never reads that header.
   */
  port: number;
  log(message: string): void;
  /** Called once when a share locks after too many wrong codes. */
  onLockout?(shareId: string, lockedUntil: number): void;
  /** How long an unlock body may take to arrive. Tests shorten it. */
  unlockBodyTimeoutMs?: number;
}

interface RegisteredGuestShare extends GuestShareRegistration {
  accessCodeSalt: Buffer;
  accessCodeHash: Buffer;
  /** Wrong codes confirmed by the hash check in this window. */
  failedAttempts: number;
  /** Unlock checks still running. They count toward the burst limit only. */
  pendingChecks: number;
  failuresResetAt: number;
  lockedUntil: number;
}

interface GuestSession {
  shareId: string;
  csrfToken: string;
  proxyToken: string;
  expiresAt: number;
  participantRef: string;
  screenshotReceipts: Map<string, ScreenshotReceipt>;
}

interface AttemptBucket {
  count: number;
  resetsAt: number;
}

export interface GuestServerHandle {
  /** Loopback listener for local use. It never trusts tunnel headers. */
  localUrl: string;
  /** Tunnel listener. Point cloudflared here, and nothing else. */
  tunnelUrl: string;
  addShare(
    registration: GuestShareRegistration,
  ): Promise<GuestAccessCredentials>;
  /**
   * Replace a share's access credentials. Ends its guest sessions and clears
   * any lockout. Returns false when the share is not registered.
   */
  replaceAccessCredentials(
    shareId: string,
    credentials: GuestAccessCredentials,
  ): boolean;
  removeShare(shareId: string): void;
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

type Listener = "tunnel" | "local";

/**
 * Decide who sent a request. `x-forwarded-*` is never read.
 *
 * The local listener accepts only its own loopback Host and uses the socket
 * address. The tunnel listener accepts only a live share's public Host and
 * reads `cf-connecting-ip`, which the Cloudflare edge sets.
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
): RequestAccess | null {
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
  const sessions = new Map<string, GuestSession>();
  const proxySessions = new Map<string, GuestSession>();
  const attempts = new Map<string, AttemptBucket>();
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

  function dropSession(token: string, session: GuestSession): void {
    sessions.delete(token);
    proxySessions.delete(session.proxyToken);
  }

  function dropShareAccess(shareId: string): void {
    for (const [token, session] of sessions) {
      if (session.shareId === shareId) dropSession(token, session);
    }
    for (const key of attempts.keys()) {
      if (key.startsWith(`${shareId}:`)) attempts.delete(key);
    }
  }

  const handle = (listener: Listener) => async (request: IncomingMessage, response: ServerResponse) => {
    try {
      const url = new URL(request.url ?? "/", "http://session-share.local");
      if (/^\/s\/[^/]+\/(?:sandbox|preview)\//.test(url.pathname)) {
        for (const [name, value] of Object.entries(PREVIEW_ERROR_HEADERS)) response.setHeader(name, value);
      }
      const access = requestAccess(request, listener, localPort, publicHosts());
      if (!access) {
        sendJson(response, 421, { error: "Unknown host." });
        return;
      }
      if (!isPublicRead(request) && request.headers.origin !== access.origin) {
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
      const share = shares.get(shareId);
      if (!share) {
        if (isPublicRead(request) && route === "") {
          sendHtml(response, 404, renderUnavailablePage(), request.method);
        } else {
          sendJson(response, 404, { error: "This shared session is unavailable." });
        }
        return;
      }
      // A share answers on the tunnel listener only under its own public host.
      if (listener === "tunnel" && share.publicHost?.()?.toLowerCase() !== access.host) {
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
          sendJson(response, 415, { error: "Guest actions require JSON." });
          return;
        }
      }
      if (isPublicRead(request) && route === "og.png") {
        // One generic image for every share. It names no project or thread.
        openGraphImage ??= renderOpenGraphImage();
        sendPng(response, await openGraphImage, request.method);
        return;
      }
      const token = requestCookie(request);
      let session = token ? sessions.get(token) : undefined;
      if (
        session &&
        (session.shareId !== shareId || session.expiresAt <= now)
      ) {
        dropSession(token!, session);
        session = undefined;
      } else if (token && !session) {
        sessions.delete(token);
      }
      // Rotate and revoke can land while a request waits. Check again after
      // every await, and right before every queued write.
      const shareLive = (at: number) =>
        shares.get(shareId) === share && (share.expiresAt === null || share.expiresAt > at);
      // Bound before the first await: a body that arrives after a lockout
      // belongs to the guest actions that the lockout ended.
      const bind = (allowed: StillAllowed) => share.bindGuestRequest?.(allowed) ?? allowed;
      const stillAllowed = bind(() => {
        const at = Date.now();
        return shareLive(at) && session !== undefined && sessions.get(token!) === session && session.expiresAt > at;
      });

      if (isPublicRead(request) && route === "") {
        setCommonHeaders(response);
        response.statusCode = 200;
        response.setHeader("content-type", "text/html; charset=utf-8");
        const publicOrigin = access.origin;
        const imageUrl = `${publicOrigin}/s/${encodeURIComponent(shareId)}/og.png`;
        const html = renderGuestPage(
          Boolean(session),
          share.reviewEnabled,
          imageUrl,
        );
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

      if (request.method === "POST" && route === "api/unlock") {
        if (share.lockedUntil > now) {
          sendJson(response, 429, { error: LOCKED_MESSAGE });
          return;
        }
        const attemptKey = `${shareId}:${access.client}`;
        const currentBucket = attempts.get(attemptKey);
        const bucket =
          currentBucket && currentBucket.resetsAt > now
            ? currentBucket
            : { count: 0, resetsAt: now + ATTEMPT_WINDOW_MS };
        if (bucket.count >= MAX_ATTEMPTS) {
          sendJson(response, 429, { error: "Too many attempts. Try again later." });
          return;
        }
        bucket.count += 1;
        // Always store the bucket. An expired one is replaced, not kept.
        attempts.set(attemptKey, bucket);
        for (const [key, expiredBucket] of attempts) {
          if (expiredBucket.resetsAt <= now) attempts.delete(key);
        }
        capMap(attempts, MAX_ATTEMPT_BUCKETS);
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
        const credentials = { salt: share.accessCodeSalt, hash: share.accessCodeHash };
        try {
          correct = await verifyAccessCode(body.accessCode, credentials.salt, credentials.hash);
        } finally {
          share.pendingChecks -= 1;
        }
        // A rotate during the check makes the result stale. Count nothing.
        const rotated = share.accessCodeHash !== credentials.hash;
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
          }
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
        for (const [expiredToken, expiredSession] of sessions) {
          if (expiredSession.expiresAt <= now) dropSession(expiredToken, expiredSession);
        }
        attempts.delete(attemptKey);
        const token = randomBytes(32).toString("base64url");
        const sessionExpiresAt = Math.min(
          share.expiresAt ?? Number.POSITIVE_INFINITY,
          now + SESSION_TTL_MS,
        );
        const session: GuestSession = {
          shareId,
          csrfToken: randomBytes(24).toString("base64url"),
          proxyToken: randomBytes(32).toString("base64url"),
          expiresAt: sessionExpiresAt,
          participantRef: randomBytes(32).toString("hex"),
          screenshotReceipts: new Map(),
        };
        sessions.set(token, session);
        proxySessions.set(session.proxyToken, session);
        capMap(sessions, MAX_SESSIONS, (_token, evicted) => {
          proxySessions.delete(evicted.proxyToken);
        });
        response.setHeader(
          "set-cookie",
          `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/s/${encodeURIComponent(shareId)}/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.max(1, Math.floor((sessionExpiresAt - now) / 1_000))}`,
        );
        sendJson(response, 200, { ok: true });
        return;
      }

      const bootstrap = route.match(/^sandbox\/([A-Za-z0-9_-]+)\/proxy$/);
      const resource = route.match(/^preview\/([A-Za-z0-9_-]+)(\/.*)$/);
      if (bootstrap || resource) {
        const proxyToken = (bootstrap ?? resource)![1]!;
        const proxySession = proxySessions.get(proxyToken);
        const proxyStillAllowed = bind(() => {
          const at = Date.now();
          return shareLive(at) && proxySession !== undefined && proxySessions.get(proxyToken) === proxySession && proxySession.expiresAt > at;
        });
        if (!proxySession || proxySession.shareId !== shareId || proxySession.expiresAt <= now) {
          if (proxySession) proxySessions.delete(proxyToken);
          sendJson(response, 401, { error: "Shared preview access expired." });
          return;
        }
        if (!share.reviewEnabled || !share.proxyRequest || !share.previewUrl) {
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
        sendJson(response, 401, { error: "Access code required." });
        return;
      }
      if (
        request.method === "POST" &&
        route === "api/navigation" &&
        share.navigate
      ) {
        if (!share.reviewEnabled) {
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
        const shot = await share.loadScreenshot({ id, kind }, session.participantRef, stillAllowed);
        if (!stillAllowed()) throw new GuestAccessEndedError();
        sendJson(response, 200, { shot });
        return;
      }

      if (request.method === "GET" && route === "api/state") {
        const state = await share.getState(session.participantRef, stillAllowed);
        if (!stillAllowed()) throw new GuestAccessEndedError();
        sendJson(response, 200, {
          ...state,
          expiresIn: formatExpiryLabel(state.share.expiresAt, now),
          csrfToken: session.csrfToken,
          proxyToken: session.proxyToken,
        });
        return;
      }

      if (request.method === "POST" && route === "api/preview-screenshot-upload") {
        if (!share.reviewEnabled || !share.uploadScreenshot || request.headers["x-share-csrf"] !== session.csrfToken) {
          sendJson(response, 403, { error: "Invalid screenshot session." });
          return;
        }
        const body = screenshotUploadSchema.parse(JSON.parse((await readBody(request, 2 * 1024 * 1024 + 4_096)).toString("utf8")));
        const receipt = session.screenshotReceipts.get(body.clientId);
        if (receipt && receipt.expiresAt <= Date.now()) session.screenshotReceipts.delete(body.clientId);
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
          for (const [id, receipt] of session.screenshotReceipts) {
            if (receipt.expiresAt <= Date.now()) session.screenshotReceipts.delete(id);
          }
          const pageUrl = new URL(capture.pageUrl);
          pageUrl.hash = "";
          session.screenshotReceipts.set(capture.captureId, {
            token: capture.screenshotUpload.token,
            expiresAt: Math.min(capture.screenshotUpload.expiresAt, Date.now() + 60_000, session.expiresAt),
            pageUrl: pageUrl.href,
            kinds: new Set(),
          });
          capMap(session.screenshotReceipts, MAX_SCREENSHOT_RECEIPTS);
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
  // The tunnel connector is the only client that should use the tunnel port.
  // Loopback guests use their own random port, so a forged tunnel header on the
  // local port is never trusted.
  const tunnelServer = createServer(handle("tunnel"));
  const localServer = createServer(handle("local"));
  let tunnelPort: number;
  try {
    tunnelPort = await listen(tunnelServer, options.port);
    localPort = await listen(localServer, 0);
  } catch (error) {
    await Promise.all([stop(tunnelServer), stop(localServer)]);
    throw error;
  }

  return {
    localUrl: `http://127.0.0.1:${localPort}`,
    tunnelUrl: `http://127.0.0.1:${tunnelPort}`,
    async addShare(registration) {
      if (!shares.has(registration.id) && shares.size >= MAX_GUEST_SHARES) {
        throw new Error("Too many live shared sessions.");
      }
      const credentials =
        registration.accessCredentials ??
        (registration.accessCode
          ? await hashAccessCode(registration.accessCode)
          : null);
      if (!credentials) {
        throw new Error("Shared session access credentials are missing");
      }
      openGraphImage ??= renderOpenGraphImage();
      await openGraphImage;
      shares.set(registration.id, {
        ...registration,
        accessCodeSalt: credentials.salt,
        accessCodeHash: credentials.hash,
        failedAttempts: 0,
        pendingChecks: 0,
        failuresResetAt: 0,
        lockedUntil: 0,
      });
      return credentials;
    },
    replaceAccessCredentials(shareId, credentials) {
      const share = shares.get(shareId);
      if (!share) return false;
      share.accessCodeSalt = credentials.salt;
      share.accessCodeHash = credentials.hash;
      share.failedAttempts = 0;
      share.failuresResetAt = 0;
      share.lockedUntil = 0;
      dropShareAccess(shareId);
      return true;
    },
    removeShare(shareId) {
      shares.delete(shareId);
      dropShareAccess(shareId);
    },
    async close() {
      shares.clear();
      sessions.clear();
      proxySessions.clear();
      attempts.clear();
      await Promise.all([stop(tunnelServer), stop(localServer)]);
    },
  };
}
