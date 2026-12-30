import type Database from "better-sqlite3";
import type { ShareMode, TunnelMode } from "./contract.js";
import type { GuestStore, StoredGuestSession } from "./guest-server.js";
import type { GuestRole } from "./guest-role.js";

export const SHARE_MIGRATIONS = [
  `CREATE TABLE persistent_shares (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('view', 'review')),
    tunnel_mode TEXT NOT NULL CHECK (tunnel_mode IN ('quick', 'custom')),
    public_url TEXT NOT NULL,
    access_code TEXT NOT NULL,
    access_code_salt BLOB NOT NULL,
    access_code_hash BLOB NOT NULL,
    preview_url TEXT,
    started_at INTEGER NOT NULL,
    expires_at INTEGER
  )`,
  `CREATE INDEX persistent_shares_started_at
    ON persistent_shares (started_at DESC)`,
  `ALTER TABLE persistent_shares ADD COLUMN review_ref TEXT NOT NULL DEFAULT ''`,
  `UPDATE persistent_shares SET review_ref = 'review_' || lower(hex(randomblob(32))) WHERE mode = 'review'`,
  // The access code is stored only as a salted hash. Older versions also kept
  // the plaintext code; this removes it from existing rows. The column stays
  // because SQLite cannot drop a NOT NULL column without a table rebuild.
  `UPDATE persistent_shares SET access_code = ''`,
  // Clearing a column leaves the old bytes in free pages and the WAL file.
  // This marker asked an old cleanup to rewrite the file once. 0.11.0 drops it.
  `CREATE TABLE session_share_scrub (pending INTEGER NOT NULL);
   INSERT INTO session_share_scrub (pending) VALUES (1)`,
  // Named guests. The invite secret is stored only as its SHA-256 hash.
  `CREATE TABLE share_guests (
    id TEXT PRIMARY KEY,
    share_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('viewer', 'reviewer')),
    invite_hash BLOB NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    redeemed_at INTEGER
  );
  CREATE INDEX share_guests_share ON share_guests (share_id, created_at)`,
  // Signed-in guests. Tokens are stored only as SHA-256 hashes. A null
  // guest_id was a password guest of an old share; 0.11.0 deletes those.
  `CREATE TABLE guest_sessions (
    token_hash BLOB PRIMARY KEY,
    proxy_hash BLOB NOT NULL UNIQUE,
    share_id TEXT NOT NULL,
    guest_id TEXT,
    participant_ref TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX guest_sessions_share ON guest_sessions (share_id, created_at)`,
  // Redeem counters. client is a hash of the address. Before 0.11.0, '*' and
  // locked_until held the share-wide lock of old password shares.
  `CREATE TABLE guest_attempts (
    share_id TEXT NOT NULL,
    client TEXT NOT NULL,
    count INTEGER NOT NULL,
    resets_at INTEGER NOT NULL,
    locked_until INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (share_id, client)
  )`,
  // Append-only audit rows. No secrets, cookies, invite codes or addresses.
  `CREATE TABLE share_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    share_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    guest_id TEXT,
    guest_name TEXT,
    event TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX share_audit_share ON share_audit (share_id, id);
  CREATE INDEX share_audit_thread ON share_audit (thread_id, id)`,
  // 0.7.0 widened the tunnel_mode CHECK. SQLite cannot change a CHECK in
  // place, so this rebuilds the table with the same columns. Shipped
  // migrations never change; 0.8.0 stops old rows of removed modes on load.
  `CREATE TABLE persistent_shares_next (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('view', 'review')),
    tunnel_mode TEXT NOT NULL CHECK (tunnel_mode IN ('quick', 'custom', 'funnel', 'serve')),
    public_url TEXT NOT NULL,
    access_code TEXT NOT NULL,
    access_code_salt BLOB NOT NULL,
    access_code_hash BLOB NOT NULL,
    preview_url TEXT,
    started_at INTEGER NOT NULL,
    expires_at INTEGER,
    review_ref TEXT NOT NULL DEFAULT ''
  );
  INSERT INTO persistent_shares_next
    SELECT id, thread_id, title, mode, tunnel_mode, public_url, access_code, access_code_salt,
      access_code_hash, preview_url, started_at, expires_at, review_ref
    FROM persistent_shares;
  DROP TABLE persistent_shares;
  ALTER TABLE persistent_shares_next RENAME TO persistent_shares;
  CREATE INDEX persistent_shares_started_at ON persistent_shares (started_at DESC)`,
  // 0.7.0 guest login column. Unused since 0.8.0; kept because shipped
  // migrations never change.
  `ALTER TABLE share_guests ADD COLUMN login TEXT;
  CREATE UNIQUE INDEX share_guests_login ON share_guests (share_id, login) WHERE login IS NOT NULL`,
  // A session counts only on the listener it was made on. Older rows are null
  // and count as their share's own way in.
  `ALTER TABLE guest_sessions ADD COLUMN listener TEXT`,
  // 0.11.0 removed the activity log and access codes. Password shares are
  // revoked on load; their sessions and the scrub marker go now.
  `DROP TABLE share_audit;
  DROP TABLE session_share_scrub;
  DELETE FROM guest_sessions WHERE guest_id IS NULL`,
  // 0.12.0 detail level. A row saved before it reads as NULL: an old view
  // share showed messages only, and an old review share showed only the preview.
  // 0.13.0 removed the levels and writes 'messages'; the column stays.
  `ALTER TABLE persistent_shares ADD COLUMN detail_level TEXT
    CHECK (detail_level IS NULL OR detail_level IN ('messages', 'tools', 'changes'))`,
  // 0.14.0 reviewer chat. Rows live while their share is stored and go with it.
  // The name is copied from the guest record when the message is sent.
  `CREATE TABLE guest_chat_messages (
    id TEXT PRIMARY KEY,
    share_id TEXT NOT NULL,
    guest_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    name TEXT NOT NULL,
    tone INTEGER NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (share_id, guest_id, client_id)
  );
  CREATE INDEX guest_chat_messages_share ON guest_chat_messages (share_id, created_at)`,
  // 0.14.0 reviewer chat is on only for shares created with it. An older
  // share reads as 0, so an upgrade never gives its reviewers a composer.
  `ALTER TABLE persistent_shares ADD COLUMN guest_chat INTEGER NOT NULL DEFAULT 0`,
] as const;

