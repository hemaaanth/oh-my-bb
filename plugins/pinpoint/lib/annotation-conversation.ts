export type AnnotationMessageRole = "human" | "agent";

export interface AnnotationMessageView {
  role: AnnotationMessageRole;
  content: string;
  guest?: boolean;
  /** The guest who wrote it, for owner views. */
  guestRef?: string;
  id?: string;
  ownerEdited?: boolean;
}

export function annotationConversation(input: {
  comment: string;
  authorRole?: AnnotationMessageRole;
  authoredByGuest?: boolean;
  authorGuestRef?: string;
  ownerEdited?: boolean;
  thread: AnnotationMessageView[];
}): {
  authoredByAgent: boolean;
  messages: AnnotationMessageView[];
} {
  const first = input.thread[0];
  // Older agent-authored annotations predate authorRole. They stored the
  // opening agent comment as the first thread turn; human-authored notes only
  // began accumulating thread turns once an agent replied.
  const authoredByAgent = input.authorRole
    ? input.authorRole === "agent"
    : first?.role === "agent" && first.content === input.comment;

  const openingRole: AnnotationMessageRole = authoredByAgent ? "agent" : "human";
  const opening = input.comment.trim()
    ? [{ role: openingRole, content: input.comment, ...(input.authoredByGuest ? { guest: true } : {}), ...(input.authorGuestRef ? { guestRef: input.authorGuestRef } : {}), ...(input.ownerEdited ? { ownerEdited: true } : {}) }]
    : [];
  return {
    authoredByAgent,
    messages: authoredByAgent
      ? input.thread.length > 0
        ? input.thread
        : opening
      : [...opening, ...input.thread],
  };
}

/**
 * A short guest tag for owner views, such as "Guest · 3fa9c1". Session Share
 * shows the same tag in its guest list. Guest ids look like `guest-<hex>`.
 */
export function guestLabel(ref: string | undefined): string {
  if (!ref) return "Guest";
  return `Guest · ${ref.replace(/^guest-/, "").slice(0, 6)}`;
}
