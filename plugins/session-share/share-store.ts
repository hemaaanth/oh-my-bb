import type Database from "better-sqlite3";
import type { z } from "zod";
import type { auditEventSchema, ShareMode, TunnelMode } from "./contract.js";
import type { GuestAccessCredentials, GuestStore, StoredGuestSession } from "./guest-server.js";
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
  // This marker asks discardFreedPlaintext to rewrite the file once.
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
  // guest_id is a password guest of an old share.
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
  // Wrong-code counters. client is a hash of the address, or '*' for the share.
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
  // Allow the Tailscale ways in. SQLite cannot change a CHECK in place, so
  // this rebuilds the table with the same columns.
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
  // Tailnet guests of a Serve share are let in by Tailscale login, lowercased.
  // They have no invite link; their invite_hash is a random placeholder.
  `ALTER TABLE share_guests ADD COLUMN login TEXT;
  CREATE UNIQUE INDEX share_guests_login ON share_guests (share_id, login) WHERE login IS NOT NULL`,
  // A session counts only on the listener it was made on. Older rows are null
  // and count as their share's own way in.
  `ALTER TABLE guest_sessions ADD COLUMN listener TEXT`,
] as const;

/** Password sessions kept per share. Older ones end first. Invite sessions never do. */
export const MAX_PASSWORD_SESSIONS_PER_SHARE = 500;
export const MAX_ATTEMPT_ROWS = 10_000;
export const MAX_GUESTS_PER_SHARE = 100;
/** Sessions kept per tailnet guest. Older ones end first. */
export const MAX_SESSIONS_PER_TAILNET_GUEST = 20;
/** Audit rows of a share that ended are dropped after this age. */
export const AUDIT_KEEP_MS = 30 * 24 * 60 * 60_000;
/** Audit rows kept per share. Older rows go first, so refusal floods stay bounded. */
export const MAX_AUDIT_ROWS_PER_SHARE = 1_000;

export type AuditEvent = z.infer<typeof auditEventSchema>;

export interface AuditRow {
  at: number;
  shareId: string;
  guestId: string | null;
  guestName: string | null;
  event: AuditEvent;
  reason: string;
}

/**
 * Remove freed plaintext from the database file and its WAL. Run after
 * migrations, outside any transaction. Returns true when no scrub is pending.
 * shortcut: copies the filesystem kept elsewhere (snapshots, backups, SSD
 * remapping) are out of reach; document that for owners who need more.
 */
export function discardFreedPlaintext(database: Database.Database): boolean {
  // Zero pages freed from now on, so later deletes do not leave codes behind.
  database.pragma("secure_delete = ON");
  if (!scrubPending(database)) return true;
  // Do not block the event loop behind another writer. A busy file returns
  // false, and the caller tries again later.
  try {
    return withoutBusyWait(database, () => {
      database.exec("VACUUM");
      if (!checkpointed(database)) return false;
      database.exec("DELETE FROM session_share_scrub");
      return checkpointed(database);
    });
  } catch (error) {
    if (isBusy(error)) return false;
    throw error;
  }
}

/** True while old plaintext codes may still be on disk. */
export function scrubPending(database: Database.Database): boolean {
  const pending = database
    .prepare("SELECT count(*) AS count FROM session_share_scrub")
    .get() as { count: number };
  return pending.count > 0;
}

