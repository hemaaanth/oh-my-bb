import type { PinpointAnnotation } from "../server";
import { annotationConversation } from "./annotation-conversation";
import { intentOf, severityOf, type AnnotationIntent, type AnnotationSeverity } from "./afs-vocabulary";
import { samePage } from "./browser-url";

export interface ToolbarPickPayload {
  url: string;
  pathname?: string;
  title?: string;
  selector?: string;
  elementPath?: string;
  tag?: string;
  cssClasses?: string[];
  componentName?: string | null;
  nearbyText?: string;
  selectedText?: string;
  rect?: { x: number; y: number; w: number; h: number } | null;
  x?: number;
  y?: number;
  anchorOffsetX?: number;
  anchorOffsetY?: number;
  screenshotExpected?: boolean;
  comment?: string;
  clientId?: string | null;
  computedStyles?: string | null;
  accessibility?: string | null;
  nearbyElements?: string | null;
  intent?: AnnotationIntent | null;
  severity?: AnnotationSeverity | null;
  kind?: PinpointAnnotation["annotation"]["kind"] | null;
  textOld?: string | null;
  textNew?: string | null;
}

export function buildCaptureInput(threadId: string, pick: ToolbarPickPayload) {
  return {
    threadId,
    comment: pick.comment ?? "",
    url: pick.url,
    pathname: pick.pathname ?? null,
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
  };
}

export function toMarkerItems(rows: readonly PinpointAnnotation[], pageUrl: string) {
  return rows
    .filter(
      (row) =>
        samePage(row.annotation.url ?? "", pageUrl) &&
        row.workflowState !== "approved" &&
        row.workflowState !== "dismissed",
    )
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((row, index) => {
      const a = row.annotation;
      const context = a.pinpoint;
      const authoredByGuest = context.guestReview !== undefined;
      const conversation = annotationConversation({
        comment: a.comment,
        authorRole: context.authorRole,
        authoredByGuest,
        ownerEdited: context.guestOriginal !== undefined,
        thread: a.thread.map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.guest ? { guest: true } : {}),
          id: m.id,
          ownerEdited: m.guestOriginalContent !== undefined,
        })),
      });
      return {
        id: a.id,
        index: index + 1,
        status: row.workflowState,
        comment: a.comment,
        summary: row.summary,
        selectedText: a.selectedText ?? null,
        selector: context.selector,
        x: a.x,
        y: a.y,
        anchorOffsetX: context.anchorOffset?.x ?? null,
        anchorOffsetY: context.anchorOffset?.y ?? null,
        thread: conversation.messages,
        authoredByAgent: conversation.authoredByAgent,
        authoredByGuest,
        guestCanDelete: false,
        guestPending: row.guestPending === true,
      };
    });
}

export function isPickPayloadCandidate(value: unknown): value is ToolbarPickPayload {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "url" in value &&
    typeof (value as { url?: unknown }).url === "string"
  );
}

export function normalizePickIntentAndSeverity(pick: ToolbarPickPayload): {
  intent: ReturnType<typeof intentOf>;
  severity: ReturnType<typeof severityOf>;
} {
  return {
    intent: intentOf({ intent: pick.intent ?? undefined }),
    severity: severityOf({ severity: pick.severity ?? undefined }),
  };
}
