import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SHARE_MIGRATIONS,
  createShareStore,
  MAX_CHAT_MESSAGES_PER_SHARE,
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
    guestChat: false,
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
    // The 0.11.0 migration comes right before the 0.12.0 detail level and the 0.14.0 chat table and flag.
    const v011 = SHARE_MIGRATIONS.length - 4;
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

  it("0.14.0 turns reviewer chat off for shares stored before it", () => {
    const database = new Database(":memory:");
    databases.push(database);
    for (const migration of SHARE_MIGRATIONS.slice(0, -1)) database.exec(migration);
    database.prepare(`INSERT INTO persistent_shares (
      id, thread_id, title, mode, tunnel_mode, public_url, access_code, access_code_salt, access_code_hash,
      started_at, review_ref, detail_level
    ) VALUES ('share_old', 'thr_old', 'Old', 'review', 'custom', 'https://x.test/s/share_old/', '', ?, ?, 100, 'review_old', 'messages')`)
      .run(Buffer.alloc(0), Buffer.alloc(0));
    database.exec(SHARE_MIGRATIONS.at(-1)!);
    const store = createShareStore(database);
    expect(store.get("share_old")?.guestChat).toBe(false);
    store.save(persistentShare({ mode: "review", guestChat: true }));
    expect(store.get("share_one")?.guestChat).toBe(true);
    // A restore saves the row again and keeps the flag it was created with.
    store.save({ ...store.get("share_old")!, title: "Old again" });
    expect(store.get("share_old")).toMatchObject({ guestChat: false, title: "Old again" });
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

describe("guest chat store", () => {
  function chatSetup() {
    const store = setup();
    store.save(persistentShare({ mode: "review" }));
    const guest = (id: string, name: string) =>
      store.addGuest({ id, shareId: "share_one", name, role: "reviewer", createdAt: 1, redeemedAt: null, inviteHash: hashSecret(`invite-${id}`) });
    guest("guest-ada", "Ada");
    guest("guest-grace", "Grace");
    let next = 0;
    const add = (guestId: string, text: string, options: { clientId?: string; admit?: () => boolean; shareId?: string } = {}) => {
      next += 1;
      return store.addChatMessage({
        id: `gm_${next}`, shareId: options.shareId ?? "share_one", guestId,
        clientId: options.clientId ?? `c${next}`, text, createdAt: 1000 + next, admit: options.admit,
      });
    };
    return { store, add };
  }

  it("takes the name from the guest row and gives each guest its own tone", () => {
    const { store, add } = chatSetup();
    const first = add("guest-ada", "One");
    expect(first).toMatchObject({ status: "created", message: { name: "Ada", tone: 0, text: "One", guestId: "guest-ada", shareId: "share_one" } });
    expect(add("guest-grace", "Two")).toMatchObject({ status: "created", message: { name: "Grace", tone: 1 } });
    expect(add("guest-ada", "Three")).toMatchObject({ status: "created", message: { name: "Ada", tone: 0 } });
    expect(store.listChatMessages("share_one").map((message) => message.text)).toEqual(["One", "Two", "Three"]);
    expect(store.getChatMessage("gm_1")).toMatchObject({ name: "Ada", text: "One" });
  });

  it("stores a repeated client id once and does not count it again", () => {
    const { store, add } = chatSetup();
    const admit = vi.fn(() => true);
    const first = add("guest-ada", "Hello", { clientId: "same", admit });
    const again = add("guest-ada", "Hello", { clientId: "same", admit });
    expect(first.status).toBe("created");
    expect(again.status).toBe("existing");
    expect(again.status === "existing" && first.status === "created" && again.message.id).toBe(first.status === "created" && first.message.id);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(store.listChatMessages("share_one")).toHaveLength(1);
  });

  it("writes nothing when admit refuses, the guest is removed or the share is gone", () => {
    const { store, add } = chatSetup();
    expect(add("guest-ada", "Refused", { admit: () => false })).toEqual({ status: "refused" });
    store.removeGuest("share_one", "guest-grace");
    const admit = vi.fn(() => true);
    expect(add("guest-grace", "Removed", { admit })).toEqual({ status: "gone" });
    expect(admit).not.toHaveBeenCalled();
    expect(add("guest-ada", "Elsewhere", { shareId: "share_other" })).toEqual({ status: "gone" });
    expect(store.listChatMessages("share_one")).toEqual([]);
  });

  it("keeps every accepted message and refuses new ones at the cap", () => {
    const { store, add } = chatSetup();
    for (let index = 0; index < MAX_CHAT_MESSAGES_PER_SHARE; index += 1) {
      expect(add("guest-ada", `m${index}`).status).toBe("created");
    }
    const admit = vi.fn(() => true);
    expect(add("guest-grace", "One too many", { admit })).toEqual({ status: "full" });
    // A full chat spends no rate-limit slot.
    expect(admit).not.toHaveBeenCalled();
    // A retry of a stored message still finds it.
    expect(add("guest-ada", "m0", { clientId: "c1" }).status).toBe("existing");
    const messages = store.listChatMessages("share_one");
    expect(messages).toHaveLength(MAX_CHAT_MESSAGES_PER_SHARE);
    expect(messages[0]!.text).toBe("m0");
    expect(messages.at(-1)!.text).toBe(`m${MAX_CHAT_MESSAGES_PER_SHARE - 1}`);
  });

  it("deletes chat with the share, on delete, expiry and orphan cleanup", () => {
    const { store, add } = chatSetup();
    add("guest-ada", "Gone with the share");
    store.delete("share_one");
    expect(store.listChatMessages("share_one")).toEqual([]);
    expect(store.getChatMessage("gm_1")).toBeNull();

    store.save(persistentShare({ id: "share_two", threadId: "thr_two", mode: "review", expiresAt: 50 }));
    store.addGuest({ id: "guest-two", shareId: "share_two", name: "Lin", role: "reviewer", createdAt: 1, redeemedAt: null, inviteHash: hashSecret("invite-two") });
    expect(add("guest-two", "Expires", { shareId: "share_two" }).status).toBe("created");
    store.deleteExpired(100);
    expect(store.listChatMessages("share_two")).toEqual([]);
  });

  it("survives a new store on the same database, and orphan cleanup removes rows without a share", () => {
    const database = new Database(":memory:");
    databases.push(database);
    for (const migration of SHARE_MIGRATIONS) database.exec(migration);
    const first = createShareStore(database);
    first.save(persistentShare({ mode: "review" }));
    first.addGuest({ id: "guest-ada", shareId: "share_one", name: "Ada", role: "reviewer", createdAt: 1, redeemedAt: null, inviteHash: hashSecret("invite-ada") });
    first.addChatMessage({ id: "gm_1", shareId: "share_one", guestId: "guest-ada", clientId: "c1", text: "Kept", createdAt: 1 });
    const second = createShareStore(database);
    expect(second.listChatMessages("share_one").map((message) => message.text)).toEqual(["Kept"]);
    expect(second.deleteOrphanChat()).toBe(0);
    database.prepare("DELETE FROM persistent_shares WHERE id = ?").run("share_one");
    expect(second.deleteOrphanChat()).toBe(1);
    expect(second.listChatMessages("share_one")).toEqual([]);
  });
});
