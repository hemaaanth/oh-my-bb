import { z } from "zod";
import {
  afsAnnotationSchema, captureSchema, guestReviewSchema, pinpointContextSchema,
  threadMessageSchema, workflowStateSchema,
} from "./afs";
import { annotationKinds } from "./afs-vocabulary";
import { GUEST_PREVIEW_ISOLATION_VERSION } from "./protocol";

export interface GuestPermissions {
  capture: boolean;
  reply: boolean;
  delete: boolean;
}

export const guestActorSchema = guestReviewSchema.omit({ pendingOwnerDispatch: true });
export type GuestActor = z.infer<typeof guestActorSchema>;
// Secret from `issueGuestPass`. Every guest call needs one.
export const guestPassSchema = z.string().min(1).max(256);
/** The pass fields of a guest call that acts for a review but not for one guest. */
export const guestPassScopeShape = {
  threadId: z.string().min(1), reviewRef: guestActorSchema.shape.reviewRef, pass: guestPassSchema,
};
export const guestReviewScopeSchema = guestActorSchema.extend({
  isolationVersion: z.literal(GUEST_PREVIEW_ISOLATION_VERSION),
  threadId: z.string().min(1), url: z.string().url(), pass: guestPassSchema,
}).strict();
export type GuestReviewScope = z.infer<typeof guestReviewScopeSchema>;
export const guestRowInputSchema = guestReviewScopeSchema.extend({ id: z.string().min(1) }).strict();
const guestCaptureBaseSchema = captureSchema.omit({ sourceFile: true }).extend({
  ...guestActorSchema.shape,
  isolationVersion: z.literal(GUEST_PREVIEW_ISOLATION_VERSION),
  threadId: z.string().min(1), url: z.string().url(), comment: z.string().max(4_000), pass: guestPassSchema,
  // No `.catch` here: Session Share sends only known kinds, and its JSON Schema copy cannot express a fallback.
  kind: z.enum(annotationKinds).nullish(),
}).strict();
// A text edit may have a blank comment. Every other capture needs one.
// Each rule is plain JSON Schema (anyOf, enum, pattern), so Session Share's
// fixture copy enforces exactly what Pinpoint enforces. See guest-rpc-contract.test.ts.
export const guestCaptureInputSchema = z.union([
  guestCaptureBaseSchema.extend({ kind: z.literal("text-edit") }),
  guestCaptureBaseSchema.extend({
    kind: z.enum(annotationKinds.filter((kind) => kind !== "text-edit") as ["feedback", "placement", "rearrange"]).nullish(),
    comment: z.string().max(4_000).regex(/\S/, "A capture needs a comment."),
  }),
]);
export const guestCaptureReceiptSchema = z.object({
  captureId: z.string(),
  screenshotUpload: z.object({ token: z.string(), expiresAt: z.number() }).nullable(),
}).strict();

export const guestFeedbackSchema = z.object({
  revision: z.string(),
  capture: z.object({ comment: z.string().max(4_000), textNew: z.string().max(500).nullable() }).strict().nullable(),
  messages: z.array(z.object({ id: z.string(), content: z.string().trim().min(1).max(4_000) }).strict()),
}).strict();
export type GuestFeedback = z.infer<typeof guestFeedbackSchema>;

// A whitelist, not a redacted owner-row copy. Nested private extensions are stripped.
export const publicGuestAnnotationSchema = afsAnnotationSchema.pick({
  id: true, comment: true, elementPath: true, timestamp: true,
  x: true, y: true, element: true, url: true, selectedText: true,
  kind: true, textOld: true, textNew: true,
}).extend({
  pinpoint: pinpointContextSchema.pick({
    selector: true, pathname: true, title: true, authorRole: true,
    anchorOffset: true, xIsPercentage: true,
  }).strip().extend({ ownerEdited: z.boolean().optional() }),
  thread: z.array(threadMessageSchema.pick({ role: true, content: true, guest: true }).strip().extend({
    ownerEdited: z.boolean().optional(),
  })),
}).strip();
export const guestRowSchema = z.object({
  annotation: publicGuestAnnotationSchema,
  workflowState: workflowStateSchema,
  summary: z.string().nullable(), screenshots: z.array(z.enum(["element", "viewport"])),
  createdAt: z.number(), guestPending: z.boolean(), guestCanDelete: z.boolean(),
  authoredByGuest: z.boolean(),
}).strict();
export type GuestRow = z.infer<typeof guestRowSchema>;

export const preparedGuestResourceSchema = z.object({
  isolationVersion: z.literal(GUEST_PREVIEW_ISOLATION_VERSION),
  headers: z.record(z.string(), z.string()),
  contentType: z.string(), bodyBase64: z.string(),
}).strict();
