import type { AndoRealtimeStatus } from "../contract.js";
import { openRealtimeConnection, type FetchLike } from "./ando-client.js";
import type { AndoStore } from "./store.js";

export interface AndoRealtimeEventEnvelope {
  id: string;
  type: "message.created" | "message.updated" | "message.reaction.created" | string;
  workspace_id?: string;
  created_at?: string;
  related?: {
    conversation_id?: string | null;
    message_id?: string | null;
    thread_root_message_id?: string | null;
    call_id?: string | null;
  };
  data?: {
    object?: Record<string, unknown>;
  };
}

export interface AndoRealtimeDeliveryContext {
  delivery?: string;
  delivery_reason?: string;
  wake_reason?: string;
}

export interface AndoRealtimeEventInput {
  envelopeId: string;
  payload: AndoRealtimeEventEnvelope;
  deliveryContext: AndoRealtimeDeliveryContext;
}

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (ev: { code?: number; reason?: string }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

export type WebSocketFactory = (url: string, protocol: string) => WebSocketLike;

const WS_OPEN = 1;
const HANDLER_TIMEOUT_MS = 15_000;

export class AndoRealtimeRunner {
  private status: AndoRealtimeStatus;
  private activeAbort: AbortController | null = null;
  private wakeWaiter: (() => void) | null = null;
  private authBlocked = false;

  constructor(
    private readonly options: {
      store: AndoStore;
      getConfig: () => Promise<{ apiKey: string | null; apiBaseUrl: string; enabled: boolean }>;
      onEvent: (event: AndoRealtimeEventInput, signal: AbortSignal) => Promise<void>;
      onStatusChange?: (status: AndoRealtimeStatus) => void;
      log: {
        info(msg: string): void;
        warn(msg: string): void;
        error(msg: string): void;
      };
      fetchImpl?: FetchLike;
      webSocketFactory?: WebSocketFactory;
    },
  ) {
    this.status = {
      state: "stopped",
      connectionId: null,
      effectiveWakePolicy: null,
      connectedSince: null,
      lastEventAt: null,
      lastError: null,
      hasCursor: Boolean(options.store.getRealtimeCursor()),
    };
  }

  getStatus(): AndoRealtimeStatus {
    return {
      ...this.status,
      hasCursor: Boolean(this.options.store.getRealtimeCursor()),
    };
  }

  private setStatus(patch: Partial<AndoRealtimeStatus>): void {
    this.status = {
      ...this.status,
      ...patch,
      hasCursor: Boolean(this.options.store.getRealtimeCursor()),
    };
    this.options.onStatusChange?.(this.getStatus());
  }

  triggerReconnect(options?: { resetCursor?: boolean }): void {
    this.authBlocked = false;
    if (options?.resetCursor) {
      this.options.store.clearRealtimeCursor();
    }
    this.activeAbort?.abort();
    const wake = this.wakeWaiter;
    this.wakeWaiter = null;
    wake?.();
  }

  async run(serviceSignal: AbortSignal): Promise<void> {
    let attempt = 0;

    while (!serviceSignal.aborted) {
      const cfg = await this.options.getConfig();
      if (!cfg.apiKey) {
        this.setStatus({
          state: "needs-configuration",
          connectionId: null,
          connectedSince: null,
          lastError: null,
        });
        await this.waitUntilWoken(serviceSignal, 60_000);
        continue;
      }

      if (!cfg.enabled) {
        this.setStatus({
          state: "stopped",
          connectionId: null,
          connectedSince: null,
          lastError: null,
        });
        await this.waitUntilWoken(serviceSignal, 60_000);
        continue;
      }

      if (this.authBlocked) {
        await this.waitUntilWoken(serviceSignal, 60_000);
        continue;
      }

      let retryAfterMs = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
      const resumeCursor = this.options.store.getRealtimeCursor();

      this.setStatus({
        state: attempt === 0 ? "connecting" : "reconnecting",
        lastError: this.status.lastError,
      });

      const cycleAbort = new AbortController();
      this.activeAbort = cycleAbort;
      const combinedSignal = AbortSignal.any([serviceSignal, cycleAbort.signal]);

      let opened;
      try {
        opened = await openRealtimeConnection({
          apiKey: cfg.apiKey,
          apiBaseUrl: cfg.apiBaseUrl,
          resumeCursor,
          signal: combinedSignal,
          fetchImpl: this.options.fetchImpl,
        });
      } catch (err) {
        this.activeAbort = null;
        if (serviceSignal.aborted) break;
        if (cycleAbort.signal.aborted) {
          attempt = 0;
          continue;
        }
        const message = err instanceof Error ? err.message : String(err);
        this.options.log.warn(`Ando realtime connection open error: ${message}`);
        this.setStatus({ state: "reconnecting", lastError: message });
        attempt += 1;
        await this.waitUntilWoken(serviceSignal, retryAfterMs);
        continue;
      }

      if (opened.status === 401 || opened.status === 403) {
        this.activeAbort = null;
        this.authBlocked = true;
        const msg = `Authentication failed (${opened.status}): ${opened.errorMessage || opened.errorCode}`;
        this.options.log.error(`Ando realtime ${msg}`);
        this.setStatus({
          state: "error",
          connectionId: null,
          connectedSince: null,
          lastError: msg,
        });
        await this.waitUntilWoken(serviceSignal, 60_000);
        continue;
      }

      if (opened.status === 400 && resumeCursor) {
        this.activeAbort = null;
        if (
          opened.errorCode === "wake_policy_changed" ||
          opened.errorMessage.includes("without resume_from")
        ) {
          this.options.log.warn(
            "Ando realtime cursor rejected (wake_policy_changed/without resume_from); clearing cursor and reconnecting.",
          );
          this.options.store.clearRealtimeCursor();
          attempt = 0;
          continue;
        }
        const msg = `Rejected realtime request (400): ${opened.errorCode || opened.errorMessage}`;
        this.options.log.error(`Ando realtime ${msg}`);
        this.setStatus({ state: "error", lastError: msg });
        attempt += 1;
        await this.waitUntilWoken(serviceSignal, retryAfterMs);
        continue;
      }

      if (opened.status === 429 || opened.status >= 500 || !opened.ticket) {
        this.activeAbort = null;
        if (opened.retryAfterSeconds !== null) {
          retryAfterMs = opened.retryAfterSeconds * 1_000;
        }
        const msg = `Realtime open HTTP ${opened.status}: ${opened.errorMessage || opened.errorCode}`;
        this.options.log.warn(`Ando realtime ${msg}`);
        this.setStatus({ state: "reconnecting", lastError: msg });
        attempt += 1;
        await this.waitUntilWoken(serviceSignal, retryAfterMs);
        continue;
      }

      const ticket = opened.ticket;
      // Persist initial server floor cursor BEFORE connecting the WebSocket.
      this.options.store.saveRealtimeCursor(ticket.resumeCursor);
      this.setStatus({
        connectionId: ticket.connectionId,
        effectiveWakePolicy: ticket.effectiveWakePolicy,
      });

      const disconnectRetryMs = await this.runSocket(ticket.url, combinedSignal, () => {
        attempt = 0;
      });
      this.activeAbort = null;

      if (serviceSignal.aborted) break;
      if (cycleAbort.signal.aborted) {
        attempt = 0;
        continue;
      }

      if (disconnectRetryMs !== null) {
        retryAfterMs = disconnectRetryMs;
      }
      attempt += 1;
      this.setStatus({ state: "reconnecting", connectedSince: null });
      await this.waitUntilWoken(serviceSignal, retryAfterMs);
    }

    this.setStatus({ state: "stopped", connectedSince: null, connectionId: null });
  }

  private runSocket(
    url: string,
    signal: AbortSignal,
    onConnected: () => void,
  ): Promise<number | null> {
    const factory: WebSocketFactory =
      this.options.webSocketFactory ?? ((u, p) => new WebSocket(u, p) as unknown as WebSocketLike);

    return new Promise<number | null>((resolve) => {
      if (signal.aborted) {
        resolve(null);
        return;
      }

      let ws: WebSocketLike;
      try {
        ws = factory(url, "ando.realtime.v1");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.options.log.warn(`Failed to construct Ando WebSocket: ${msg}`);
        this.setStatus({ lastError: msg });
        resolve(null);
        return;
      }

      const connAbort = new AbortController();
      let eventQueue = Promise.resolve();
      let plannedRetryMs: number | null = null;
      let finished = false;

      const finish = () => {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", onSignalAbort);
        connAbort.abort();
        void Promise.race([eventQueue, delay(1_000)]).finally(() => resolve(plannedRetryMs));
      };

      const onSignalAbort = () => {
        try {
          ws.close(1000, "shutdown");
        } catch {
          // ignore close errors
        }
        finish();
      };
      signal.addEventListener("abort", onSignalAbort, { once: true });

      ws.addEventListener("open", () => {
        onConnected();
        this.options.log.info("Ando realtime connected.");
        this.setStatus({
          state: "connected",
          connectedSince: new Date().toISOString(),
          lastError: null,
        });
      });

      ws.addEventListener("message", ({ data }) => {
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(String(data)) as Record<string, unknown>;
        } catch {
          return;
        }

        const kind = frame.type;
        if (kind === "hello") {
          if (typeof frame.connection_id === "string") {
            this.setStatus({ connectionId: frame.connection_id });
          }
          return;
        }

        if (kind === "event" && typeof frame.envelope_id === "string" && frame.payload && typeof frame.payload === "object") {
          const envelopeId = frame.envelope_id;
          const payload = frame.payload as AndoRealtimeEventEnvelope;
          const deliveryContext =
            frame.delivery_context && typeof frame.delivery_context === "object"
              ? (frame.delivery_context as AndoRealtimeDeliveryContext)
              : {};

          eventQueue = eventQueue.then(async () => {
            if (connAbort.signal.aborted) return;
            try {
              const handlerSignal = AbortSignal.any([
                connAbort.signal,
                AbortSignal.timeout(HANDLER_TIMEOUT_MS),
              ]);
              await this.options.onEvent({ envelopeId, payload, deliveryContext }, handlerSignal);
              this.setStatus({ lastEventAt: new Date().toISOString() });
              if (ws.readyState === WS_OPEN && !connAbort.signal.aborted) {
                ws.send(JSON.stringify({ envelope_id: envelopeId }));
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              this.options.log.warn(`Ando realtime handler failed for ${envelopeId}: ${msg}`);
              if (ws.readyState === WS_OPEN && !connAbort.signal.aborted) {
                ws.send(
                  JSON.stringify({
                    envelope_id: envelopeId,
                    error: { code: "handler_failed", message: msg.slice(0, 256) },
                  }),
                );
              }
            }
          });
          return;
        }

        if (kind === "acknowledged" && typeof frame.resume_cursor === "string") {
          this.options.store.saveRealtimeCursor(frame.resume_cursor);
          this.setStatus({});
          return;
        }

        if (kind === "disconnect") {
          if (typeof frame.resume_cursor === "string") {
            this.options.store.saveRealtimeCursor(frame.resume_cursor);
          }
          if (typeof frame.retry_after_seconds === "number" && frame.retry_after_seconds >= 0) {
            plannedRetryMs = frame.retry_after_seconds * 1_000;
          }
          this.options.log.info(
            `Ando realtime disconnect notice: ${String(frame.reason ?? "unknown")}`,
          );
        }
      });

      ws.addEventListener("error", () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      });

      ws.addEventListener("close", () => {
        finish();
      });
    });
  }

  private waitUntilWoken(signal: AbortSignal, ms: number): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        if (this.wakeWaiter === done) this.wakeWaiter = null;
        resolve();
      };
      this.wakeWaiter = done;
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
