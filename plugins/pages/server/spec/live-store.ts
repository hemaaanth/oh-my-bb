import type Database from "better-sqlite3";
import {
  MAX_KV_KEYS_PER_SCOPE,
  MAX_KV_VALUE_BYTES,
  MAX_PINS_PER_THREAD,
  MAX_SPEC_STATE_BYTES,
  type PinnedCard,
  type SpecStateRecord,
} from "../../contract.js";
import { SpecError } from "./errors.js";

export type KvScope = "thread" | "project";

const KV_KEY = /^[A-Za-z0-9._:/-]{1,120}$/u;

type KvRow = { key: string; value_json: string; updated_at: string };
type SpecStateRow = { state_json: string | null; sent_json: string | null; updated_at: string };
type PinRow = {
  thread_id: string;
  pin_key: string;
  title: string;
  code: string;
  language: string;
  pinned_by: "user" | "agent";
  created_at: string;
  updated_at: string;
};

function validKvKey(raw: unknown): string {
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!KV_KEY.test(key) || key.includes("..")) {
    throw new SpecError("KV key must be 1–120 characters of letters, digits, ., _, :, /, or - (no '..').");
  }
  return key;
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function serializeJson(value: unknown, label: string): string {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value === undefined ? null : value);
  } catch {
    throw new SpecError(`${label} must be JSON-serializable.`);
  }
  if (typeof encoded !== "string") {
    throw new SpecError(`${label} must be JSON-serializable.`);
  }
  return encoded;
}

