import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { AndoRealtimeRunner, type WebSocketLike } from "../server/realtime.js";
import { AndoStore, STORE_MIGRATIONS } from "../server/store.js";

function createStore(): AndoStore {
  const db = new Database(":memory:");
  for (const stmt of STORE_MIGRATIONS) db.exec(stmt);
  return new AndoStore(db);
}

class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  sent: string[] = [];
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  addEventListener(type: string, listener: (ev: any) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  emit(type: string, ev?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code: 1000 });
  }
}

test("realtime persists initial cursor, acks in order, updates cursor only on acknowledged frame, and stops on abort", async () => {
  const store = createStore();
  const sockets: FakeWebSocket[] = [];
  const handled: string[] = [];
  const abort = new AbortController();

  const runner = new AndoRealtimeRunner({
    store,
    getConfig: async () => ({
      apiKey: "ando_test_key",
      apiBaseUrl: "https://api.ando.test/v1",
      enabled: true,
    }),
    onEvent: async (event) => {
      handled.push(event.payload.id);
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          url: "wss://realtime.ando.test/ws?ticket=1",
          connection_id: "conn_1",
          resume_cursor: "cur_floor_1",
          effective_wake_policy: "mentions_and_direct_messages",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    webSocketFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      queueMicrotask(() => {
        ws.open();
        ws.emit("message", {
          data: JSON.stringify({
            type: "event",
            envelope_id: "env_1",
            cursor: "cur_UNSAFE_event_cursor",
            delivery_context: { delivery: "messages", delivery_reason: "message", wake_reason: "direct_message" },
            payload: { id: "evt_1", type: "message.created", data: { object: {} }, related: {} },
          }),
        });
      });
      return ws;
    },
  });

  const loopPromise = runner.run(abort.signal);

  // Wait until event is handled and ack is sent
  for (let i = 0; i < 40 && sockets[0]?.sent.length !== 1; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.deepEqual(handled, ["evt_1"]);
  assert.deepEqual(JSON.parse(sockets[0]!.sent[0]!), { envelope_id: "env_1" });
  // Cursor must still be floor cursor until server sends acknowledged frame.
  assert.equal(store.getRealtimeCursor(), "cur_floor_1");

  sockets[0]!.emit("message", {
    data: JSON.stringify({ type: "acknowledged", resume_cursor: "cur_acked_2" }),
  });
  assert.equal(store.getRealtimeCursor(), "cur_acked_2");
  assert.equal(runner.getStatus().state, "connected");

  abort.abort();
  await loopPromise;
  assert.equal(runner.getStatus().state, "stopped");
});

test("realtime clears cursor on 400 wake_policy_changed and retries without resume_from", async () => {
  const store = createStore();
  store.saveRealtimeCursor("stale_cursor");
  const requestBodies: Array<Record<string, unknown>> = [];
  const abort = new AbortController();

  const runner = new AndoRealtimeRunner({
    store,
    getConfig: async () => ({
      apiKey: "ando_test_key",
      apiBaseUrl: "https://api.ando.test/v1",
      enabled: true,
    }),
    onEvent: async () => {},
    log: { info: () => {}, warn: () => {}, error: () => {} },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requestBodies.push(body);
      if (requestBodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { code: "wake_policy_changed", message: "Reconnect without resume_from" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          url: "wss://realtime.ando.test/ws?ticket=2",
          connection_id: "conn_2",
          resume_cursor: "cur_fresh_2",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
    webSocketFactory: () => {
      const ws = new FakeWebSocket();
      queueMicrotask(() => {
        ws.open();
        abort.abort();
      });
      return ws;
    },
  });

  await runner.run(abort.signal);

  assert.equal(requestBodies.length, 2);
  assert.deepEqual(requestBodies[0]!.resume_from, { cursor: "stale_cursor" });
  assert.equal(requestBodies[1]!.resume_from, undefined);
  assert.equal(store.getRealtimeCursor(), "cur_fresh_2");
});