const MAX_ATTEMPT_ROWS = 10_000;
export const MAX_GUESTS_PER_SHARE = 100;
/** A share stores at most this many chat messages. Later sends are refused. */
export const MAX_CHAT_MESSAGES_PER_SHARE = 2_000;
/** Guests get these colours in the order of their first message. */
export const CHAT_TONES = 6;

/** One reviewer message. `name` comes from the guest record, never the request. */
export interface ChatMessage {
  id: string;
  shareId: string;
  guestId: string;
  name: string;
  tone: number;
  text: string;
  createdAt: number;
}

/** What happened to one chat send. */
export type ChatAddResult =
  | { status: "created" | "existing"; message: ChatMessage }
  | { status: "refused" }
  | { status: "full" }
  | { status: "gone" };

interface ChatMessageRow {
  id: string;
  share_id: string;
  guest_id: string;
  name: string;
  tone: number;
  text: string;
  created_at: number;
}

function chatFromRow(row: ChatMessageRow): ChatMessage {
  return {
    id: row.id,
    shareId: row.share_id,
    guestId: row.guest_id,
    name: row.name,
    tone: row.tone,
    text: row.text,
    createdAt: row.created_at,
  };
}

/** Run `work` with busy_timeout 0, so a busy file fails at once instead of blocking. */
function withoutBusyWait<T>(database: Database.Database, work: () => T): T {
  const busyTimeout = database.pragma("busy_timeout", { simple: true }) as number;
  database.pragma("busy_timeout = 0");
  try {
    return work();
  } finally {
    database.pragma(`busy_timeout = ${Number(busyTimeout) || 0}`);
  }
}