function toPin(row: PinRow): PinnedCard {
  return {
    threadId: row.thread_id,
    pinKey: row.pin_key,
    title: row.title,
    code: row.code,
    language: row.language === "openui" ? "openui" : "openui-lang",
    pinnedBy: row.pinned_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** SQLite persistence for shared KV state, synced card inputs, and thread-pinned cards. */
export function createLiveStore(db: Database.Database) {
  const selectKv = db.prepare<[KvScope, string, string], KvRow>(
    "SELECT key, value_json, updated_at FROM page_card_kv WHERE scope = ? AND scope_id = ? AND key = ?",
  );
  const selectKvAll = db.prepare<[KvScope, string], KvRow>(
    "SELECT key, value_json, updated_at FROM page_card_kv WHERE scope = ? AND scope_id = ? ORDER BY updated_at DESC",
  );
  const countKv = db.prepare<[KvScope, string], { n: number }>(
    "SELECT COUNT(*) AS n FROM page_card_kv WHERE scope = ? AND scope_id = ?",
  );
  const upsertKv = db.prepare<[KvScope, string, string, string, string]>(
    `INSERT INTO page_card_kv (scope, scope_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (scope, scope_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  );
  const removeKv = db.prepare<[KvScope, string, string]>(
    "DELETE FROM page_card_kv WHERE scope = ? AND scope_id = ? AND key = ?",
  );

  const selectSpecState = db.prepare<[string, string], SpecStateRow>(
    "SELECT state_json, sent_json, updated_at FROM page_spec_state WHERE thread_id = ? AND fence_key = ?",
  );
  const upsertSpecState = db.prepare<[string, string, string | null, string | null, string]>(
    `INSERT INTO page_spec_state (thread_id, fence_key, state_json, sent_json, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (thread_id, fence_key) DO UPDATE SET state_json = excluded.state_json, sent_json = excluded.sent_json, updated_at = excluded.updated_at`,
  );
  const deleteSpecState = db.prepare<[string, string]>(
    "DELETE FROM page_spec_state WHERE thread_id = ? AND fence_key = ?",
  );

  const selectPins = db.prepare<[string], PinRow>(
    "SELECT thread_id, pin_key, title, code, language, pinned_by, created_at, updated_at FROM page_pins WHERE thread_id = ? ORDER BY created_at ASC",
  );
  const selectPin = db.prepare<[string, string], PinRow>(
    "SELECT thread_id, pin_key, title, code, language, pinned_by, created_at, updated_at FROM page_pins WHERE thread_id = ? AND pin_key = ?",
  );
  const countPins = db.prepare<[string], { n: number }>(
    "SELECT COUNT(*) AS n FROM page_pins WHERE thread_id = ?",
  );
  const insertOrUpdatePin = db.prepare<[string, string, string, string, string, "user" | "agent", string, string]>(
    `INSERT INTO page_pins (thread_id, pin_key, title, code, language, pinned_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (thread_id, pin_key) DO UPDATE SET title = excluded.title, code = excluded.code, language = excluded.language, pinned_by = excluded.pinned_by, updated_at = excluded.updated_at`,
  );
  const deletePin = db.prepare<[string, string]>(
    "DELETE FROM page_pins WHERE thread_id = ? AND pin_key = ?",
  );

  return {
    kvGet(scope: KvScope, scopeId: string, rawKey: unknown) {
      const key = validKvKey(rawKey);
      const row = selectKv.get(scope, scopeId, key);
      if (!row) return { key, scope, found: false, value: null, updatedAt: null };
      return { key: row.key, scope, found: true, value: parseJson(row.value_json), updatedAt: row.updated_at };
    },

    kvList(scope: KvScope, scopeId: string, prefix?: string, limit = 50) {
      const cleanPrefix = typeof prefix === "string" ? prefix.trim() : "";
      const clampedLimit = Number.isFinite(limit) ? Math.max(1, Math.min(MAX_KV_KEYS_PER_SCOPE, Math.floor(limit))) : 50;
      const rows = selectKvAll.all(scope, scopeId);
      const matched = cleanPrefix ? rows.filter((row) => row.key.startsWith(cleanPrefix)) : rows;
      return {
        scope,
        items: matched.slice(0, clampedLimit).map((row) => ({
          key: row.key,
          value: parseJson(row.value_json),
          updatedAt: row.updated_at,
        })),
        total: matched.length,
      };
    },

    kvSet(scope: KvScope, scopeId: string, rawKey: unknown, value: unknown) {
      const key = validKvKey(rawKey);
      const json = serializeJson(value, "KV value");
      if (Buffer.byteLength(json, "utf8") > MAX_KV_VALUE_BYTES) {
        throw new SpecError(`KV value exceeds the ${MAX_KV_VALUE_BYTES / 1024} KB limit.`);
      }
      const existing = selectKv.get(scope, scopeId, key);
      if (!existing && (countKv.get(scope, scopeId)?.n ?? 0) >= MAX_KV_KEYS_PER_SCOPE) {
        throw new SpecError(`KV store is full (at most ${MAX_KV_KEYS_PER_SCOPE} keys per ${scope}).`);
      }
      const updatedAt = new Date().toISOString();
      upsertKv.run(scope, scopeId, key, json, updatedAt);
      return { ok: true as const, key, scope, updatedAt };
    },

    kvDelete(scope: KvScope, scopeId: string, rawKey: unknown) {
      const key = validKvKey(rawKey);
      const info = removeKv.run(scope, scopeId, key);
      return { ok: true as const, key, scope, deleted: info.changes > 0 };
    },

    getSpecState(threadId: string, fenceKey: string): SpecStateRecord | null {
      const row = selectSpecState.get(threadId, fenceKey);
      if (!row) return null;
      const parsedState = parseJson(row.state_json);
      const parsedSent = parseJson(row.sent_json);
      return {
        state: parsedState && typeof parsedState === "object" && !Array.isArray(parsedState) ? parsedState as Record<string, unknown> : null,
        sent: parsedSent && typeof parsedSent === "object" && !Array.isArray(parsedSent) ? parsedSent as Record<string, string> : null,
        updatedAt: row.updated_at,
      };
    },

    saveSpecState(threadId: string, fenceKey: string, patch: { state?: Record<string, unknown>; sent?: Record<string, string> }): { ok: true; updatedAt: string } {
      const existing = selectSpecState.get(threadId, fenceKey);
      const nextStateJson = patch.state !== undefined ? serializeJson(patch.state, "Card state") : (existing?.state_json ?? null);
      const nextSentJson = patch.sent !== undefined ? serializeJson(patch.sent, "Sent forms state") : (existing?.sent_json ?? null);
      const bytes = Buffer.byteLength(nextStateJson ?? "", "utf8") + Buffer.byteLength(nextSentJson ?? "", "utf8");
      if (bytes > MAX_SPEC_STATE_BYTES) {
        throw new SpecError(`Card state exceeds the ${MAX_SPEC_STATE_BYTES / 1024} KB limit.`);
      }
      const updatedAt = new Date().toISOString();
      upsertSpecState.run(threadId, fenceKey, nextStateJson, nextSentJson, updatedAt);
      return { ok: true, updatedAt };
    },

    clearSpecState(threadId: string, fenceKey: string): { ok: true } {
      deleteSpecState.run(threadId, fenceKey);
      return { ok: true };
    },

    listPins(threadId: string): PinnedCard[] {
      return selectPins.all(threadId).map(toPin);
    },

    getPin(threadId: string, pinKey: string): PinnedCard | null {
      const row = selectPin.get(threadId, pinKey);
      return row ? toPin(row) : null;
    },

    countPinsByThreads(threadIds: readonly string[]): Record<string, number> {
      const counts: Record<string, number> = {};
      const clean = [...new Set(threadIds.filter((id) => typeof id === "string" && id.length > 0))];
      for (let i = 0; i < clean.length; i += 200) {
        const batch = clean.slice(i, i + 200);
        const placeholders = batch.map(() => "?").join(", ");
        const rows = db
          .prepare<string[], { thread_id: string; n: number }>(
            `SELECT thread_id, COUNT(*) AS n FROM page_pins WHERE thread_id IN (${placeholders}) GROUP BY thread_id`,
          )
          .all(...batch);
        for (const row of rows) counts[row.thread_id] = row.n;
      }
      return counts;
    },

    upsertPin(input: { threadId: string; pinKey: string; title: string; code: string; language?: "openui-lang" | "openui"; pinnedBy: "user" | "agent" }): PinnedCard {
      const existing = selectPin.get(input.threadId, input.pinKey);
      if (!existing && (countPins.get(input.threadId)?.n ?? 0) >= MAX_PINS_PER_THREAD) {
        throw new SpecError(`At most ${MAX_PINS_PER_THREAD} cards can be pinned to one thread.`);
      }
      const now = new Date().toISOString();
      const createdAt = existing?.created_at ?? now;
      const language = input.language === "openui" ? "openui" : "openui-lang";
      insertOrUpdatePin.run(input.threadId, input.pinKey, input.title, input.code, language, input.pinnedBy, createdAt, now);
      return {
        threadId: input.threadId,
        pinKey: input.pinKey,
        title: input.title,
        code: input.code,
        language,
        pinnedBy: input.pinnedBy,
        createdAt,
        updatedAt: now,
      };
    },

    removePin(threadId: string, pinKey: string): boolean {
      return deletePin.run(threadId, pinKey).changes > 0;
    },
  };
}

export type LiveStore = ReturnType<typeof createLiveStore>;
