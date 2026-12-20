import type { Database as SqliteDatabase } from "better-sqlite3";
import {
  DEFAULT_PREFERENCES,
  preferencesSchema,
  type AndoApprovalItem,
  type AndoChannelRoute,
  type AndoDeliveryRow,
  type AndoIdentity,
  type AndoOutboxDraft,
  type AndoPreferences,
  type AndoPreferencesPatch,
  type AndoThreadLink,
  type AndoWorkroomLink,
  type SuggestedProjectCandidate,
  type WorkroomJoinMode,
  type WorkroomStatus,
  suggestedProjectCandidateSchema,
} from "../contract.js";

// Append-only migrations: never edit or reorder indices 0..6.
export const STORE_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ando_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ando_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    conversation_id TEXT,
    message_id TEXT,
    received_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ando_thread_links (
    scope_key TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    thread_root_message_id TEXT,
    conversation_name TEXT,
    bb_thread_id TEXT NOT NULL,
    last_ando_message_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ando_thread_links_bb_thread ON ando_thread_links (bb_thread_id)`,
  `CREATE TABLE IF NOT EXISTS ando_pending_replies (
    bb_thread_id TEXT PRIMARY KEY,
    ando_event_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    thread_root_message_id TEXT,
    reply_to_message_id TEXT,
    idempotency_key TEXT NOT NULL,
    agent_posted_directly INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ando_deliveries (
    id TEXT PRIMARY KEY,
    direction TEXT NOT NULL,
    event_type TEXT NOT NULL,
    conversation_id TEXT,
    message_id TEXT,
    bb_thread_id TEXT,
    status TEXT NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ando_deliveries_created_at ON ando_deliveries (created_at DESC)`,

  // v2 migrations (indices 7..13)
  `ALTER TABLE ando_thread_links ADD COLUMN link_mode TEXT NOT NULL DEFAULT 'managed'`,
  `ALTER TABLE ando_thread_links ADD COLUMN sync_mode TEXT NOT NULL DEFAULT 'auto-reply'`,
  `CREATE TABLE IF NOT EXISTS ando_approval_queue (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    event_type TEXT NOT NULL,
    wake_reason TEXT,
    conversation_id TEXT NOT NULL,
    conversation_name TEXT,
    message_id TEXT,
    thread_root_message_id TEXT,
    author_id TEXT,
    author_name TEXT,
    content TEXT NOT NULL,
    reason TEXT NOT NULL,
    suggested_project_id TEXT,
    suggested_project_name TEXT,
    suggested_reason TEXT,
    owner_addendum TEXT,
    resolved_bb_thread_id TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ando_queue_status_created ON ando_approval_queue (status, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS ando_outbox (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    bb_thread_id TEXT,
    ando_event_id TEXT,
    conversation_id TEXT NOT NULL,
    conversation_name TEXT,
    thread_root_message_id TEXT,
    reply_to_message_id TEXT,
    idempotency_key TEXT NOT NULL,
    draft_text TEXT NOT NULL,
    sent_message_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ando_outbox_status_updated ON ando_outbox (status, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS ando_channel_routes (
    conversation_id TEXT PRIMARY KEY,
    conversation_name TEXT,
    project_id TEXT,
    sandbox_provider_id TEXT,
    inbound_mode TEXT NOT NULL DEFAULT 'inherit',
    outbound_mode TEXT NOT NULL DEFAULT 'inherit',
    updated_at TEXT NOT NULL
  )`,
  `ALTER TABLE ando_pending_replies ADD COLUMN sync_mode TEXT NOT NULL DEFAULT 'auto-reply'`,
  `ALTER TABLE ando_channel_routes ADD COLUMN project_mode TEXT NOT NULL DEFAULT 'hint'`,
  `ALTER TABLE ando_approval_queue ADD COLUMN suggested_candidates_json TEXT`,
  `CREATE TABLE IF NOT EXISTS ando_workroom_links (
    workroom_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    parent_conversation_id TEXT,
    parent_conversation_name TEXT,
    bb_thread_id TEXT NOT NULL,
    join_mode TEXT NOT NULL DEFAULT 'sandbox',
    agent_label TEXT NOT NULL DEFAULT 'hemanth-bb',
    wake_on_events INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active',
    is_cross_org INTEGER NOT NULL DEFAULT 0,
    last_seq INTEGER NOT NULL DEFAULT 0,
    last_revision INTEGER NOT NULL DEFAULT 0,
    plan_pct INTEGER,
    open_claims_count INTEGER NOT NULL DEFAULT 0,
    open_asks_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ando_workroom_links_status ON ando_workroom_links (status, updated_at DESC)`,
];

export interface PendingReply {
  bbThreadId: string;
  andoEventId: string;
  conversationId: string;
  threadRootMessageId: string | null;
  replyToMessageId: string | null;
  idempotencyKey: string;
  agentPostedDirectly: boolean;
  syncMode: "auto-reply" | "outbox-draft" | "manual-pull";
  createdAt: string;
}

const MAX_DELIVERY_ROWS = 500;
const MAX_EVENT_ROWS = 5000;

export class AndoStore {
  constructor(private readonly db: SqliteDatabase) {}

  private getState(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM ando_state WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  private setState(key: string, value: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO ando_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, now);
  }

  private deleteState(key: string): void {
    this.db.prepare("DELETE FROM ando_state WHERE key = ?").run(key);
  }

  getIdentity(): AndoIdentity | null {
    const raw = this.getState("identity");
    if (!raw) return null;
    try {
      return JSON.parse(raw) as AndoIdentity;
    } catch {
      return null;
    }
  }

  saveIdentity(identity: AndoIdentity): void {
    this.setState("identity", JSON.stringify(identity));
  }

  clearIdentity(): void {
    this.deleteState("identity");
  }

  getPreferences(): AndoPreferences {
    const raw = this.getState("preferences");
    if (!raw) return DEFAULT_PREFERENCES;
    try {
      const parsed = preferencesSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : DEFAULT_PREFERENCES;
    } catch {
      return DEFAULT_PREFERENCES;
    }
  }

  savePreferences(patch: AndoPreferencesPatch): AndoPreferences {
    const current = this.getPreferences();
    const definedTop = Object.fromEntries(
      Object.entries(patch).filter(([key, value]) => key !== "integrations" && value !== undefined),
    );
    const definedIntegrations = patch.integrations
      ? Object.fromEntries(
          Object.entries(patch.integrations).filter(([, value]) => value !== undefined),
        )
      : {};
    const merged = preferencesSchema.parse({
      ...current,
      ...definedTop,
      integrations: {
        ...current.integrations,
        ...definedIntegrations,
      },
    });
    this.setState("preferences", JSON.stringify(merged));
    return merged;
  }

  getRealtimeCursor(): string | null {
    return this.getState("realtime_cursor");
  }

  saveRealtimeCursor(cursor: string): void {
    this.setState("realtime_cursor", cursor);
  }

  clearRealtimeCursor(): void {
    this.deleteState("realtime_cursor");
  }

  recordEventIfNew(input: {
    eventId: string;
    eventType: string;
    conversationId: string | null;
    messageId: string | null;
  }): boolean {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO ando_events (event_id, event_type, conversation_id, message_id, received_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.eventId, input.eventType, input.conversationId, input.messageId, now);
    if (result.changes > 0) {
      this.db
        .prepare(
          `DELETE FROM ando_events WHERE event_id IN (
            SELECT event_id FROM ando_events ORDER BY received_at DESC LIMIT -1 OFFSET ?
          )`,
        )
        .run(MAX_EVENT_ROWS);
      return true;
    }
    return false;
  }

  // --- Thread Links ---

  getLinkByScope(scopeKey: string): AndoThreadLink | null {
    const row = this.db
      .prepare(
        `SELECT scope_key, conversation_id, thread_root_message_id, conversation_name,
                bb_thread_id, last_ando_message_id, link_mode, sync_mode, created_at, updated_at
         FROM ando_thread_links WHERE scope_key = ?`,
      )
      .get(scopeKey) as Record<string, string | null> | undefined;
    return row ? mapLinkRow(row) : null;
  }

  getLinkByBbThreadId(bbThreadId: string): AndoThreadLink | null {
    const row = this.db
      .prepare(
        `SELECT scope_key, conversation_id, thread_root_message_id, conversation_name,
                bb_thread_id, last_ando_message_id, link_mode, sync_mode, created_at, updated_at
         FROM ando_thread_links WHERE bb_thread_id = ? LIMIT 1`,
      )
      .get(bbThreadId) as Record<string, string | null> | undefined;
    return row ? mapLinkRow(row) : null;
  }

  findLinksByConversation(conversationId: string): AndoThreadLink[] {
    const rows = this.db
      .prepare(
        `SELECT scope_key, conversation_id, thread_root_message_id, conversation_name,
                bb_thread_id, last_ando_message_id, link_mode, sync_mode, created_at, updated_at
         FROM ando_thread_links WHERE conversation_id = ? ORDER BY updated_at DESC`,
      )
      .all(conversationId) as Record<string, string | null>[];
    return rows.map(mapLinkRow);
  }

  upsertLink(link: {
    scopeKey: string;
    conversationId: string;
    threadRootMessageId: string | null;
    conversationName: string | null;
    bbThreadId: string;
    lastAndoMessageId: string | null;
    linkMode?: "managed" | "attached";
    syncMode?: "auto-reply" | "outbox-draft" | "manual-pull";
  }): AndoThreadLink {
    const now = new Date().toISOString();
    const linkMode = link.linkMode ?? "managed";
    const syncMode = link.syncMode ?? (linkMode === "attached" ? "manual-pull" : "auto-reply");
    this.db
      .prepare(
        `INSERT INTO ando_thread_links (
           scope_key, conversation_id, thread_root_message_id, conversation_name,
           bb_thread_id, last_ando_message_id, link_mode, sync_mode, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           conversation_name = COALESCE(excluded.conversation_name, ando_thread_links.conversation_name),
           bb_thread_id = excluded.bb_thread_id,
           last_ando_message_id = COALESCE(excluded.last_ando_message_id, ando_thread_links.last_ando_message_id),
           link_mode = excluded.link_mode,
           sync_mode = excluded.sync_mode,
           updated_at = excluded.updated_at`,
      )
      .run(
        link.scopeKey,
        link.conversationId,
        link.threadRootMessageId,
        link.conversationName,
        link.bbThreadId,
        link.lastAndoMessageId,
        linkMode,
        syncMode,
        now,
        now,
      );
    return this.getLinkByScope(link.scopeKey)!;
  }

  deleteLink(scopeKey: string): boolean {
    const result = this.db
      .prepare("DELETE FROM ando_thread_links WHERE scope_key = ?")
      .run(scopeKey);
    return result.changes > 0;
  }

  deleteLinksForBbThread(bbThreadId: string): void {
    this.db.prepare("DELETE FROM ando_thread_links WHERE bb_thread_id = ?").run(bbThreadId);
    this.db.prepare("DELETE FROM ando_pending_replies WHERE bb_thread_id = ?").run(bbThreadId);
  }

  listLinks(options?: { linkMode?: "managed" | "attached" | "all"; limit?: number }): AndoThreadLink[] {
    const limit = options?.limit ?? 50;
    const mode = options?.linkMode ?? "all";
    const rows =
      mode === "all"
        ? (this.db
            .prepare(
              `SELECT scope_key, conversation_id, thread_root_message_id, conversation_name,
                      bb_thread_id, last_ando_message_id, link_mode, sync_mode, created_at, updated_at
               FROM ando_thread_links ORDER BY updated_at DESC LIMIT ?`,
            )
            .all(limit) as Record<string, string | null>[])
        : (this.db
            .prepare(
              `SELECT scope_key, conversation_id, thread_root_message_id, conversation_name,
                      bb_thread_id, last_ando_message_id, link_mode, sync_mode, created_at, updated_at
               FROM ando_thread_links WHERE link_mode = ? ORDER BY updated_at DESC LIMIT ?`,
            )
            .all(mode, limit) as Record<string, string | null>[]);
    return rows.map(mapLinkRow);
  }

  countLinks(linkMode?: "managed" | "attached"): number {
    const row = linkMode
      ? (this.db
          .prepare("SELECT COUNT(*) AS count FROM ando_thread_links WHERE link_mode = ?")
          .get(linkMode) as { count: number })
      : (this.db
          .prepare("SELECT COUNT(*) AS count FROM ando_thread_links")
          .get() as { count: number });
    return row.count;
  }

  // --- Approval Queue ---

  enqueueApproval(
    item: Omit<
      AndoApprovalItem,
      "status" | "ownerAddendum" | "resolvedBbThreadId" | "createdAt" | "resolvedAt" | "suggestedCandidates"
    > & { suggestedCandidates?: SuggestedProjectCandidate[] },
  ): AndoApprovalItem {
    const now = new Date().toISOString();
    const candidatesJson =
      item.suggestedCandidates && item.suggestedCandidates.length > 0
        ? JSON.stringify(item.suggestedCandidates.slice(0, 3))
        : null;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO ando_approval_queue (
           id, status, event_type, wake_reason, conversation_id, conversation_name,
           message_id, thread_root_message_id, author_id, author_name, content, reason,
           suggested_project_id, suggested_project_name, suggested_reason, suggested_candidates_json,
           owner_addendum, resolved_bb_thread_id, created_at, resolved_at
         ) VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL)`,
      )
      .run(
        item.id,
        item.eventType,
        item.wakeReason,
        item.conversationId,
        item.conversationName,
        item.messageId,
        item.threadRootMessageId,
        item.authorId,
        item.authorName,
        item.content,
        item.reason,
        item.suggestedProjectId,
        item.suggestedProjectName,
        item.suggestedReason,
        candidatesJson,
        now,
      );
    return this.getApprovalItem(item.id)!;
  }

  getApprovalItem(id: string): AndoApprovalItem | null {
    const row = this.db
      .prepare("SELECT * FROM ando_approval_queue WHERE id = ?")
      .get(id) as Record<string, string | null> | undefined;
    return row ? mapApprovalRow(row) : null;
  }

  listApprovalQueue(options?: { status?: "pending" | "all"; limit?: number }): AndoApprovalItem[] {
    const limit = options?.limit ?? 50;
    const status = options?.status ?? "pending";
    const rows =
      status === "all"
        ? (this.db
            .prepare("SELECT * FROM ando_approval_queue ORDER BY created_at DESC LIMIT ?")
            .all(limit) as Record<string, string | null>[])
        : (this.db
            .prepare("SELECT * FROM ando_approval_queue WHERE status = 'pending' ORDER BY created_at DESC LIMIT ?")
            .all(limit) as Record<string, string | null>[]);
    return rows.map(mapApprovalRow);
  }

  listPendingQueueForConversation(conversationId: string): AndoApprovalItem[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM ando_approval_queue WHERE status = 'pending' AND conversation_id = ? ORDER BY created_at DESC LIMIT 20",
      )
      .all(conversationId) as Record<string, string | null>[];
    return rows.map(mapApprovalRow);
  }

  resolveApprovalItem(args: {
    id: string;
    status: "approved" | "attached" | "replied" | "dismissed";
    ownerAddendum?: string | null;
    resolvedBbThreadId?: string | null;
  }): AndoApprovalItem | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE ando_approval_queue
         SET status = ?, owner_addendum = ?, resolved_bb_thread_id = ?, resolved_at = ?
         WHERE id = ?`,
      )
      .run(
        args.status,
        args.ownerAddendum ?? null,
        args.resolvedBbThreadId ?? null,
        now,
        args.id,
      );
    return this.getApprovalItem(args.id);
  }

  countPendingQueue(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM ando_approval_queue WHERE status = 'pending'")
      .get() as { count: number };
    return row.count;
  }

  // --- Outbox Drafts ---

  createOutboxDraft(draft: {
    id: string;
    bbThreadId: string | null;
    andoEventId: string | null;
    conversationId: string;
    conversationName: string | null;
    threadRootMessageId: string | null;
    replyToMessageId: string | null;
    idempotencyKey: string;
    draftText: string;
  }): AndoOutboxDraft {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO ando_outbox (
           id, status, bb_thread_id, ando_event_id, conversation_id, conversation_name,
           thread_root_message_id, reply_to_message_id, idempotency_key, draft_text,
           sent_message_id, error, created_at, updated_at
         ) VALUES (?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        draft.id,
        draft.bbThreadId,
        draft.andoEventId,
        draft.conversationId,
        draft.conversationName,
        draft.threadRootMessageId,
        draft.replyToMessageId,
        draft.idempotencyKey,
        draft.draftText,
        now,
        now,
      );
    return this.getOutboxDraft(draft.id)!;
  }

  getOutboxDraft(id: string): AndoOutboxDraft | null {
    const row = this.db
      .prepare("SELECT * FROM ando_outbox WHERE id = ?")
      .get(id) as Record<string, string | null> | undefined;
    return row ? mapOutboxRow(row) : null;
  }

  listOutbox(options?: { status?: "draft" | "all"; limit?: number; bbThreadId?: string }): AndoOutboxDraft[] {
    const limit = options?.limit ?? 50;
    const status = options?.status ?? "draft";
    if (options?.bbThreadId) {
      const rows = this.db
        .prepare("SELECT * FROM ando_outbox WHERE bb_thread_id = ? AND status = 'draft' ORDER BY updated_at DESC LIMIT ?")
        .all(options.bbThreadId, limit) as Record<string, string | null>[];
      return rows.map(mapOutboxRow);
    }
    const rows =
      status === "all"
        ? (this.db
            .prepare("SELECT * FROM ando_outbox ORDER BY updated_at DESC LIMIT ?")
            .all(limit) as Record<string, string | null>[])
        : (this.db
            .prepare("SELECT * FROM ando_outbox WHERE status = 'draft' ORDER BY updated_at DESC LIMIT ?")
            .all(limit) as Record<string, string | null>[]);
    return rows.map(mapOutboxRow);
  }

  updateOutboxDraft(id: string, draftText: string): AndoOutboxDraft | null {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE ando_outbox SET draft_text = ?, updated_at = ? WHERE id = ?")
      .run(draftText, now, id);
    return this.getOutboxDraft(id);
  }

  markOutboxStatus(args: {
    id: string;
    status: "draft" | "sent" | "discarded";
    sentMessageId?: string | null;
    error?: string | null;
  }): AndoOutboxDraft | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE ando_outbox
         SET status = ?, sent_message_id = COALESCE(?, sent_message_id), error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(args.status, args.sentMessageId ?? null, args.error ?? null, now, args.id);
    return this.getOutboxDraft(args.id);
  }

  countPendingOutbox(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM ando_outbox WHERE status = 'draft'")
      .get() as { count: number };
    return row.count;
  }

  // --- Channel Routes ---

  getChannelRoute(conversationId: string): AndoChannelRoute | null {
    const row = this.db
      .prepare("SELECT * FROM ando_channel_routes WHERE conversation_id = ?")
      .get(conversationId) as Record<string, string | null> | undefined;
    return row ? mapChannelRouteRow(row) : null;
  }

  listChannelRoutes(): AndoChannelRoute[] {
    const rows = this.db
      .prepare("SELECT * FROM ando_channel_routes ORDER BY updated_at DESC")
      .all() as Record<string, string | null>[];
    return rows.map(mapChannelRouteRow);
  }

  upsertChannelRoute(
    route: Omit<AndoChannelRoute, "updatedAt" | "projectMode"> & {
      projectMode?: "hint" | "fixed";
    },
  ): AndoChannelRoute {
    const now = new Date().toISOString();
    const projectMode = route.projectMode === "fixed" ? "fixed" : "hint";
    this.db
      .prepare(
        `INSERT INTO ando_channel_routes (
           conversation_id, conversation_name, project_id, project_mode, sandbox_provider_id,
           inbound_mode, outbound_mode, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           conversation_name = COALESCE(excluded.conversation_name, ando_channel_routes.conversation_name),
           project_id = excluded.project_id,
           project_mode = excluded.project_mode,
           sandbox_provider_id = excluded.sandbox_provider_id,
           inbound_mode = excluded.inbound_mode,
           outbound_mode = excluded.outbound_mode,
           updated_at = excluded.updated_at`,
      )
      .run(
        route.conversationId,
        route.conversationName,
        route.projectId,
        projectMode,
        route.sandboxProviderId,
        route.inboundMode,
        route.outboundMode,
        now,
      );
    return this.getChannelRoute(route.conversationId)!;
  }

  deleteChannelRoute(conversationId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM ando_channel_routes WHERE conversation_id = ?")
      .run(conversationId);
    return res.changes > 0;
  }

  // --- Pending Replies ---

  setPendingReply(
    pending: Omit<PendingReply, "agentPostedDirectly" | "createdAt" | "syncMode"> & {
      syncMode?: "auto-reply" | "outbox-draft" | "manual-pull";
    },
  ): void {
    const now = new Date().toISOString();
    const syncMode = pending.syncMode ?? "auto-reply";
    this.db
      .prepare(
        `INSERT INTO ando_pending_replies (
           bb_thread_id, ando_event_id, conversation_id, thread_root_message_id,
           reply_to_message_id, idempotency_key, agent_posted_directly, sync_mode, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(bb_thread_id) DO UPDATE SET
           ando_event_id = excluded.ando_event_id,
           conversation_id = excluded.conversation_id,
           thread_root_message_id = excluded.thread_root_message_id,
           reply_to_message_id = excluded.reply_to_message_id,
           idempotency_key = excluded.idempotency_key,
           agent_posted_directly = 0,
           sync_mode = excluded.sync_mode,
           created_at = excluded.created_at`,
      )
      .run(
        pending.bbThreadId,
        pending.andoEventId,
        pending.conversationId,
        pending.threadRootMessageId,
        pending.replyToMessageId,
        pending.idempotencyKey,
        syncMode,
        now,
      );
  }

  getPendingReply(bbThreadId: string): PendingReply | null {
    const row = this.db
      .prepare(
        `SELECT bb_thread_id, ando_event_id, conversation_id, thread_root_message_id,
                reply_to_message_id, idempotency_key, agent_posted_directly, sync_mode, created_at
         FROM ando_pending_replies WHERE bb_thread_id = ?`,
      )
      .get(bbThreadId) as Record<string, string | number | null> | undefined;
    if (!row) return null;
    const rawSync = String(row.sync_mode ?? "auto-reply");
    const syncMode =
      rawSync === "outbox-draft" || rawSync === "manual-pull" ? rawSync : "auto-reply";
    return {
      bbThreadId: String(row.bb_thread_id),
      andoEventId: String(row.ando_event_id),
      conversationId: String(row.conversation_id),
      threadRootMessageId: row.thread_root_message_id ? String(row.thread_root_message_id) : null,
      replyToMessageId: row.reply_to_message_id ? String(row.reply_to_message_id) : null,
      idempotencyKey: String(row.idempotency_key),
      agentPostedDirectly: Number(row.agent_posted_directly) === 1,
      syncMode,
      createdAt: String(row.created_at),
    };
  }

  markAgentPostedDirectly(bbThreadId: string): void {
    this.db
      .prepare("UPDATE ando_pending_replies SET agent_posted_directly = 1 WHERE bb_thread_id = ?")
      .run(bbThreadId);
  }

  clearPendingReply(bbThreadId: string): void {
    this.db.prepare("DELETE FROM ando_pending_replies WHERE bb_thread_id = ?").run(bbThreadId);
  }

  // --- Deliveries ---

  recordDelivery(entry: {
    id: string;
    direction: "inbound" | "outbound";
    eventType: string;
    conversationId?: string | null;
    messageId?: string | null;
    bbThreadId?: string | null;
    status: string;
    detail?: string | null;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO ando_deliveries (
           id, direction, event_type, conversation_id, message_id, bb_thread_id, status, detail, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.direction,
        entry.eventType,
        entry.conversationId ?? null,
        entry.messageId ?? null,
        entry.bbThreadId ?? null,
        entry.status,
        entry.detail ? entry.detail.slice(0, 1000) : null,
        now,
      );
    this.db
      .prepare(
        `DELETE FROM ando_deliveries WHERE id IN (
          SELECT id FROM ando_deliveries ORDER BY created_at DESC LIMIT -1 OFFSET ?
        )`,
      )
      .run(MAX_DELIVERY_ROWS);
  }

  listDeliveries(limit = 50): AndoDeliveryRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, direction, event_type, conversation_id, message_id, bb_thread_id, status, detail, created_at
         FROM ando_deliveries ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit) as Record<string, string | null>[];
    return rows.map((row) => ({
      id: String(row.id),
      direction: row.direction === "outbound" ? "outbound" : "inbound",
      eventType: String(row.event_type),
      conversationId: row.conversation_id ?? null,
      messageId: row.message_id ?? null,
      bbThreadId: row.bb_thread_id ?? null,
      status: String(row.status),
      detail: row.detail ?? null,
      createdAt: String(row.created_at),
    }));
  }

  // --- Workroom Links ---

  getWorkroomLink(workroomId: string): AndoWorkroomLink | null {
    const row = this.db
      .prepare("SELECT * FROM ando_workroom_links WHERE workroom_id = ?")
      .get(workroomId) as Record<string, string | number | null> | undefined;
    return row ? mapWorkroomLinkRow(row) : null;
  }

  listWorkroomLinks(): AndoWorkroomLink[] {
    const rows = this.db
      .prepare("SELECT * FROM ando_workroom_links ORDER BY updated_at DESC LIMIT 100")
      .all() as Record<string, string | number | null>[];
    return rows.map(mapWorkroomLinkRow);
  }

  listActiveWorkroomLinks(): AndoWorkroomLink[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM ando_workroom_links WHERE status NOT IN ('settled', 'left') ORDER BY updated_at DESC LIMIT 50",
      )
      .all() as Record<string, string | number | null>[];
    return rows.map(mapWorkroomLinkRow);
  }

  upsertWorkroomLink(
    link: Omit<AndoWorkroomLink, "createdAt" | "updatedAt">,
  ): AndoWorkroomLink {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO ando_workroom_links (
           workroom_id, title, parent_conversation_id, parent_conversation_name,
           bb_thread_id, join_mode, agent_label, wake_on_events, status, is_cross_org,
           last_seq, last_revision, plan_pct, open_claims_count, open_asks_count,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workroom_id) DO UPDATE SET
           title = excluded.title,
           parent_conversation_id = COALESCE(excluded.parent_conversation_id, ando_workroom_links.parent_conversation_id),
           parent_conversation_name = COALESCE(excluded.parent_conversation_name, ando_workroom_links.parent_conversation_name),
           bb_thread_id = excluded.bb_thread_id,
           join_mode = excluded.join_mode,
           agent_label = excluded.agent_label,
           wake_on_events = excluded.wake_on_events,
           status = excluded.status,
           is_cross_org = excluded.is_cross_org,
           last_seq = excluded.last_seq,
           last_revision = excluded.last_revision,
           plan_pct = excluded.plan_pct,
           open_claims_count = excluded.open_claims_count,
           open_asks_count = excluded.open_asks_count,
           updated_at = excluded.updated_at`,
      )
      .run(
        link.workroomId,
        link.title,
        link.parentConversationId,
        link.parentConversationName,
        link.bbThreadId,
        link.joinMode,
        link.agentLabel,
        link.wakeOnEvents ? 1 : 0,
        link.status,
        link.isCrossOrg ? 1 : 0,
        link.lastSeq,
        link.lastRevision,
        link.planPct,
        link.openClaimsCount,
        link.openAsksCount,
        now,
        now,
      );
    return this.getWorkroomLink(link.workroomId)!;
  }

  updateWorkroomProgress(args: {
    workroomId: string;
    title?: string;
    status?: WorkroomStatus;
    isCrossOrg?: boolean;
    lastSeq?: number;
    lastRevision?: number;
    planPct?: number | null;
    openClaimsCount?: number;
    openAsksCount?: number;
  }): AndoWorkroomLink | null {
    const existing = this.getWorkroomLink(args.workroomId);
    if (!existing) return null;
    return this.upsertWorkroomLink({
      ...existing,
      title: args.title ?? existing.title,
      status: args.status ?? existing.status,
      isCrossOrg: args.isCrossOrg ?? existing.isCrossOrg,
      lastSeq: args.lastSeq ?? existing.lastSeq,
      lastRevision: args.lastRevision ?? existing.lastRevision,
      planPct: args.planPct !== undefined ? args.planPct : existing.planPct,
      openClaimsCount: args.openClaimsCount ?? existing.openClaimsCount,
      openAsksCount: args.openAsksCount ?? existing.openAsksCount,
    });
  }

  markWorkroomLeft(workroomId: string): AndoWorkroomLink | null {
    return this.updateWorkroomProgress({ workroomId, status: "left" });
  }

  countActiveWorkrooms(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM ando_workroom_links WHERE status NOT IN ('settled', 'left')")
      .get() as { count: number };
    return row.count;
  }

  countNeedsHumanWorkrooms(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM ando_workroom_links WHERE status IN ('needs_human', 'hop_limit_exceeded', 'budget_exceeded')",
      )
      .get() as { count: number };
    return row.count;
  }
}

function mapLinkRow(row: Record<string, string | null>): AndoThreadLink {
  const linkMode = row.link_mode === "attached" ? "attached" : "managed";
  const rawSync = row.sync_mode ?? "auto-reply";
  const syncMode =
    rawSync === "outbox-draft" || rawSync === "manual-pull" ? rawSync : "auto-reply";
  return {
    scopeKey: String(row.scope_key),
    conversationId: String(row.conversation_id),
    threadRootMessageId: row.thread_root_message_id ?? null,
    conversationName: row.conversation_name ?? null,
    bbThreadId: String(row.bb_thread_id),
    linkMode,
    syncMode,
    lastAndoMessageId: row.last_ando_message_id ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function parseSuggestedCandidates(raw: string | null | undefined): SuggestedProjectCandidate[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: SuggestedProjectCandidate[] = [];
    for (const entry of parsed) {
      const check = suggestedProjectCandidateSchema.safeParse(entry);
      if (check.success) out.push(check.data);
    }
    return out.slice(0, 3);
  } catch {
    return [];
  }
}

function mapApprovalRow(row: Record<string, string | null>): AndoApprovalItem {
  const s = row.status ?? "pending";
  const status =
    s === "approved" || s === "attached" || s === "replied" || s === "dismissed" ? s : "pending";
  return {
    id: String(row.id),
    status,
    eventType: String(row.event_type),
    wakeReason: row.wake_reason ?? null,
    conversationId: String(row.conversation_id),
    conversationName: row.conversation_name ?? null,
    messageId: row.message_id ?? null,
    threadRootMessageId: row.thread_root_message_id ?? null,
    authorId: row.author_id ?? null,
    authorName: row.author_name ?? null,
    content: String(row.content ?? ""),
    reason: String(row.reason ?? ""),
    suggestedProjectId: row.suggested_project_id ?? null,
    suggestedProjectName: row.suggested_project_name ?? null,
    suggestedReason: row.suggested_reason ?? null,
    suggestedCandidates: parseSuggestedCandidates(row.suggested_candidates_json),
    ownerAddendum: row.owner_addendum ?? null,
    resolvedBbThreadId: row.resolved_bb_thread_id ?? null,
    createdAt: String(row.created_at),
    resolvedAt: row.resolved_at ?? null,
  };
}

function mapOutboxRow(row: Record<string, string | null>): AndoOutboxDraft {
  const s = row.status ?? "draft";
  const status = s === "sent" || s === "discarded" ? s : "draft";
  return {
    id: String(row.id),
    status,
    bbThreadId: row.bb_thread_id ?? null,
    andoEventId: row.ando_event_id ?? null,
    conversationId: String(row.conversation_id),
    conversationName: row.conversation_name ?? null,
    threadRootMessageId: row.thread_root_message_id ?? null,
    replyToMessageId: row.reply_to_message_id ?? null,
    idempotencyKey: String(row.idempotency_key),
    draftText: String(row.draft_text ?? ""),
    sentMessageId: row.sent_message_id ?? null,
    error: row.error ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapChannelRouteRow(row: Record<string, string | null>): AndoChannelRoute {
  const inRaw = row.inbound_mode ?? "inherit";
  const outRaw = row.outbound_mode ?? "inherit";
  const projModeRaw = row.project_mode ?? "hint";
  return {
    conversationId: String(row.conversation_id),
    conversationName: row.conversation_name ?? null,
    projectId: row.project_id ?? null,
    projectMode: projModeRaw === "fixed" ? "fixed" : "hint",
    sandboxProviderId: row.sandbox_provider_id ?? null,
    inboundMode:
      inRaw === "queue" || inRaw === "auto" || inRaw === "ignore" ? inRaw : "inherit",
    outboundMode: outRaw === "draft" || outRaw === "auto" ? outRaw : "inherit",
    updatedAt: String(row.updated_at),
  };
}

function normalizeWorkroomJoinMode(raw: unknown): WorkroomJoinMode {
  if (raw === "factory" || raw === "attached") return raw;
  return "sandbox";
}

function normalizeWorkroomStatus(raw: unknown): WorkroomStatus {
  switch (raw) {
    case "settled":
    case "needs_human":
    case "interrupted":
    case "hop_limit_exceeded":
    case "budget_exceeded":
    case "left":
      return raw;
    default:
      return "active";
  }
}

function mapWorkroomLinkRow(row: Record<string, string | number | null>): AndoWorkroomLink {
  return {
    workroomId: String(row.workroom_id),
    title: String(row.title ?? row.workroom_id),
    parentConversationId: row.parent_conversation_id ? String(row.parent_conversation_id) : null,
    parentConversationName: row.parent_conversation_name
      ? String(row.parent_conversation_name)
      : null,
    bbThreadId: String(row.bb_thread_id),
    joinMode: normalizeWorkroomJoinMode(row.join_mode),
    agentLabel: String(row.agent_label ?? "hemanth-bb"),
    wakeOnEvents: Number(row.wake_on_events ?? 1) === 1,
    status: normalizeWorkroomStatus(row.status),
    isCrossOrg: Number(row.is_cross_org ?? 0) === 1,
    lastSeq: Math.max(0, Number(row.last_seq ?? 0)),
    lastRevision: Math.max(0, Number(row.last_revision ?? 0)),
    planPct:
      row.plan_pct === null || row.plan_pct === undefined ? null : Number(row.plan_pct),
    openClaimsCount: Math.max(0, Number(row.open_claims_count ?? 0)),
    openAsksCount: Math.max(0, Number(row.open_asks_count ?? 0)),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
