import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  experimental_PluginRpcRefusal,
  type ExperimentalPluginRpcHandlerContext,
  type PluginKvStorage,
} from "@get-bb/plugin-sdk";

/** The only plugin allowed to act for review guests. */
export const GUEST_CALLER_PLUGIN_ID = "session-share";
export const GUEST_PASS_TTL_MS = 60 * 60_000;
/**
 * Legacy mode lets Session Share call guest RPCs without a pass, and lets a
 * guest move the owner's panel through `navigateLiveTarget`. Turn it off once
 * Session Share sends a pass on every guest call.
 */
export const guestPassPolicy = { allowMissingPass: true };

interface StoredPass { hash: string; threadId: string; previewOrigin: string; expiresAt: number }
interface PassScope { threadId: string; url: string; reviewRef: string; pass?: string | undefined }

const PREFIX = "guest-pass:";
const digest = (pass: string) => createHash("sha256").update(pass).digest();
const forbidden = (message: string) => new experimental_PluginRpcRefusal({ code: "forbidden", message });

export function requireGuestCaller(context: ExperimentalPluginRpcHandlerContext | undefined): void {
  const caller = context?.experimental_caller;
  if (caller?.kind !== "plugin" || caller.pluginId !== GUEST_CALLER_PLUGIN_ID) {
    throw forbidden("Guest review calls are accepted only from Session Share.");
  }
}

export function requireLegacyGuestCaller(context: ExperimentalPluginRpcHandlerContext | undefined): void {
  requireGuestCaller(context);
  if (!guestPassPolicy.allowMissingPass) throw forbidden("Guests cannot move the owner's Pinpoint panel.");
}

export function guestPasses(kv: PluginKvStorage) {
  async function sweep(now: number) {
    for (const key of await kv.list(PREFIX)) {
      const stored = await kv.get<StoredPass>(key);
      if (!stored || stored.expiresAt <= now) await kv.delete(key);
    }
  }
  return {
    /** Issues a new pass. Passing a `reviewRef` renews that review and replaces its old pass. */
    async issue(input: { threadId: string; previewOrigin: string; reviewRef?: string | undefined }, now = Date.now()) {
      await sweep(now);
      const reviewRef = input.reviewRef ?? `review_${randomBytes(32).toString("hex")}`;
      const current = await kv.get<StoredPass>(PREFIX + reviewRef);
      if (current && current.threadId !== input.threadId) throw forbidden("This review belongs to another thread.");
      const pass = randomBytes(32).toString("base64url");
      const expiresAt = now + GUEST_PASS_TTL_MS;
      await kv.set(PREFIX + reviewRef, {
        hash: digest(pass).toString("hex"), threadId: input.threadId, previewOrigin: input.previewOrigin, expiresAt,
      } satisfies StoredPass);
      return { reviewRef, pass, expiresAt };
    },
    revoke(reviewRef: string) { return kv.delete(PREFIX + reviewRef); },
    /** Refuses callers other than Session Share, and any wrong, expired, revoked or out-of-scope pass. */
    async check(context: ExperimentalPluginRpcHandlerContext | undefined, scope: PassScope, now = Date.now()) {
      requireGuestCaller(context);
      if (scope.pass === undefined) {
        if (guestPassPolicy.allowMissingPass) return;
        throw forbidden("A guest pass is required.");
      }
      const stored = await kv.get<StoredPass>(PREFIX + scope.reviewRef);
      const expected = stored ? Buffer.from(stored.hash, "hex") : null;
      const given = digest(scope.pass);
      const valid = stored && expected && expected.length === given.length && timingSafeEqual(expected, given) &&
        stored.expiresAt > now && stored.threadId === scope.threadId && new URL(scope.url).origin === stored.previewOrigin;
      if (!valid) throw forbidden("The guest pass is invalid, expired or revoked.");
    },
  };
}
