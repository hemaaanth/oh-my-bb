import type { AuditRowStatus } from "./contract.js";

/** Owner-facing names of audit events. Shared by the app and the CLI. */
export const AUDIT_EVENT_LABELS: Record<AuditRowStatus["event"], string> = {
  share_started: "Share started",
  share_stopped: "Share stopped",
  share_expired: "Share expired",
  code_rotated: "Code rotated",
  invite_created: "Invite created",
  joined: "Guest joined",
  redeem_refused: "Invite refused",
  guest_removed: "Guest removed",
  refused: "Action refused",
  stop_failed: "Stop failed",
  start_failed: "Start failed",
};
