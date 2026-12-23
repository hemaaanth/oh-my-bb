import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  SHARE_MIGRATIONS,
  createShareStore,
  discardFreedPlaintext,
  MAX_GUESTS_PER_SHARE,
  MAX_PASSWORD_SESSIONS_PER_SHARE,
  type PersistentShare,
} from "./share-store.js";
import { hashSecret } from "./guest-server.js";

const databases: Database.Database[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function setup() {
  const database = new Database(":memory:");
  databases.push(database);
  for (const migration of SHARE_MIGRATIONS) database.exec(migration);
  return createShareStore(database);
}

function persistentShare(
  overrides: Partial<PersistentShare> = {},
): PersistentShare {
  return {
    id: "share_one",
    threadId: "thr_one",
    title: "Shared thread",
    mode: "view",
    tunnelMode: "custom",
    publicUrl: "https://share.example.test/s/share_one/",
    accessCredentials: {
      salt: Buffer.from("salt"),
      hash: Buffer.from("hash"),
    },
    previewUrl: null,
    startedAt: 100,
    expiresAt: null,
    reviewRef: "",
    ...overrides,
  };
}

describe("persistent share store", () => {
  it("round-trips durable shares including access credentials", () => {
    const store = setup();
    const share = persistentShare();

    store.save(share);

    expect(store.get(share.id)).toEqual(share);
    expect(store.getByThread(share.threadId)).toEqual(share);
    expect(store.list()).toEqual([share]);
  });

  it("keeps unbounded shares while removing expired records", () => {
    const store = setup();
    store.save(persistentShare());
    store.save(
      persistentShare({
        id: "share_expired",
        threadId: "thr_expired",
        expiresAt: 99,
      }),
    );

    expect(store.deleteExpired(100)).toBe(1);
    expect(store.list().map((share) => share.id)).toEqual(["share_one"]);
  });

  it("updates a restored quick share to its replacement public URL", () => {
    const store = setup();
    const share = persistentShare({ tunnelMode: "quick" });
    store.save(share);

    store.updatePublicUrl(
      share.id,
      "https://replacement.trycloudflare.com/s/share_one/",
    );

    expect(store.get(share.id)?.publicUrl).toBe(
      "https://replacement.trycloudflare.com/s/share_one/",
    );
  });
  it("migrates legacy review identities without changing links or credentials", () => {
    const database = new Database(":memory:");
    databases.push(database);
    for (const migration of SHARE_MIGRATIONS.slice(0, 2)) database.exec(migration);
    const insert = database.prepare(`INSERT INTO persistent_shares (
      id, thread_id, title, mode, tunnel_mode, public_url, access_code, access_code_salt, access_code_hash, started_at
    ) VALUES (?, ?, 'Legacy review', 'review', 'custom', ?, 'synthetic-code', ?, ?, 100)`);
    for (const id of ["one", "two"]) insert.run(`share_${id}`, `thr_${id}`, `https://review.example.test/s/${id}/`, Buffer.from("salt"), Buffer.from("hash"));
    for (const migration of SHARE_MIGRATIONS.slice(2)) database.exec(migration);
    const store = createShareStore(database);
    const rows = store.list();
    expect(new Set(rows.map((row) => row.reviewRef)).size).toBe(2);
    for (const row of rows) {
      expect(row.reviewRef).toMatch(/^review_[a-f0-9]{64}$/);
      expect(row.reviewRef).not.toBe(row.id);
      expect(row.accessCredentials).toEqual({ salt: Buffer.from("salt"), hash: Buffer.from("hash") });
      expect(row.publicUrl).toBe(`https://review.example.test/s/${row.id.slice(6)}/`);
    }
    store.save(rows[0]!);
    expect(store.get(rows[0]!.id)?.reviewRef).toBe(rows[0]!.reviewRef);
  });

  it("removes plaintext access codes from existing rows and never writes them", () => {
    const database = new Database(":memory:");
    databases.push(database);
    for (const migration of SHARE_MIGRATIONS.slice(0, 4)) database.exec(migration);
    database
      .prepare(`INSERT INTO persistent_shares (
        id, thread_id, title, mode, tunnel_mode, public_url, access_code, access_code_salt, access_code_hash, started_at
      ) VALUES ('share_old', 'thr_old', 'Old', 'view', 'custom', 'https://x.test/s/share_old/', 'synthetic-code', ?, ?, 100)`)
      .run(Buffer.from("salt"), Buffer.from("hash"));
    for (const migration of SHARE_MIGRATIONS.slice(4)) database.exec(migration);
    const store = createShareStore(database);
    store.save(persistentShare());
    store.updateCredentials("share_old", { salt: Buffer.from("salt2"), hash: Buffer.from("hash2") });

    const codes = database.prepare(`SELECT access_code FROM persistent_shares`).all();
    expect(codes).toEqual([{ access_code: "" }, { access_code: "" }]);
    const dump = JSON.stringify(database.prepare(`SELECT * FROM persistent_shares`).all());
    expect(dump).not.toContain("synthetic-code");
    expect(store.get("share_old")?.accessCredentials).toEqual({
      salt: Buffer.from("salt2"),
      hash: Buffer.from("hash2"),
    });
  });

  it("scrubs old plaintext codes from the database file and its WAL on upgrade", () => {
    const directory = mkdtempSync(join(tmpdir(), "session-share-scrub-"));
    try {
      const file = join(directory, "data.db");
      // Same file settings as the plugin host: WAL journal, incremental vacuum.
      const database = new Database(file);
      databases.push(database);
      database.pragma("auto_vacuum = INCREMENTAL");
      database.pragma("journal_mode = WAL");
      for (const migration of SHARE_MIGRATIONS.slice(0, 4)) database.exec(migration);
      const insert = database.prepare(`INSERT INTO persistent_shares (
        id, thread_id, title, mode, tunnel_mode, public_url, access_code, access_code_salt, access_code_hash, started_at
      ) VALUES (?, ?, 'Old', 'view', 'custom', ?, ?, ?, ?, 100)`);
      insert.run("share_main", "thr_main", "https://x.test/s/share_main/", "legacy-code-4242", Buffer.from("salt"), Buffer.from("hash"));
      // An older version deleted revoked rows without zeroing them. Enough
      // rows to free whole pages, which only a VACUUM rewrites.
      for (let index = 0; index < 200; index += 1) {
        insert.run(`share_gone_${index}`, `thr_gone_${index}`, `https://x.test/${"p".repeat(200)}`, `legacy-code-${5000 + index}`, Buffer.from("salt"), Buffer.from("hash"));
      }
      database.prepare("DELETE FROM persistent_shares WHERE id LIKE 'share_gone_%'").run();
      database.pragma("wal_checkpoint(TRUNCATE)");
      insert.run("share_wal", "thr_wal", "https://x.test/s/share_wal/", "legacy-code-7373", Buffer.from("salt"), Buffer.from("hash"));
      const onDisk = () => [file, `${file}-wal`]
        .filter((path) => existsSync(path))
        .map((path) => readFileSync(path).toString("latin1"))
        .join("\n");
      expect(onDisk()).toContain("legacy-code-4242");
      expect(onDisk()).toContain("legacy-code-7373");
      expect(onDisk()).toContain("legacy-code-5199");

      // The host runs each pending migration in a transaction, then the plugin starts.
      for (const migration of SHARE_MIGRATIONS.slice(4)) database.transaction(() => database.exec(migration))();
      expect(discardFreedPlaintext(database)).toBe(true);

      expect(onDisk()).not.toContain("legacy-code-4242");
      expect(onDisk()).not.toContain("legacy-code-7373");
      expect(onDisk()).not.toMatch(/legacy-code-\d{4}/);
      expect(database.prepare("SELECT count(*) AS count FROM session_share_scrub").get()).toEqual({ count: 0 });
      expect(database.pragma("secure_delete", { simple: true })).toBe(1);
      // A second start has nothing to scrub and keeps the rows.
      expect(discardFreedPlaintext(database)).toBe(true);
      expect(createShareStore(database).list().map((row) => row.id).sort()).toEqual(["share_main", "share_wal"]);
    } finally {
      for (const database of databases.splice(0)) database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  describe("guests and sessions", () => {
    const now = 1_000_000;
    function session(name: string, shareId = "share_one") {
      return {
        shareId,
        tokenHash: hashSecret(`token:${name}`),
        proxyHash: hashSecret(`proxy:${name}`),
        expiresAt: now + 60_000,
        listener: "quick" as const,
      };
    }
    function addGuest(store: ReturnType<typeof setup>, id: string, secret: string, shareId = "share_one") {
      store.addGuest({ id, shareId, name: `Name ${id}`, role: "viewer", login: null, createdAt: now, redeemedAt: null, inviteHash: hashSecret(secret) });
    }

    it("stores an invite only as a hash and redeems it once", () => {
      const database = new Database(":memory:");
      databases.push(database);
      for (const migration of SHARE_MIGRATIONS) database.exec(migration);
      const store = createShareStore(database);
      store.save(persistentShare({ accessCredentials: null }));
      addGuest(store, "guest-a", "secret-a");
      expect(JSON.stringify(database.prepare("SELECT * FROM share_guests").all())).not.toContain("secret-a");

      expect(store.redeemInvite({ ...session("a"), inviteHash: hashSecret("secret-a") }, now)).toMatchObject({ id: "guest-a" });
      expect(store.redeemInvite({ ...session("b"), inviteHash: hashSecret("secret-a") }, now)).toBeNull();
      expect(store.redeemInvite({ ...session("c"), inviteHash: hashSecret("secret-a"), shareId: "share_other" }, now)).toBeNull();
      expect(store.listGuests("share_one")).toEqual([
        { id: "guest-a", name: "Name guest-a", role: "viewer", login: null, createdAt: now, redeemedAt: now },
      ]);
      expect(store.findSession("token", hashSecret("token:a"), now)).toMatchObject({
        guestId: "guest-a", participantRef: "guest-a", name: "Name guest-a", role: "viewer", listener: "quick",
      });
      expect(store.findSession("token", hashSecret("token:b"), now)).toBeNull();
      // An expired session is not found.
      expect(store.findSession("token", hashSecret("token:a"), now + 60_000)).toBeNull();
    });

    it("round-trips an invite-only share with no credentials", () => {
      const store = setup();
      store.save(persistentShare({ accessCredentials: null }));
      expect(store.get("share_one")?.accessCredentials).toBeNull();
    });

    it("caps guests per share", () => {
      const store = setup();
      for (let index = 0; index < MAX_GUESTS_PER_SHARE; index++) addGuest(store, `guest-${index}`, `secret-${index}`);
      expect(() => addGuest(store, "guest-over", "secret-over")).toThrow(/at most/);
    });

    it("caps password sessions per share, dropping the oldest", () => {
      const store = setup();
      for (let index = 0; index <= MAX_PASSWORD_SESSIONS_PER_SHARE; index++) {
        store.createSession({ ...session(`p${index}`), participantRef: `ref${index}` }, now + index);
      }
      expect(store.findSession("token", hashSecret("token:p0"), now)).toBeNull();
      expect(store.findSession("token", hashSecret(`token:p${MAX_PASSWORD_SESSIONS_PER_SHARE}`), now)).not.toBeNull();
    });

    it("deletes guests, sessions and attempts with the share", () => {
      const store = setup();
      store.save(persistentShare({ accessCredentials: null }));
      addGuest(store, "guest-a", "secret-a");
      store.redeemInvite({ ...session("a"), inviteHash: hashSecret("secret-a") }, now);
      store.saveAttempts("share_one", "client", { count: 2, resetsAt: now + 1000, lockedUntil: 0 }, now);
      store.delete("share_one");
      expect(store.findSession("token", hashSecret("token:a"), now)).toBeNull();
      expect(store.listGuests("share_one")).toEqual([]);
      expect(store.getAttempts("share_one", "client")).toBeNull();
    });

    it("ends one guest's session when that guest row is removed", () => {
      const database = new Database(":memory:");
      databases.push(database);
      for (const migration of SHARE_MIGRATIONS) database.exec(migration);
      const store = createShareStore(database);
      addGuest(store, "guest-a", "secret-a");
      addGuest(store, "guest-b", "secret-b");
      store.redeemInvite({ ...session("a"), inviteHash: hashSecret("secret-a") }, now);
      store.redeemInvite({ ...session("b"), inviteHash: hashSecret("secret-b") }, now);
      database.prepare("DELETE FROM share_guests WHERE id = ?").run("guest-a");
      expect(store.findSession("token", hashSecret("token:a"), now)).toBeNull();
      expect(store.findSession("token", hashSecret("token:b"), now)).not.toBeNull();
    });

    it("keeps attempt counts and locks in the database", () => {
      const store = setup();
      store.saveAttempts("share_one", "client", { count: 3, resetsAt: now + 1000, lockedUntil: 0 }, now);
      store.saveAttempts("share_one", "*", { count: 30, resetsAt: now + 1000, lockedUntil: now + 5000 }, now);
      expect(store.getAttempts("share_one", "client")).toEqual({ count: 3, resetsAt: now + 1000, lockedUntil: 0 });
      expect(store.getAttempts("share_one", "*")).toEqual({ count: 30, resetsAt: now + 1000, lockedUntil: now + 5000 });
      store.clearAttempts("share_one", "client");
      expect(store.getAttempts("share_one", "client")).toBeNull();
    });

    it("ends a password share's sessions when its code changes", () => {
      const store = setup();
      store.save(persistentShare());
      store.createSession({ ...session("p"), participantRef: "ref" }, now);
      store.updateCredentials("share_one", { salt: Buffer.from("new-salt"), hash: Buffer.from("new-hash") });
      expect(store.findSession("token", hashSecret("token:p"), now)).toBeNull();
    });
  });
});
