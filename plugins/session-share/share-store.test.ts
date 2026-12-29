import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  SHARE_MIGRATIONS,
  createShareStore,
  MAX_GUESTS_PER_SHARE,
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
    savedBefore012: false,
    tunnelMode: "custom",
    publicUrl: "https://share.example.test/s/share_one/",
    passwordShare: false,
    previewUrl: null,
    startedAt: 100,
    expiresAt: null,
    reviewRef: "",
    ...overrides,
  };
}

describe("persistent share store", () => {
  it("round-trips durable shares", () => {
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

  it("migrates legacy review identities without changing links", () => {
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
      expect(row.passwordShare).toBe(true);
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

    const codes = database.prepare(`SELECT access_code FROM persistent_shares`).all();
    expect(codes).toEqual([{ access_code: "" }, { access_code: "" }]);
    const dump = JSON.stringify(database.prepare(`SELECT * FROM persistent_shares`).all());
    expect(dump).not.toContain("synthetic-code");
    // The old row reads as a password share, so the plugin revokes it on load.
    expect(store.get("share_old")?.passwordShare).toBe(true);
    expect(store.get("share_one")?.passwordShare).toBe(false);
  });

  it("0.11.0 drops the activity log, the scrub marker and password sessions", () => {
    const database = new Database(":memory:");
    databases.push(database);
    // The 0.11.0 migration comes right before the 0.12.0 detail level.
    const v011 = SHARE_MIGRATIONS.length - 2;
    for (const migration of SHARE_MIGRATIONS.slice(0, v011)) database.exec(migration);
    const insert = database.prepare(`INSERT INTO guest_sessions (
      token_hash, proxy_hash, share_id, guest_id, participant_ref, created_at, expires_at
    ) VALUES (?, ?, 'share_old', ?, 'ref', 100, 200)`);
    insert.run(Buffer.from("password-token"), Buffer.from("password-proxy"), null);
    insert.run(Buffer.from("invite-token"), Buffer.from("invite-proxy"), "guest-a");
    database.exec(SHARE_MIGRATIONS[v011]!);
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => (row as { name: string }).name);
    expect(tables).not.toContain("share_audit");
    expect(tables).not.toContain("session_share_scrub");
    expect(database.prepare("SELECT guest_id FROM guest_sessions").all()).toEqual([{ guest_id: "guest-a" }]);
  });

  it("0.12.0 leaves older shares without a detail level; 0.13.0 saves messages and ignores a stored level", () => {
    const database = new Database(":memory:");
    databases.push(database);
    for (const migration of SHARE_MIGRATIONS.slice(0, -1)) database.exec(migration);
    database.prepare(`INSERT INTO persistent_shares (
      id, thread_id, title, mode, tunnel_mode, public_url, access_code, access_code_salt, access_code_hash, started_at
    ) VALUES ('share_old', 'thr_old', 'Old', 'view', 'custom', 'https://x.test/s/share_old/', '', ?, ?, 100)`).run(Buffer.alloc(0), Buffer.alloc(0));
    database.exec(SHARE_MIGRATIONS.at(-1)!);
    const store = createShareStore(database);
    // The plugin ends an old review share and restores an old view share at messages.
    expect(store.get("share_old")?.savedBefore012).toBe(true);
    store.save(persistentShare());
    expect(store.get("share_one")?.savedBefore012).toBe(false);
    expect(database.prepare("SELECT detail_level FROM persistent_shares WHERE id = 'share_one'").get()).toEqual({ detail_level: "messages" });
    // A row stored at 0.12.0 with a wider level reads like any other share.
    for (const level of ["tools", "changes"]) {
      database.prepare("UPDATE persistent_shares SET detail_level = ? WHERE id = 'share_one'").run(level);
      expect(store.get("share_one")).toMatchObject({ savedBefore012: false, mode: "view" });
      expect(store.get("share_one")).not.toHaveProperty("detailLevel");
    }
    expect(() => database.prepare("UPDATE persistent_shares SET detail_level = 'everything'").run()).toThrow();
  });

  describe("guests and sessions", () => {
    const now = 1_000_000;
    function session(name: string, shareId = "share_one") {
      return {
        shareId,
        tokenHash: hashSecret(`token:${name}`),
        proxyHash: hashSecret(`proxy:${name}`),
        expiresAt: now + 60_000,
        listener: "custom" as const,
      };
    }
    function addGuest(store: ReturnType<typeof setup>, id: string, secret: string, shareId = "share_one") {
      store.addGuest({ id, shareId, name: `Name ${id}`, role: "viewer", createdAt: now, redeemedAt: null, inviteHash: hashSecret(secret) });
    }

    it("stores an invite only as a hash and redeems it once", () => {
      const database = new Database(":memory:");
      databases.push(database);
      for (const migration of SHARE_MIGRATIONS) database.exec(migration);
      const store = createShareStore(database);
      store.save(persistentShare());
      addGuest(store, "guest-a", "secret-a");
      expect(JSON.stringify(database.prepare("SELECT * FROM share_guests").all())).not.toContain("secret-a");

      expect(store.redeemInvite({ ...session("a"), inviteHash: hashSecret("secret-a") }, now)).toMatchObject({ id: "guest-a" });
      expect(store.redeemInvite({ ...session("b"), inviteHash: hashSecret("secret-a") }, now)).toBeNull();
      expect(store.redeemInvite({ ...session("c"), inviteHash: hashSecret("secret-a"), shareId: "share_other" }, now)).toBeNull();
      expect(store.listGuests("share_one")).toEqual([
        { id: "guest-a", name: "Name guest-a", role: "viewer", createdAt: now, redeemedAt: now },
      ]);
      expect(store.findSession("token", hashSecret("token:a"), now)).toMatchObject({
        guestId: "guest-a", participantRef: "guest-a", name: "Name guest-a", role: "viewer", listener: "custom",
      });
      expect(store.findSession("token", hashSecret("token:b"), now)).toBeNull();
      // An expired session is not found.
      expect(store.findSession("token", hashSecret("token:a"), now + 60_000)).toBeNull();
    });

    it("caps guests per share", () => {
      const store = setup();
      for (let index = 0; index < MAX_GUESTS_PER_SHARE; index++) addGuest(store, `guest-${index}`, `secret-${index}`);
      expect(() => addGuest(store, "guest-over", "secret-over")).toThrow(/at most/);
    });

    it("deletes guests, sessions and attempts with the share", () => {
      const store = setup();
      store.save(persistentShare());
      addGuest(store, "guest-a", "secret-a");
      store.redeemInvite({ ...session("a"), inviteHash: hashSecret("secret-a") }, now);
      store.saveAttempts("share_one", "client", { count: 2, resetsAt: now + 1000 }, now);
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

    it("keeps attempt counts in the database", () => {
      const store = setup();
      store.saveAttempts("share_one", "client", { count: 3, resetsAt: now + 1000 }, now);
      expect(store.getAttempts("share_one", "client")).toEqual({ count: 3, resetsAt: now + 1000 });
      store.clearAttempts("share_one", "client");
      expect(store.getAttempts("share_one", "client")).toBeNull();
    });

  });
});
