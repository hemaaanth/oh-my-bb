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
  })
  .strict();
export const tunnelModeSchema = z.enum(["quick", "custom"]);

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
  })
  .strict();

export const rpcContract = defineRpcContract({
  status: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({
      share: shareStatusSchema.nullable(),
      customHostname: z.string(),
      customConfigured: z.boolean(),
      cloudflaredAvailable: z.boolean(),
      pinpointTargetUrl: z.string().nullable(),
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
    output: z.object({ share: shareStatusSchema }),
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
    output: z.object({ share: shareStatusSchema }),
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