export interface PersistentShare {
  id: string;
  threadId: string;
  title: string;
  mode: ShareMode;
  /**
   * Saved before 0.12.0: its `detail_level` column is NULL. 0.13.0 shows
   * messages only, so a stored `tools` or `changes` level is ignored.
   */
  savedBefore012: boolean;
  tunnelMode: TunnelMode;
  publicUrl: string;
  /** An old share with an access code. 0.11.0 revokes these on load. */
  passwordShare: boolean;
  previewUrl: string | null;
  startedAt: number;
  expiresAt: number | null;
  reviewRef: string;
  /** Reviewers may write in the chat. Set when the share is created, from 0.14.0. */
  guestChat: boolean;
}

export interface ShareGuest {
  id: string;
  name: string;
  role: GuestRole;
  createdAt: number;
  redeemedAt: number | null;
}

interface PersistentShareRow {
  id: string;
  thread_id: string;
  title: string;
  mode: ShareMode;
  detail_level: string | null;
  tunnel_mode: TunnelMode;
  public_url: string;
  access_code_hash: Buffer;
  preview_url: string | null;
  started_at: number;
  expires_at: number | null;
  review_ref: string;
  guest_chat: number;
}

function fromRow(row: PersistentShareRow): PersistentShare {
  return {
    id: row.id,
    threadId: row.thread_id,
    title: row.title,
    mode: row.mode,
    savedBefore012: row.detail_level === null,
    tunnelMode: row.tunnel_mode,
    publicUrl: row.public_url,
    passwordShare: row.access_code_hash.length > 0,
    previewUrl: row.preview_url,
    startedAt: row.started_at,
    expiresAt: row.expires_at,
    reviewRef: row.review_ref,
    guestChat: row.guest_chat === 1,
  };
}

