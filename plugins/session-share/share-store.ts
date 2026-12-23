import type Database from "better-sqlite3";
import type { ShareMode, TunnelMode } from "./contract.js";
import type { GuestAccessCredentials } from "./guest-server.js";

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
] as const;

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
  accessCredentials: GuestAccessCredentials;
  previewUrl: string | null;
  startedAt: number;
  expiresAt: number | null;
  reviewRef: string;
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
    accessCredentials: {
      salt: Buffer.from(row.access_code_salt),
      hash: Buffer.from(row.access_code_hash),
    },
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
  const removeExpired = database.prepare(`
    DELETE FROM persistent_shares
    WHERE expires_at IS NOT NULL AND expires_at <= ?
  `);

  return {
    save(share: PersistentShare): void {
      saveStatement.run(
        share.id,
        share.threadId,
        share.title,
        share.mode,
        share.tunnelMode,
        share.publicUrl,
        share.accessCredentials.salt,
        share.accessCredentials.hash,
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
    updateCredentials(id: string, credentials: GuestAccessCredentials): void {
      updateCredentials.run(credentials.salt, credentials.hash, id);
    },
    delete(id: string): boolean {
      return remove.run(id).changes > 0;
    },
    /**
     * Delete these shares in one transaction. A busy database throws at once
     * (busy_timeout 0), so a retry loop never blocks the event loop.
     */
    deleteShares(ids: readonly string[]): void {
      if (ids.length === 0) return;
      withoutBusyWait(database, () => database.transaction(() => {
        for (const id of ids) remove.run(id);
      })());
    },
    deleteExpired(now = Date.now()): number {
      return removeExpired.run(now).changes;
    },
  };
}
