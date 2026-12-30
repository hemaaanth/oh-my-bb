/** A named guest's role. */
export const GUEST_ROLES = ["viewer", "reviewer"] as const;
export type GuestRole = (typeof GUEST_ROLES)[number];

/** Every action a guest can ask the guest server for. */
export const GUEST_ACTIONS = [
  /** Read the shared thread or review state. */
  "view",
  /** Load the live preview through the proxy. */
  "preview",
  /** Move this guest's own preview position. */
  "navigate",
  /** Load the screenshot of an annotation the guest can see. */
  "screenshot",
  /** Add a new Pinpoint annotation, with its screenshot upload. */
  "capture",
  /** Reply to an annotation. */
  "reply",
  /** Delete the guest's own pending annotation. */
  "delete",
  /** Send a chat message to the shared thread. */
  "message",
] as const;
export type GuestAction = (typeof GUEST_ACTIONS)[number];

const VIEWER_REVIEW_ACTIONS: ReadonlySet<GuestAction> = new Set(["view", "preview", "navigate", "screenshot"]);

/**
 * The one rule for guest actions. A view share allows only `view`.
 * A review share allows a viewer to look and move, and a reviewer to do all.
 */
export function guestCan(role: GuestRole, action: GuestAction, reviewEnabled: boolean): boolean {
  if (!reviewEnabled) return action === "view";
  if (role === "reviewer") return true;
  return VIEWER_REVIEW_ACTIONS.has(action);
}

/** The Pinpoint controller's switches for this guest. */
export function pinpointPermissions(role: GuestRole, reviewEnabled: boolean) {
  return {
    capture: guestCan(role, "capture", reviewEnabled),
    reply: guestCan(role, "reply", reviewEnabled),
    delete: guestCan(role, "delete", reviewEnabled),
  };
}