function isBusy(error: unknown): boolean {
  const code = (error as { code?: string }).code;
  return Boolean(code?.startsWith("SQLITE_BUSY") || code?.startsWith("SQLITE_LOCKED"));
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

function checkpointed(database: Database.Database): boolean {
  const [result] = database.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
  return result?.busy === 0;
}

export interface PersistentShare {
  id: string;
  threadId: string;
  title: string;
  mode: ShareMode;
  tunnelMode: TunnelMode;
  publicUrl: string;
  /** Null for an invite-only share. Only old shares have a code. */
  accessCredentials: GuestAccessCredentials | null;
  previewUrl: string | null;
  startedAt: number;
  expiresAt: number | null;
  reviewRef: string;
}

export interface ShareGuest {
  id: string;
  name: string;
  role: GuestRole;
  createdAt: number;
  redeemedAt: number | null;
  /** Serve shares only: the Tailscale login, lowercased. */
  login: string | null;
}

interface PersistentShareRow {
  id: string;
  thread_id: string;
  title: string;
  mode: ShareMode;
  tunnel_mode: TunnelMode;
  public_url: string;
  access_code_salt: Buffer;
  access_code_hash: Buffer;
  preview_url: string | null;
  started_at: number;
  expires_at: number | null;
  review_ref: string;
}

function fromRow(row: PersistentShareRow): PersistentShare {
  return {
    id: row.id,
    threadId: row.thread_id,
    title: row.title,
    mode: row.mode,
    tunnelMode: row.tunnel_mode,
    publicUrl: row.public_url,
    accessCredentials: row.access_code_hash.length > 0
      ? { salt: Buffer.from(row.access_code_salt), hash: Buffer.from(row.access_code_hash) }
      : null,
    previewUrl: row.preview_url,
    startedAt: row.started_at,
    expiresAt: row.expires_at,
    reviewRef: row.review_ref,
  };
}

export function createShareStore(database: Database.Database) {
  const saveStatement = database.prepare(`
    INSERT INTO persistent_shares (
      id, thread_id, title, mode, tunnel_mode, public_url, access_code,
      access_code_salt, access_code_hash, preview_url, started_at, expires_at, review_ref
    ) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      thread_id = excluded.thread_id,
      title = excluded.title,
      mode = excluded.mode,
      tunnel_mode = excluded.tunnel_mode,
      public_url = excluded.public_url,
      access_code = '',
      access_code_salt = excluded.access_code_salt,
      access_code_hash = excluded.access_code_hash,
      preview_url = excluded.preview_url,
      started_at = excluded.started_at,
      expires_at = excluded.expires_at,
      review_ref = excluded.review_ref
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
  const updatePublicUrl = database.prepare(`
    UPDATE persistent_shares SET public_url = ? WHERE id = ?
  `);
  const updateCredentials = database.prepare(`
    UPDATE persistent_shares
    SET access_code = '', access_code_salt = ?, access_code_hash = ?
    WHERE id = ?
  `);
  const remove = database.prepare(`DELETE FROM persistent_shares WHERE id = ?`);
  const removeGuests = database.prepare(`DELETE FROM share_guests WHERE share_id = ?`);
  const removeSessions = database.prepare(`DELETE FROM guest_sessions WHERE share_id = ?`);
  const removeAttempts = database.prepare(`DELETE FROM guest_attempts WHERE share_id = ?`);
  const insertGuest = database.prepare(`
    INSERT INTO share_guests (id, share_id, name, role, invite_hash, created_at, login)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const countGuests = database.prepare(`SELECT count(*) AS count FROM share_guests WHERE share_id = ?`);
  const selectGuests = database.prepare(`
    SELECT id, name, role, created_at, redeemed_at, login FROM share_guests
    WHERE share_id = ? ORDER BY created_at, rowid
  `);
  // Spends an invite once. A second redeem matches no row. Tailnet guests
  // have no invite, so their placeholder hash never redeems.
  const redeem = database.prepare(`
    UPDATE share_guests SET redeemed_at = ?
    WHERE share_id = ? AND invite_hash = ? AND redeemed_at IS NULL AND login IS NULL
    RETURNING id, name
  `);
  const selectTailnetGuest = database.prepare(`
    SELECT id, name, role FROM share_guests WHERE share_id = ? AND login = ?
  `);
  const markSeen = database.prepare(`
    UPDATE share_guests SET redeemed_at = ? WHERE id = ? AND redeemed_at IS NULL
  `);
  const capGuestSessions = database.prepare(`
    DELETE FROM guest_sessions WHERE token_hash IN (
      SELECT token_hash FROM guest_sessions WHERE share_id = ? AND guest_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ${MAX_SESSIONS_PER_TAILNET_GUEST}
    )
  `);
  const insertSession = database.prepare(`
    INSERT INTO guest_sessions (token_hash, proxy_hash, share_id, guest_id, participant_ref, created_at, expires_at, listener)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const removeExpiredSessions = database.prepare(`DELETE FROM guest_sessions WHERE expires_at <= ?`);
  const capPasswordSessions = database.prepare(`
    DELETE FROM guest_sessions WHERE token_hash IN (
      SELECT token_hash FROM guest_sessions WHERE share_id = ? AND guest_id IS NULL
      ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ${MAX_PASSWORD_SESSIONS_PER_SHARE}
    )
  `);
  // A session of a removed guest is gone with the guest.
  const sessionColumns = `
    SELECT s.token_hash, s.share_id, s.guest_id, s.participant_ref, s.expires_at, s.listener, g.name, g.role
    FROM guest_sessions s LEFT JOIN share_guests g ON g.id = s.guest_id
  `;
  const sessionByToken = database.prepare(`${sessionColumns}
    WHERE s.token_hash = ? AND s.expires_at > ? AND (s.guest_id IS NULL OR g.id IS NOT NULL)`);
  const sessionByProxy = database.prepare(`${sessionColumns}
    WHERE s.proxy_hash = ? AND s.expires_at > ? AND (s.guest_id IS NULL OR g.id IS NOT NULL)`);
  const selectAttempts = database.prepare(`
    SELECT count, resets_at, locked_until FROM guest_attempts WHERE share_id = ? AND client = ?
  `);
  const upsertAttempts = database.prepare(`
    INSERT INTO guest_attempts (share_id, client, count, resets_at, locked_until) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(share_id, client) DO UPDATE SET
      count = excluded.count, resets_at = excluded.resets_at, locked_until = excluded.locked_until
  `);
  const removeOldAttempts = database.prepare(`
    DELETE FROM guest_attempts WHERE resets_at <= ? AND locked_until <= ?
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
  const insertAudit = database.prepare(`
    INSERT INTO share_audit (at, share_id, thread_id, guest_id, guest_name, event, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const capAudit = database.prepare(`
    DELETE FROM share_audit WHERE id IN (
      SELECT id FROM share_audit WHERE share_id = ?
      ORDER BY id DESC LIMIT -1 OFFSET ${MAX_AUDIT_ROWS_PER_SHARE}
    )
  `);
  // A share has ended when its row is gone. Its last audit row is its end.
  const pruneAudit = database.prepare(`
    DELETE FROM share_audit WHERE share_id IN (
      SELECT share_id FROM share_audit
      WHERE share_id NOT IN (SELECT id FROM persistent_shares)
      GROUP BY share_id HAVING max(at) < ?
    )
  `);
  const selectAudit = database.prepare(`
    SELECT at, share_id, guest_id, guest_name, event, reason FROM share_audit
    WHERE thread_id = ? ORDER BY id DESC LIMIT ?
  `);
  const deleteAll = database.transaction((ids: readonly string[]) => {
    for (const id of ids) {
      remove.run(id);
      removeGuests.run(id);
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
        share.accessCredentials?.salt ?? Buffer.alloc(0),
        share.accessCredentials?.hash ?? Buffer.alloc(0),
        share.previewUrl,
        share.startedAt,
        share.expiresAt,
        share.reviewRef,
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
    updatePublicUrl(id: string, publicUrl: string): void {
      updatePublicUrl.run(publicUrl, id);
    },
    /** New code, and every guest of the old code signed out, in one step. */
    updateCredentials(id: string, credentials: GuestAccessCredentials): void {
      database.transaction(() => {
        updateCredentials.run(credentials.salt, credentials.hash, id);
        endShareSessions(id);
      })();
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
      // shortcut: the unique index turns a repeated login into a raw SQLite
      // error; the server checks the list first, so only a race reaches it.
      database.transaction(() => {
        const { count } = countGuests.get(guest.shareId) as { count: number };
        if (count >= MAX_GUESTS_PER_SHARE) {
          throw new Error(`A share can have at most ${MAX_GUESTS_PER_SHARE} guests.`);
        }
        insertGuest.run(guest.id, guest.shareId, guest.name, guest.role, guest.inviteHash, guest.createdAt, guest.login);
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
    /** Append one audit row. There is no update or delete for single rows. */
    appendAudit(row: AuditRow & { threadId: string }): void {
      database.transaction(() => {
        insertAudit.run(row.at, row.shareId, row.threadId, row.guestId, row.guestName, row.event, row.reason.slice(0, 120));
        capAudit.run(row.shareId);
      })();
    },
    /** The newest audit rows of every share of this thread, newest first. */
    listAudit(threadId: string, limit = 200): AuditRow[] {
      return (selectAudit.all(threadId, limit) as Array<{
        at: number; share_id: string; guest_id: string | null; guest_name: string | null; event: AuditEvent; reason: string;
      }>).map((row) => ({
        at: row.at, shareId: row.share_id, guestId: row.guest_id, guestName: row.guest_name, event: row.event, reason: row.reason,
      }));
    },
    /** Drop audit rows of shares that ended more than AUDIT_KEEP_MS ago. */
    pruneAudit(now = Date.now()): number {
      return pruneAudit.run(now - AUDIT_KEEP_MS).changes;
    },
    listGuests(shareId: string): ShareGuest[] {
      return (selectGuests.all(shareId) as Array<{
        id: string; name: string; role: GuestRole; created_at: number; redeemed_at: number | null; login: string | null;
      }>).map((row) => ({
        id: row.id, name: row.name, role: row.role, createdAt: row.created_at, redeemedAt: row.redeemed_at, login: row.login,
      }));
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
      createSession(session, now) {
        database.transaction(() => {
          removeExpiredSessions.run(now);
          insertSession.run(
            session.tokenHash, session.proxyHash, session.shareId, null,
            session.participantRef, now, session.expiresAt, session.listener,
          );
          capPasswordSessions.run(session.shareId);
        })();
      },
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
      tailnetGuest(shareId, login) {
        const row = selectTailnetGuest.get(shareId, login.toLowerCase()) as { id: string; name: string; role: GuestRole } | undefined;
        return row ?? null;
      },
      createGuestSession(input, now) {
        database.transaction(() => {
          removeExpiredSessions.run(now);
          markSeen.run(now, input.guestId);
          insertSession.run(input.tokenHash, input.proxyHash, input.shareId, input.guestId, input.guestId, now, input.expiresAt, input.listener);
          capGuestSessions.run(input.shareId, input.guestId);
        })();
      },
      findSession(by, hash, now) {
        const row = (by === "token" ? sessionByToken : sessionByProxy).get(hash, now) as {
          token_hash: Buffer; share_id: string; guest_id: string | null; participant_ref: string;
          expires_at: number; listener: string | null; name: string | null; role: GuestRole | null;
        } | undefined;
        if (!row) return null;
        const session: StoredGuestSession = {
          tokenHash: Buffer.from(row.token_hash),
          shareId: row.share_id,
          guestId: row.guest_id,
          name: row.name ?? "Guest",
          role: row.role ?? "reviewer",
          participantRef: row.participant_ref,
          expiresAt: row.expires_at,
          listener: row.listener,
        };
        return session;
      },
      endShareSessions(shareId) {
        endShareSessions(shareId);
      },
      getAttempts(shareId, client) {
        const row = selectAttempts.get(shareId, client) as {
          count: number; resets_at: number; locked_until: number;
        } | undefined;
        return row ? { count: row.count, resetsAt: row.resets_at, lockedUntil: row.locked_until } : null;
      },
      saveAttempts(shareId, client, state, now) {
        database.transaction(() => {
          upsertAttempts.run(shareId, client, state.count, state.resetsAt, state.lockedUntil);
          removeOldAttempts.run(now, now);
          capAttempts.run();
        })();
      },
      clearAttempts(shareId, client) {
        removeClientAttempts.run(shareId, client);
      },
    };
  }
}
