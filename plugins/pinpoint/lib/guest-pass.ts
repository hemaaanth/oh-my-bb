import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type DatabaseNamespace from "better-sqlite3";
import {
  experimental_PluginRpcRefusal,
  type ExperimentalPluginRpcHandlerContext,
} from "@get-bb/plugin-sdk";

type Database = DatabaseNamespace.Database;

/** The only plugin allowed to act for review guests. */
export const GUEST_CALLER_PLUGIN_ID = "session-share";
export const GUEST_PASS_TTL_MS = 60 * 60_000;
/** Most passes that may be active at once. Renewing a review's pass does not count again. */
export const MAX_ACTIVE_GUEST_PASSES = 256;
/**
 * Appended to lib/store.ts `migrations`. A review keeps its thread, preview
 * origin and revoked marker after its pass expires or is revoked, so the
 * review can never be rebound. The current pass is a separate row.
 */
export const guestPassMigrations = [
  `CREATE TABLE IF NOT EXISTS guest_reviews (
      review_ref TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      preview_origin TEXT NOT NULL,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS guest_passes (
      review_ref TEXT PRIMARY KEY,
      pass_id TEXT NOT NULL,
      pass_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_guest_pass_expiry ON guest_passes(expires_at)`,
] as const;

/** The pass a guest call was allowed with. */
export interface GuestPassTicket { reviewRef: string; passId: string }
interface ReviewRow { thread_id: string; preview_origin: string; revoked_at: number | null }
interface PassRow { pass_id: string; pass_hash: string; expires_at: number }
interface PassScope { threadId: string; url: string; reviewRef: string; pass: string }

const digest = (pass: string) => createHash("sha256").update(pass).digest();
/** An expected refusal. Callers receive `code: "forbidden"`. */
export const forbidden = (message: string) => new experimental_PluginRpcRefusal({ code: "forbidden", message });
const INVALID = "The guest pass is invalid, expired or revoked.";

export function requireGuestCaller(context: ExperimentalPluginRpcHandlerContext | undefined): void {
  const caller = context?.experimental_caller;
  if (caller?.kind !== "plugin" || caller.pluginId !== GUEST_CALLER_PLUGIN_ID) {
    throw forbidden("Guest review calls are accepted only from Session Share.");
  }
}

/** IPv6 text (no brackets) as eight 16-bit groups, or null. */
function ipv6Groups(text: string): number[] | null {
  const [head, tail, extra] = text.split("::");
  if (extra !== undefined) return null;
  const parse = (part: string | undefined) => (part ? part.split(":") : []).map((group) => {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return Number.NaN;
    return Number.parseInt(group, 16);
  });
  const left = parse(head);
  const right = parse(tail);
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array<number>(tail === undefined ? 0 : missing).fill(0), ...right];
  return groups.some(Number.isNaN) ? null : groups;
}

