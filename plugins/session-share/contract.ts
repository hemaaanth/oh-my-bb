import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const shareModeSchema = z.enum(["view", "review"]);
export const guestRoleSchema = z.enum(["viewer", "reviewer"]);
/**
 * What guests see besides messages. Set at start and fixed for the share.
 * `messages`: user and agent messages. `tools`: plus one-line tool
 * summaries. `changes`: plus compact diffs of file edits.
 */
export const detailLevelSchema = z.enum(["messages", "tools", "changes"]);
export type DetailLevel = z.infer<typeof detailLevelSchema>;
const shareGuestSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    role: guestRoleSchema,
    createdAt: z.number(),
    /** Set once the guest opened the link. Each link works once. */
    redeemedAt: z.number().nullable(),
  })
  .strict();
/**
 * The only way in: the owner's named Cloudflare tunnel on a custom hostname.
 * Stored rows and guest sessions keep this value, so old links keep working.
 */
export const tunnelModeSchema = z.enum(["custom"]);
/** The guest listener answers this path, so a check through the public URL proves it reached us. */
export const HEALTH_PATH = "/.session-share/health";

const shareStatusSchema = z
  .object({
    id: z.string(),
    threadId: z.string(),
    title: z.string(),
    mode: shareModeSchema,
    detailLevel: detailLevelSchema,
    tunnelMode: tunnelModeSchema,
    publicUrl: z.string(),
    localUrl: z.string(),
    previewUrl: z.string().nullable(),
    ready: z.boolean(),
    startedAt: z.number(),
    expiresAt: z.number().nullable(),
  })
  .strict();

/**
 * A public start that waits for the owner's OK in the thread composer.
 * `error` is set when the owner approved but the share did not start.
 */
const pendingStartSchema = z.object({
  expiresAt: z.number(),
  error: z.string().nullable(),
});

export const rpcContract = defineRpcContract({
  status: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({
      share: shareStatusSchema.nullable(),
      /** Null when sharing can start. Otherwise what is missing; the setup page explains it. */
      unavailableReason: z.string().nullable(),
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
        detailLevel: detailLevelSchema.default("messages"),
      })
      .strict(),
    /**
     * Sharing is public, so start returns at once with `pending`. The share
     * opens later, only if the owner approves in the thread and nobody cancelled.
     */
    output: z.object({ share: shareStatusSchema.nullable(), pending: pendingStartSchema.nullable() }),
  },
  /** Cancel a pending public start of the thread. Its confirm form closes and nothing opens. */
  cancelStart: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({ cancelled: z.boolean() }),
  },
  list: {
    input: z.null(),
    output: z.object({ shares: z.array(shareStatusSchema) }),
  },
  addGuest: {
    input: z
      .object({
        shareId: z.string(),
        name: z.string().trim().min(1).max(60),
        role: guestRoleSchema,
      })
      .strict(),
    /** The link holds the invite secret. It is shown once and stored only as a hash. */
    output: z.object({ guest: shareGuestSchema, link: z.string() }),
  },
  guests: {
    input: z.object({ shareId: z.string() }).strict(),
    output: z.object({ guests: z.array(shareGuestSchema) }),
  },
  removeGuest: {
    input: z.object({ shareId: z.string(), guestId: z.string() }).strict(),
    /** Set when access is closed but Pinpoint did not confirm the cut-off. */
    output: z.object({ removed: z.boolean(), warning: z.string().optional() }),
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
