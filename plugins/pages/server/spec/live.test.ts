import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { MAX_KV_KEYS_PER_SCOPE, MAX_KV_VALUE_BYTES, MAX_PINS_PER_THREAD, MAX_SPEC_STATE_BYTES, REALTIME_CHANNEL } from "../../contract.js";
import { PAGE_MIGRATIONS } from "../../migrations.js";
import { pagesHost, WORKSPACE } from "../test-fakes.js";
import { createLiveStore } from "./live-store.js";

function migratedDb() {
  const db = new Database(":memory:");
  for (const sql of PAGE_MIGRATIONS) db.exec(sql);
  return db;
}

describe("createLiveStore", () => {
  it("stores and scopes thread vs project KV entries and enforces bounds", () => {
    const db = migratedDb();
    try {
      const store = createLiveStore(db);
      expect(store.kvGet("thread", "thr_1", "counter")).toEqual({ key: "counter", scope: "thread", found: false, value: null, updatedAt: null });

      store.kvSet("thread", "thr_1", "counter", { count: 2 });
      store.kvSet("project", "proj_1", "counter", { count: 9 });
      expect(store.kvGet("thread", "thr_1", "counter")).toMatchObject({ found: true, value: { count: 2 } });
      expect(store.kvGet("project", "proj_1", "counter")).toMatchObject({ found: true, value: { count: 9 } });

      store.kvSet("thread", "thr_1", "cfg:theme", "dark");
      expect(store.kvList("thread", "thr_1", "cfg:").items.map((item) => item.key)).toEqual(["cfg:theme"]);

      expect(() => store.kvGet("thread", "thr_1", "../bad")).toThrow(/1–120/);
      expect(() => store.kvSet("thread", "thr_1", "huge", "x".repeat(MAX_KV_VALUE_BYTES))).toThrow(/64 KB/);

      for (let i = 0; i < MAX_KV_KEYS_PER_SCOPE - 2; i++) store.kvSet("thread", "thr_1", `k_${i}`, i);
      expect(() => store.kvSet("thread", "thr_1", "overflow", 1)).toThrow(/200 keys/);

      expect(store.kvDelete("thread", "thr_1", "counter").deleted).toBe(true);
      expect(store.kvDelete("thread", "thr_1", "counter").deleted).toBe(false);
    } finally {
      db.close();
    }
  });

  it("merges and clears per-fence card state with size limits", () => {
    const db = migratedDb();
    try {
      const store = createLiveStore(db);
      expect(store.getSpecState("thr_1", "m1#0")).toBeNull();
      store.saveSpecState("thr_1", "m1#0", { state: { $filter: "all" } });
      store.saveSpecState("thr_1", "m1#0", { sent: { f1: "Approve" } });
      expect(store.getSpecState("thr_1", "m1#0")).toMatchObject({ state: { $filter: "all" }, sent: { f1: "Approve" } });

      expect(() => store.saveSpecState("thr_1", "m1#0", { state: { blob: "x".repeat(MAX_SPEC_STATE_BYTES) } })).toThrow(/128 KB/);
      store.clearSpecState("thr_1", "m1#0");
      expect(store.getSpecState("thr_1", "m1#0")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("upserts thread pins in place and caps at 5 pins per thread", () => {
    const db = migratedDb();
    try {
      const store = createLiveStore(db);
      for (let i = 1; i <= MAX_PINS_PER_THREAD; i++) {
        store.upsertPin({ threadId: "thr_1", pinKey: `pin-${i}`, title: `Pin ${i}`, code: 'root = Text("hi")', pinnedBy: "user" });
      }
      const updated = store.upsertPin({ threadId: "thr_1", pinKey: "pin-1", title: "Pin 1 updated", code: 'root = Text("v2")', pinnedBy: "agent" });
      expect(updated.title).toBe("Pin 1 updated");
      expect(store.listPins("thr_1")).toHaveLength(MAX_PINS_PER_THREAD);
      expect(() => store.upsertPin({ threadId: "thr_1", pinKey: "pin-6", title: "Pin 6", code: 'root = Text("x")', pinnedBy: "user" })).toThrow(/At most 5/);
      expect(store.removePin("thr_1", "pin-1")).toBe(true);
      expect(store.listPins("thr_1")).toHaveLength(MAX_PINS_PER_THREAD - 1);
      expect(store.getPin("thr_1", "pin-2")?.title).toBe("Pin 2");
      expect(store.countPinsByThreads(["thr_1", "thr_empty"])).toEqual({ thr_1: MAX_PINS_PER_THREAD - 1 });
    } finally {
      db.close();
    }
  });
});

describe("live RPCs, KV tools, and page_pin", () => {
  it("runs KV tools through specTool and broadcasts kv realtime updates", async () => {
    const { harness } = pagesHost();
    try {
      const setRes = await harness.behavior.callRpc("specTool", {
        threadId: "thr_a",
        tool: "kv_set",
        args: { key: "status", scope: "project", value: { ok: true } },
      });
      expect(setRes).toMatchObject({ ok: true, data: { ok: true, key: "status", scope: "project" } });
      expect(harness.inspection.realtimeSignals.at(-1)).toEqual({
        channel: REALTIME_CHANNEL,
        payload: { kind: "kv", scope: "project", scopeId: "proj_test", key: "status" },
      });

      const getRes = await harness.behavior.callRpc("specTool", {
        threadId: "thr_a",
        tool: "kv_get",
        args: { key: "status", scope: "project" },
      });
      expect(getRes).toMatchObject({ ok: true, data: { found: true, value: { ok: true } } });

      const listRes = await harness.behavior.callRpc("specTool", {
        threadId: "thr_a",
        tool: "kv_list",
        args: { scope: "project" },
      });
      expect(listRes).toMatchObject({ ok: true, data: { scope: "project", total: 1 } });

      const delRes = await harness.behavior.callRpc("specTool", {
        threadId: "thr_a",
        tool: "kv_delete",
        args: { key: "status", scope: "project" },
      });
      expect(delRes).toMatchObject({ ok: true, data: { ok: true, deleted: true } });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("persists card state and manages pinned cards via RPC and page_pin", async () => {
    const { harness } = pagesHost();
    try {
      await harness.behavior.callRpc("saveSpecState", { threadId: "thr_a", fenceKey: "m1#0", state: { $tab: "b" } });
      expect(await harness.behavior.callRpc("getSpecState", { threadId: "thr_a", fenceKey: "m1#0" })).toMatchObject({ state: { $tab: "b" } });
      await harness.behavior.callRpc("clearSpecState", { threadId: "thr_a", fenceKey: "m1#0" });
      expect(await harness.behavior.callRpc("getSpecState", { threadId: "thr_a", fenceKey: "m1#0" })).toBeNull();

      const invalidPin = await harness.behavior.callAgentTool("page_pin", {
        action: "pin",
        pinKey: "board",
        title: "Bad board",
        code: 'root = UnknownComp("x")',
      }, { threadId: "thr_a", projectId: "proj_test" });
      expect(JSON.parse(String(invalidPin))).toMatchObject({ outcome: "invalid" });

      const pinned = await harness.behavior.callAgentTool("page_pin", {
        action: "pin",
        pinKey: "board",
        title: "Live board",
        code: 'root = Text("Ready")',
      }, { threadId: "thr_a", projectId: "proj_test" });
      expect(JSON.parse(String(pinned))).toMatchObject({ outcome: "pinned", pin: { pinKey: "board", pinnedBy: "agent" } });
      expect(harness.inspection.realtimeSignals.at(-1)).toEqual({
        channel: REALTIME_CHANNEL,
        payload: { kind: "pin", threadId: "thr_a", pinKey: "board" },
      });

      const rpcPins = await harness.behavior.callRpc("listPins", { threadId: "thr_a" });
      expect(rpcPins).toMatchObject({ pins: [{ pinKey: "board", title: "Live board" }] });

      await harness.behavior.callRpc("pinCard", { threadId: "thr_a", pinKey: "board-2", title: "Second", code: 'root = Text("Two")' });
      const agentList = await harness.behavior.callAgentTool("page_pin", { action: "list" }, { threadId: "thr_a", projectId: "proj_test" });
      expect(JSON.parse(String(agentList)).pins).toHaveLength(2);

      // Patch an existing card via mergeStatements while preserving untouched statements
      await harness.behavior.callAgentTool("page_pin", {
        action: "pin",
        pinKey: "patchable",
        title: "Patchable",
        code: 'hdr = Heading("Keep me")\nbody = Text("v1")\nroot = Stack([hdr, body])',
      }, { threadId: "thr_a", projectId: "proj_test" });
      const patched = await harness.behavior.callAgentTool("page_pin", {
        action: "patch",
        pinKey: "patchable",
        patch: 'body = Text("v2")',
      }, { threadId: "thr_a", projectId: "proj_test" });
      const patchedJson = JSON.parse(String(patched));
      expect(patchedJson).toMatchObject({ outcome: "patched", pin: { pinKey: "patchable", title: "Patchable" } });
      expect(patchedJson.pin.code).toContain('Heading("Keep me")');
      expect(patchedJson.pin.code).toContain('Text("v2")');
      expect(patchedJson.pin.code).not.toContain('Text("v1")');

      const missingPatch = await harness.behavior.callAgentTool("page_pin", {
        action: "patch",
        pinKey: "missing-key",
        patch: 'root = Text("nope")',
      }, { threadId: "thr_a", projectId: "proj_test" });
      expect(JSON.parse(String(missingPatch))).toMatchObject({ outcome: "invalid" });

      await harness.behavior.callAgentTool("page_pin", { action: "unpin", pinKey: "patchable" }, { threadId: "thr_a", projectId: "proj_test" });

      await harness.behavior.callRpc("unpinCard", { threadId: "thr_a", pinKey: "board-2" });
      const afterUnpin = await harness.behavior.callAgentTool("page_pin", { action: "unpin", pinKey: "board" }, { threadId: "thr_a", projectId: "proj_test" });
      expect(JSON.parse(String(afterUnpin))).toEqual({ ok: true, removed: true });
      expect(await harness.behavior.callRpc("listPins", { threadId: "thr_a" })).toEqual({ pins: [] });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("pins, lists, and unpins cards via bb pages pin/pins/unpin CLI commands", async () => {
    const { harness, files } = pagesHost();
    try {
      const ctx = { threadId: "thr_a", projectId: "proj_test", cwd: WORKSPACE };
      files.set(`${WORKSPACE}/board.openui`, 'root = Text("Live CLI pin")');
      files.set(`${WORKSPACE}/bad.openui`, 'root = UnknownComp("x")');

      const bad = await harness.behavior.runCli(["pin", "bad.openui", "--key", "bad", "--title", "Bad"], ctx);
      expect(bad.exitCode).not.toBe(0);
      expect(bad.stderr).toMatch(/UnknownComp/u);

      const pinned = await harness.behavior.runCli(["pin", "board.openui", "--key", "cli-board", "--title", "CLI Board", "--json"], ctx);
      expect(pinned.exitCode).toBe(0);
      expect(JSON.parse(pinned.stdout ?? "")).toMatchObject({
        threadId: "thr_a",
        pinKey: "cli-board",
        title: "CLI Board",
        pinnedBy: "agent",
      });
      expect(harness.inspection.realtimeSignals.at(-1)).toEqual({
        channel: REALTIME_CHANNEL,
        payload: { kind: "pin", threadId: "thr_a", pinKey: "cli-board" },
      });

      const listed = await harness.behavior.runCli(["pins", "--json"], ctx);
      expect(listed.exitCode).toBe(0);
      expect(JSON.parse(listed.stdout ?? "")).toMatchObject({
        pins: [{ pinKey: "cli-board", title: "CLI Board" }],
      });

      const unpinned = await harness.behavior.runCli(["unpin", "cli-board", "--json"], ctx);
      expect(unpinned.exitCode).toBe(0);
      expect(JSON.parse(unpinned.stdout ?? "")).toEqual({ ok: true, removed: true });
      expect(harness.inspection.realtimeSignals.at(-1)).toEqual({
        channel: REALTIME_CHANNEL,
        payload: { kind: "pin", threadId: "thr_a", pinKey: "cli-board" },
      });

      const empty = await harness.behavior.runCli(["pins"], ctx);
      expect(empty.exitCode).toBe(0);
      expect(empty.stdout).toBe("No pinned cards.");
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
