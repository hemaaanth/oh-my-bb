import { describe, expect, it } from "vitest";
import { GUEST_ACTIONS, guestCan, pinpointPermissions, type GuestAction, type GuestRole } from "./guest-role.js";

// Every role, share kind and action. A new action must be added here.
const TABLE: Record<GuestRole, Record<"view" | "review", Record<GuestAction, boolean>>> = {
  viewer: {
    view: { view: true, preview: false, navigate: false, screenshot: false, capture: false, reply: false, delete: false, message: false },
    review: { view: true, preview: true, navigate: true, screenshot: true, capture: false, reply: false, delete: false, message: false },
  },
  reviewer: {
    view: { view: true, preview: false, navigate: false, screenshot: false, capture: false, reply: false, delete: false, message: false },
    review: { view: true, preview: true, navigate: true, screenshot: true, capture: true, reply: true, delete: true, message: true },
  },
};

describe("guestCan", () => {
  for (const role of Object.keys(TABLE) as GuestRole[]) {
    for (const kind of ["view", "review"] as const) {
      it(`decides every action for a ${role} on a ${kind} share`, () => {
        for (const action of GUEST_ACTIONS) {
          expect([action, guestCan(role, action, kind === "review")]).toEqual([action, TABLE[role][kind][action]]);
        }
      });
    }
  }

  it("gives Pinpoint the same switches", () => {
    expect(pinpointPermissions("viewer", true)).toEqual({ capture: false, reply: false, delete: false });
    expect(pinpointPermissions("reviewer", true)).toEqual({ capture: true, reply: true, delete: true });
    expect(pinpointPermissions("reviewer", false)).toEqual({ capture: false, reply: false, delete: false });
  });
});