/**
 * True for every name of this machine: localhost, *.localhost, 127.0.0.0/8,
 * 0.0.0.0/8, [::], [::1], and IPv4-mapped, -compatible or NAT64 forms of those.
 * Takes a WHATWG URL hostname, which already folds decimal, octal and hex IPv4.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const ipv4 = host.match(/^(\d+)\.\d+\.\d+\.\d+$/);
  if (ipv4) return ipv4[1] === "127" || ipv4[1] === "0";
  if (!host.startsWith("[") || !host.endsWith("]")) return false;
  const groups = ipv6Groups(host.slice(1, -1));
  if (!groups) return false;
  const [a, b, c, d, e, f, g, h] = groups as [number, number, number, number, number, number, number, number];
  const firstOctet = g >> 8;
  const zeroPrefix = a === 0 && b === 0 && c === 0 && d === 0 && e === 0;
  if (zeroPrefix && f === 0 && g === 0 && (h === 0 || h === 1)) return true;
  const embeds = (zeroPrefix && (f === 0 || f === 0xffff)) ||
    (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0);
  return embeds && (firstOctet === 127 || firstOctet === 0);
}

/** The local port a URL reaches on this machine, or null when it is not a loopback name. */
function localPort(url: URL): string | null {
  const connectPort = url.hostname.match(/^[a-z0-9-]+--([1-9]\d{0,4})\.getbb\.app$/i)?.[1];
  if (connectPort) return connectPort;
  if (!isLoopbackHost(url.hostname)) return null;
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

/**
 * Refuses a preview origin that is one of BB's own servers: the same origin,
 * or any loopback alias (or BB Connect share) of a loopback BB port.
 */
export function assertNotBbServer(previewOrigin: string, bbUrls: readonly string[]): void {
  const preview = new URL(previewOrigin);
  const previewPort = localPort(preview);
  for (const value of bbUrls) {
    const server = new URL(value);
    if (server.origin === preview.origin) throw forbidden("A guest preview cannot use a BB origin.");
    const serverPort = localPort(server);
    if (previewPort !== null && serverPort !== null && previewPort === serverPort) {
      throw forbidden("A guest preview cannot use BB's own port.");
    }
  }
}

/** Every method is synchronous, so a check and the write that follows it cannot interleave with a revoke. */
export function guestPasses(db: Database) {
  const review = (reviewRef: string) =>
    db.prepare(`SELECT thread_id, preview_origin, revoked_at FROM guest_reviews WHERE review_ref=?`).get(reviewRef) as ReviewRow | undefined;
  const currentPass = (reviewRef: string, now: number) =>
    db.prepare(`SELECT pass_id, pass_hash, expires_at FROM guest_passes WHERE review_ref=? AND expires_at>?`).get(reviewRef, now) as PassRow | undefined;

  /** True while the pass behind `ticket` still holds. */
  function holds(ticket: GuestPassTicket, now = Date.now()): boolean {
    const bound = review(ticket.reviewRef);
    return Boolean(bound && bound.revoked_at === null && currentPass(ticket.reviewRef, now)?.pass_id === ticket.passId);
  }

  return {
    /** Issues a new pass. Passing a `reviewRef` renews that review and replaces its old pass. */
    issue(input: { threadId: string; previewOrigin: string; reviewRef?: string | undefined }, now = Date.now()) {
      return db.transaction(() => {
        db.prepare(`DELETE FROM guest_passes WHERE expires_at<=?`).run(now);
        const reviewRef = input.reviewRef ?? `review_${randomBytes(32).toString("hex")}`;
        const bound = review(reviewRef);
        if (bound && bound.revoked_at !== null) throw forbidden("This review was revoked.");
        if (bound && bound.thread_id !== input.threadId) throw forbidden("This review belongs to another thread.");
        if (bound && bound.preview_origin !== input.previewOrigin) throw forbidden("This review belongs to another preview origin.");
        if (!currentPass(reviewRef, now)) {
          const { active } = db.prepare(`SELECT COUNT(*) AS active FROM guest_passes`).get() as { active: number };
          if (active >= MAX_ACTIVE_GUEST_PASSES) throw forbidden("Too many guest passes are active. Stop a share and try again.");
        }
        if (!bound) {
          db.prepare(`INSERT INTO guest_reviews (review_ref, thread_id, preview_origin, revoked_at, created_at) VALUES (?,?,?,NULL,?)`)
            .run(reviewRef, input.threadId, input.previewOrigin, now);
        }
        const pass = randomBytes(32).toString("base64url");
        const expiresAt = now + GUEST_PASS_TTL_MS;
        db.prepare(`INSERT OR REPLACE INTO guest_passes (review_ref, pass_id, pass_hash, expires_at) VALUES (?,?,?,?)`)
          .run(reviewRef, randomBytes(16).toString("hex"), digest(pass).toString("hex"), expiresAt);
        return { reviewRef, pass, expiresAt };
      })();
    },
    /** Ends the pass and leaves a tombstone, so the review can never be renewed. */
    revoke(reviewRef: string, now = Date.now()): void {
      db.transaction(() => {
        db.prepare(`DELETE FROM guest_passes WHERE review_ref=?`).run(reviewRef);
        db.prepare(
          `INSERT INTO guest_reviews (review_ref, thread_id, preview_origin, revoked_at, created_at) VALUES (?, '', '', ?, ?)
           ON CONFLICT(review_ref) DO UPDATE SET revoked_at=COALESCE(revoked_at, excluded.revoked_at)`,
        ).run(reviewRef, now, now);
      })();
    },
    /** Refuses callers other than Session Share, and any wrong, expired, revoked or out-of-scope pass. */
    check(context: ExperimentalPluginRpcHandlerContext | undefined, scope: PassScope, now = Date.now()): GuestPassTicket {
      requireGuestCaller(context);
      // Every guest call needs a pass. There is no passless mode.
      if (typeof scope.pass !== "string" || !scope.pass) throw forbidden("A guest pass is required.");
      const bound = review(scope.reviewRef);
      const stored = currentPass(scope.reviewRef, now);
      const expected = stored ? Buffer.from(stored.pass_hash, "hex") : null;
      const given = digest(scope.pass);
      const valid = bound && bound.revoked_at === null && stored && expected &&
        expected.length === given.length && timingSafeEqual(expected, given) &&
        bound.thread_id === scope.threadId && new URL(scope.url).origin === bound.preview_origin;
      if (!valid) throw forbidden(INVALID);
      return { reviewRef: scope.reviewRef, passId: stored.pass_id };
    },
    holds,
    /** Throws unless `ticket` still holds. Call it inside the write that depends on the ticket. */
    assertHolds(ticket: GuestPassTicket, now = Date.now()): void {
      if (!holds(ticket, now)) throw forbidden(INVALID);
    },
  };
}
