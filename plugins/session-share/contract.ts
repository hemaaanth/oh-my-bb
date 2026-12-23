import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const shareModeSchema = z.enum(["view", "review"]);
export const guestRoleSchema = z.enum(["viewer", "reviewer"]);
export const shareGuestSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    role: guestRoleSchema,
    createdAt: z.number(),
    /** Set once the guest opened the link. Each link works once. */
    redeemedAt: z.number().nullable(),
    /** Serve shares only: the guest's Tailscale login, lowercased. Null for invite guests. */
    login: z.string().nullable(),
    /** True while the guest's page is open now. Kept in memory only. */
    watching: z.boolean().optional(),
  })
  .strict();
export const auditEventSchema = z.enum([
  "share_started", "share_stopped", "share_expired", "code_rotated",
  "invite_created", "joined", "redeem_refused", "guest_removed", "refused", "stop_failed", "start_failed",
]);
/** One audit row. It never holds secrets, cookies, invite codes or addresses. */
export const auditRowSchema = z
  .object({
    at: z.number(),
    shareId: z.string(),
    guestId: z.string().nullable(),
    guestName: z.string().nullable(),
    event: auditEventSchema,
    reason: z.string(),
  })
  .strict();
/** The way in. Cloudflare quick or custom, Tailscale Funnel (public) or Tailscale Serve (tailnet only). */
export const tunnelModeSchema = z.enum(["quick", "custom", "funnel", "serve"]);
export const wayInAvailabilitySchema = z.object({ available: z.boolean(), reason: z.string().nullable() }).strict();
/** A Tailscale login as sent in Tailscale-User-Login: plain ASCII, one @, no spaces. */
export const tailnetLoginSchema = z
  .string()
  .trim()
  .max(254)
  .regex(/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/, "Use a Tailscale login like name@example.com.")
  .transform((login) => login.toLowerCase());

export const shareStatusSchema = z
  .object({
    id: z.string(),
    threadId: z.string(),
    title: z.string(),
    mode: shareModeSchema,
    tunnelMode: tunnelModeSchema,
    publicUrl: z.string(),
    localUrl: z.string(),
    /** New shares use one invite link per guest. Old shares keep their code until v1.0.0. */
    access: z.enum(["invite", "password"]),
    /** Present only in the rotate result of an old password share. It is never stored. */
    accessCode: z.string().optional(),
    previewUrl: z.string().nullable(),
    ready: z.boolean(),
    startedAt: z.number(),
    expiresAt: z.number().nullable(),
    /** Set while the link is locked after too many wrong codes. */
    lockedUntil: z.number().nullable(),
    /** Quick tunnel only: set when a restart gave the share a new address. Links not yet sent must be resent. */
    addressChanged: z.boolean().optional(),
  })
  .strict();

/**
 * A public start that waits for the owner's OK in the thread composer.
 * `error` is set when the owner approved but the share did not start.
 */
const pendingStartSchema = z.object({
  tunnelMode: tunnelModeSchema,
  expiresAt: z.number(),
  error: z.string().nullable(),
});

export const rpcContract = defineRpcContract({
  status: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({
      share: shareStatusSchema.nullable(),
      customHostname: z.string(),
      customConfigured: z.boolean(),
      cloudflaredAvailable: z.boolean(),
      waysIn: z.object({
        quick: wayInAvailabilitySchema,
        custom: wayInAvailabilitySchema,
        funnel: wayInAvailabilitySchema,
        serve: wayInAvailabilitySchema,
      }),
      pinpointTargetUrl: z.string().nullable(),
      pending: pendingStartSchema.nullable(),
    }),
  },
  reviewTarget: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({ url: z.string().nullable() }),
  },
  share: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({ share: shareStatusSchema.nullable() }),
  },
  start: {
    input: z
      .object({
        threadId: z.string(),
        durationMinutes: z.number().int().min(0).max(525_600),
        mode: shareModeSchema,
        tunnelMode: tunnelModeSchema,
      })
      .strict(),
    /**
     * Serve starts at once. A public way in returns at once with `pending`, and
     * opens later, only if the owner approves in the thread and nobody cancelled.
     */
    output: z.object({ share: shareStatusSchema.nullable(), pending: pendingStartSchema.nullable() }),
  },
  /** Cancel a pending public start of the thread. Its confirm form closes and nothing opens. */
  cancelStart: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({ cancelled: z.boolean(), warning: z.string().optional() }),
  },
  list: {
    input: z.null(),
    output: z.object({
      shares: z.array(shareStatusSchema),
      /** Present while old plaintext codes may still be on disk. */
      scrubPending: z.boolean().optional(),
    }),
  },
  rotate: {
    input: z.object({ shareId: z.string() }).strict(),
    /** Set when Pinpoint did not confirm the cut-off of the old guests. */
    output: z.object({ share: shareStatusSchema, warning: z.string().optional() }),
  },
  addGuest: {
    input: z
      .object({
        shareId: z.string(),
        name: z.string().trim().min(1).max(60),
        role: guestRoleSchema,
        /** Required on Serve shares and refused elsewhere. The guest is let in by this login, not a link. */
        login: tailnetLoginSchema.optional(),
      })
      .strict(),
    /** The link holds the invite secret. It is shown once and stored only as a hash. Null for tailnet guests. */
    output: z.object({ guest: shareGuestSchema, link: z.string().nullable() }),
  },
  guests: {
    input: z.object({ shareId: z.string() }).strict(),
    output: z.object({
      guests: z.array(shareGuestSchema),
      /** Old password shares only: code guests whose page is open now. */
      watchingWithCode: z.number().int(),
    }),
  },
  removeGuest: {
    input: z.object({ shareId: z.string(), guestId: z.string() }).strict(),
    /** Set when access is closed but Pinpoint did not confirm the cut-off. */
    output: z.object({ removed: z.boolean(), warning: z.string().optional() }),
  },
  audit: {
    input: z.object({ threadId: z.string() }).strict(),
    /** Newest first, across every share of the thread. */
    output: z.object({ rows: z.array(auditRowSchema) }),
  },
  revoke: {
    input: z.object({ shareId: z.string() }).strict(),
    /** Set when access is closed but the revoke is not yet on disk. */
    output: z.object({ stopped: z.boolean(), warning: z.string().optional() }),
  },
  stop: {
    input: z.object({ threadId: z.string() }).strict(),
    /** Set when access is closed but the revoke is not yet on disk. */
    output: z.object({ stopped: z.boolean(), warning: z.string().optional() }),
  },
});

export type ShareMode = z.infer<typeof shareModeSchema>;
export type TunnelMode = z.infer<typeof tunnelModeSchema>;
export type ShareStatus = z.infer<typeof shareStatusSchema>;
export type ShareGuestStatus = z.infer<typeof shareGuestSchema>;
export type PendingStart = z.infer<typeof pendingStartSchema>;
export type WayInAvailability = z.infer<typeof wayInAvailabilitySchema>;
export type AuditRowStatus = z.infer<typeof auditRowSchema>;