export function createShareStore(database: Database.Database) {
  const saveStatement = database.prepare(`
    INSERT INTO persistent_shares (
      id, thread_id, title, mode, tunnel_mode, public_url, access_code,
      access_code_salt, access_code_hash, preview_url, started_at, expires_at, review_ref, detail_level, guest_chat
    ) VALUES (?, ?, ?, ?, ?, ?, '', x'', x'', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      thread_id = excluded.thread_id,
      title = excluded.title,
      mode = excluded.mode,
      tunnel_mode = excluded.tunnel_mode,
      public_url = excluded.public_url,
      access_code = '',
      access_code_salt = x'',
      access_code_hash = x'',
      preview_url = excluded.preview_url,
      started_at = excluded.started_at,
      expires_at = excluded.expires_at,
      review_ref = excluded.review_ref,
      detail_level = excluded.detail_level,
      guest_chat = excluded.guest_chat
  `);
  const selectAll = database.prepare(`
    SELECT * FROM persistent_shares ORDER BY started_at DESC
  `);
  const selectById = database.prepare(`
    SELECT * FROM persistent_shares WHERE id = ?
  `);
  const selectByThread = database.prepare(`
    SELECT * FROM persistent_shares WHERE thread_id = ?
  `);
  const remove = database.prepare(`DELETE FROM persistent_shares WHERE id = ?`);
  const removeGuests = database.prepare(`DELETE FROM share_guests WHERE share_id = ?`);
  const removeSessions = database.prepare(`DELETE FROM guest_sessions WHERE share_id = ?`);
  const removeAttempts = database.prepare(`DELETE FROM guest_attempts WHERE share_id = ?`);
  const insertGuest = database.prepare(`
    INSERT INTO share_guests (id, share_id, name, role, invite_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const countGuests = database.prepare(`SELECT count(*) AS count FROM share_guests WHERE share_id = ?`);
  const selectGuests = database.prepare(`
    SELECT id, name, role, created_at, redeemed_at FROM share_guests
    WHERE share_id = ? ORDER BY created_at, rowid
  `);
  // Spends an invite once. A second redeem matches no row.
  const redeem = database.prepare(`
    UPDATE share_guests SET redeemed_at = ?
    WHERE share_id = ? AND invite_hash = ? AND redeemed_at IS NULL
    RETURNING id, name
  `);
  const insertSession = database.prepare(`
    INSERT INTO guest_sessions (token_hash, proxy_hash, share_id, guest_id, participant_ref, created_at, expires_at, listener)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const removeExpiredSessions = database.prepare(`DELETE FROM guest_sessions WHERE expires_at <= ?`);
  // A session of a removed guest is gone with the guest.
  const sessionColumns = `
    SELECT s.token_hash, s.share_id, s.guest_id, s.participant_ref, s.expires_at, s.listener, g.name, g.role
    FROM guest_sessions s JOIN share_guests g ON g.id = s.guest_id
  `;
  const sessionByToken = database.prepare(`${sessionColumns}
    WHERE s.token_hash = ? AND s.expires_at > ?`);
  const sessionByProxy = database.prepare(`${sessionColumns}
    WHERE s.proxy_hash = ? AND s.expires_at > ?`);
  const selectAttempts = database.prepare(`
    SELECT count, resets_at FROM guest_attempts WHERE share_id = ? AND client = ?
  `);
  const upsertAttempts = database.prepare(`
    INSERT INTO guest_attempts (share_id, client, count, resets_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(share_id, client) DO UPDATE SET
      count = excluded.count, resets_at = excluded.resets_at
  `);
  const removeOldAttempts = database.prepare(`
    DELETE FROM guest_attempts WHERE resets_at <= ?
  `);
  const capAttempts = database.prepare(`
    DELETE FROM guest_attempts WHERE rowid IN (
      SELECT rowid FROM guest_attempts ORDER BY resets_at DESC LIMIT -1 OFFSET ${MAX_ATTEMPT_ROWS}
    )
  `);
  const removeClientAttempts = database.prepare(`DELETE FROM guest_attempts WHERE share_id = ? AND client = ?`);
  const endShareSessions = database.transaction((shareId: string) => {
    removeSessions.run(shareId);
    removeAttempts.run(shareId);
  });
  const selectExpired = database.prepare(`
    SELECT id FROM persistent_shares
    WHERE expires_at IS NOT NULL AND expires_at <= ?
  `);
  const removeGuest = database.prepare(`DELETE FROM share_guests WHERE share_id = ? AND id = ?`);
  const removeGuestSessions = database.prepare(`DELETE FROM guest_sessions WHERE share_id = ? AND guest_id = ?`);
  const removeChat = database.prepare(`DELETE FROM guest_chat_messages WHERE share_id = ?`);
  const removeOrphanChat = database.prepare(`
    DELETE FROM guest_chat_messages WHERE share_id NOT IN (SELECT id FROM persistent_shares)
  `);
  const chatColumns = `SELECT id, share_id, guest_id, name, tone, text, created_at FROM guest_chat_messages`;
  const selectChat = database.prepare(`${chatColumns} WHERE share_id = ? ORDER BY created_at, rowid`);
  const selectChatById = database.prepare(`${chatColumns} WHERE id = ?`);
  const selectChatByClient = database.prepare(`${chatColumns}
    WHERE share_id = ? AND guest_id = ? AND client_id = ?`);
  const selectGuestRow = database.prepare(`
    SELECT g.id FROM persistent_shares s JOIN share_guests g ON g.share_id = s.id WHERE s.id = ? AND g.id = ?
  `);
  const selectGuestTone = database.prepare(`
    SELECT tone FROM guest_chat_messages WHERE share_id = ? AND guest_id = ? LIMIT 1
  `);
  const countChatGuests = database.prepare(`
    SELECT count(DISTINCT guest_id) AS count FROM guest_chat_messages WHERE share_id = ?
  `);
  // The share must be stored and the guest still on it, in the same step as the write.
  const insertChat = database.prepare(`
    INSERT INTO guest_chat_messages (id, share_id, guest_id, client_id, name, tone, text, created_at)
    SELECT ?, s.id, g.id, ?, g.name, ?, ?, ?
    FROM persistent_shares s JOIN share_guests g ON g.share_id = s.id
    WHERE s.id = ? AND g.id = ?
  `);
  const countChat = database.prepare(`SELECT count(*) AS count FROM guest_chat_messages WHERE share_id = ?`);
  const deleteAll = database.transaction((ids: readonly string[]) => {
    for (const id of ids) {
      remove.run(id);
      removeGuests.run(id);
      removeChat.run(id);
      endShareSessions(id);
    }
  });

  return {
    save(share: PersistentShare): void {
      saveStatement.run(
        share.id,
        share.threadId,
        share.title,
        share.mode,
        share.tunnelMode,
        share.publicUrl,
        share.previewUrl,
        share.startedAt,
        share.expiresAt,
        share.reviewRef,
        // Every share since 0.13.0 shows messages only.
        "messages",
        share.guestChat ? 1 : 0,
      );
    },
    list(): PersistentShare[] {
      return (selectAll.all() as PersistentShareRow[]).map(fromRow);
    },
    get(id: string): PersistentShare | null {
      const row = selectById.get(id) as PersistentShareRow | undefined;
      return row ? fromRow(row) : null;
    },
    getByThread(threadId: string): PersistentShare | null {
      const row = selectByThread.get(threadId) as PersistentShareRow | undefined;
      return row ? fromRow(row) : null;
    },
    delete(id: string): boolean {
      const found = Boolean(selectById.get(id));
      deleteAll([id]);
      return found;
    },
    /**
     * Delete these shares in one transaction. A busy database throws at once
     * (busy_timeout 0), so a retry loop never blocks the event loop.
     */
    deleteShares(ids: readonly string[]): void {
      if (ids.length === 0) return;
      withoutBusyWait(database, () => deleteAll(ids));
    },
    /** Add a named guest. Throws when the share has too many. */
    addGuest(guest: ShareGuest & { shareId: string; inviteHash: Buffer }): void {
      database.transaction(() => {
        const { count } = countGuests.get(guest.shareId) as { count: number };
        if (count >= MAX_GUESTS_PER_SHARE) {
          throw new Error(`A share can have at most ${MAX_GUESTS_PER_SHARE} guests.`);
        }
        insertGuest.run(guest.id, guest.shareId, guest.name, guest.role, guest.inviteHash, guest.createdAt);
      })();
    },
    /**
     * Remove one guest and end its sessions in one step. Its unused link
     * stops working too, because the invite hash goes with the row.
     */
    removeGuest(shareId: string, guestId: string): boolean {
      return database.transaction(() => {
        removeGuestSessions.run(shareId, guestId);
        return removeGuest.run(shareId, guestId).changes > 0;
      })();
    },
    listGuests(shareId: string): ShareGuest[] {
      return (selectGuests.all(shareId) as Array<{
        id: string; name: string; role: GuestRole; created_at: number; redeemed_at: number | null;
      }>).map((row) => ({
        id: row.id, name: row.name, role: row.role, createdAt: row.created_at, redeemedAt: row.redeemed_at,
      }));
    },
    /**
     * Store one guest chat message. The name comes from the guest row, so a
     * removed guest or an unstored share writes nothing ("gone"). A repeated
     * clientId returns the first message ("existing") without calling admit.
     * admit runs inside the transaction for a new message only; false means
     * "refused" and nothing is written. A share at MAX_CHAT_MESSAGES_PER_SHARE
     * is "full": accepted messages stay until the share ends.
     */
    addChatMessage(input: {
      id: string; shareId: string; guestId: string; clientId: string; text: string; createdAt: number;
      admit?: () => boolean;
    }): ChatAddResult {
      return database.transaction((): ChatAddResult => {
        const existing = selectChatByClient.get(input.shareId, input.guestId, input.clientId) as ChatMessageRow | undefined;
        if (existing) return { status: "existing", message: chatFromRow(existing) };
        const guest = selectGuestRow.get(input.shareId, input.guestId) as { id: string } | undefined;
        if (!guest) return { status: "gone" };
        const { count } = countChat.get(input.shareId) as { count: number };
        if (count >= MAX_CHAT_MESSAGES_PER_SHARE) return { status: "full" };
        if (input.admit && !input.admit()) return { status: "refused" };
        const known = selectGuestTone.get(input.shareId, input.guestId) as { tone: number } | undefined;
        const tone = known?.tone ?? ((countChatGuests.get(input.shareId) as { count: number }).count % CHAT_TONES);
        const inserted = insertChat.run(
          input.id, input.clientId, tone, input.text, input.createdAt, input.shareId, input.guestId,
        ).changes > 0;
        if (!inserted) return { status: "gone" };
        const row = selectChatById.get(input.id) as ChatMessageRow | undefined;
        return row ? { status: "created", message: chatFromRow(row) } : { status: "gone" };
      })();
    },
    listChatMessages(shareId: string): ChatMessage[] {
      return (selectChat.all(shareId) as ChatMessageRow[]).map(chatFromRow);
    },
    getChatMessage(id: string): ChatMessage | null {
      const row = selectChatById.get(id) as ChatMessageRow | undefined;
      return row ? chatFromRow(row) : null;
    },
    /** Delete chat rows whose share is no longer stored. */
    deleteOrphanChat(): number {
      return removeOrphanChat.run().changes;
    },
    /** Delete expired shares with their guests and sessions. */
    deleteExpired(now = Date.now()): number {
      const ids = (selectExpired.all(now) as Array<{ id: string }>).map((row) => row.id);
      if (ids.length === 0) return 0;
      deleteAll(ids);
      return ids.length;
    },
    ...guestStore(),
  };

  function guestStore(): GuestStore {
    return {
      redeemInvite(input, now) {
        return database.transaction(() => {
          const guest = redeem.get(now, input.shareId, input.inviteHash) as { id: string; name: string } | undefined;
          if (!guest) return null;
          removeExpiredSessions.run(now);
          // The guest id is also the Pinpoint participant, so rows name the guest.
          insertSession.run(input.tokenHash, input.proxyHash, input.shareId, guest.id, guest.id, now, input.expiresAt, input.listener);
          return { id: guest.id, name: guest.name };
        })();
      },
      findSession(by, hash, now) {
        const row = (by === "token" ? sessionByToken : sessionByProxy).get(hash, now) as {
          token_hash: Buffer; share_id: string; guest_id: string; participant_ref: string;
          expires_at: number; listener: string | null; name: string; role: GuestRole;
        } | undefined;
        if (!row) return null;
        const session: StoredGuestSession = {
          tokenHash: Buffer.from(row.token_hash),
          shareId: row.share_id,
          guestId: row.guest_id,
          name: row.name,
          role: row.role,
          participantRef: row.participant_ref,
          expiresAt: row.expires_at,
          listener: row.listener,
        };
        return session;
      },
      getAttempts(shareId, client) {
        const row = selectAttempts.get(shareId, client) as {
          count: number; resets_at: number;
        } | undefined;
        return row ? { count: row.count, resetsAt: row.resets_at } : null;
      },
      saveAttempts(shareId, client, state, now) {
        database.transaction(() => {
          upsertAttempts.run(shareId, client, state.count, state.resetsAt);
          removeOldAttempts.run(now);
          capAttempts.run();
        })();
      },
      clearAttempts(shareId, client) {
        removeClientAttempts.run(shareId, client);
      },
    };
  }
}
