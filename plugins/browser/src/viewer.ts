import { randomBytes, createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { viewerAction, browserViewerHostContract, browserViewerSignals, type ViewerAction } from "./viewer-contract.js";
import { viewerOrigins, type ConnectStatus } from "./viewer-origins.js";

export type RelayViewer = (threadId: string, action: ViewerAction) => Promise<unknown>;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), seq = z.number().int().min(0).max(2 ** 31);
export const DROP_CHUNK_BYTES = 256 * 1024;
// Panel messages on the viewer socket. Frames and dialogs never arrive here.
const streamMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), token: z.string().max(256) }).strict(),
  z.object({ type: z.literal("ack") }).strict(),
  z.object({ type: z.literal("resize"), width: z.number().int().min(64).max(7680), height: z.number().int().min(64).max(4320) }).strict(),
  z.object({ type: z.literal("input"), seq, action: viewerAction }).strict(),
  z.object({
    type: z.literal("drop-start"), seq, id, current: id, document: id,
    x: z.number().min(0).max(16384), y: z.number().min(0).max(16384),
    files: z.array(z.object({ name: z.string().max(255), size: z.number().int().min(0).max(100 * 1024 * 1024) }).strict()).min(1).max(16),
  }).strict(),
  z.object({ type: z.literal("drop-chunk"), seq, id, file: z.number().int().min(0).max(15), data: z.string().max(Math.ceil(DROP_CHUNK_BYTES / 3) * 4) }).strict(),
  z.object({ type: z.literal("drop-end"), seq, id }).strict(),
  z.object({ type: z.literal("drop-cancel"), seq, id }).strict(),
]);
type Socket = { send(data: string): void; close(code?: number, reason?: string): void; };

// Grants live in the visible panel only. Never place them in a URL or the chat.
export function registerViewer(bb: BbPluginApi, connect?: ConnectStatus) {
  const client = bb.hosts.experimental_client({ contract: browserViewerHostContract, experimental_signals: browserViewerSignals });
  const grants = new Map<string, {
    threadId: string; hostId: string; expires: number; origins: string[];
    readOnly: boolean; relay?: RelayViewer; pending?: Promise<unknown>; writing?: boolean; streams: Set<() => void>;
  }>();
  const streams = new Map<string, { hostId: string; deliver(line: string): void; }>();
  const hash = (token: string) => createHash("sha256").update(token).digest("hex");
  const revoke = async (threadId: string) => {
    for (const [key, grant] of grants) if (grant.threadId === threadId) {
      grants.delete(key);
      for (const stop of grant.streams) stop();
      // A failed screenshot cannot write. A failed input may already have run.
      if (grant.writing) await grant.pending;
      else await grant.pending?.catch(() => { });
    }
  };
  const issue = async (threadId: string, hostId: string, readOnly: boolean, relay?: RelayViewer) => {
    const origins = await viewerOrigins(bb, connect);
    await revoke(threadId);
    const token = randomBytes(32).toString("base64url"), expires = Date.now() + 15 * 60_000;
    grants.set(hash(token), { threadId, hostId, expires, origins, readOnly, relay, streams: new Set() });
    return { token, expires, stream: !relay };
  };
  bb.onDispose(() => { for (const grant of grants.values()) for (const stop of grant.streams) stop(); grants.clear(); });
  bb.onDispose(client.experimental_onSignal("viewerStream", ({ hostId, payload }) => {
    const stream = streams.get(payload.streamId);
    if (stream?.hostId === hostId) stream.deliver(payload.line);
  }));
  bb.http.route("POST", "/viewer-control", async c => {
    c.header("Cache-Control", "no-store");
    const key = hash(c.req.header("x-bb-browser-grant") ?? "");
    const grant = grants.get(key);
    if (!grant || grant.expires <= Date.now() || !grant.origins.includes(c.req.header("origin") ?? "") ||
      c.req.header("content-type") !== "application/json") return c.json({ error: "Viewer expired" }, 403);
    const reader = c.req.raw.body?.getReader(), chunks: Buffer[] = [];
    let size = 0;
    if (reader) for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > 32768) { await reader.cancel(); return c.json({ error: "Input too large" }, 413); }
      chunks.push(Buffer.from(value));
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return c.json({ error: "Invalid input" }, 400); }
    const action = viewerAction.safeParse(body);
    if (!action.success) return c.json({ error: "Invalid input" }, 400);
    if (grants.get(key) !== grant || grant.expires <= Date.now() || (grant.readOnly && action.data.type !== "frame"))
      return c.json({ error: "No control of this page" }, 403);
    if (grant.pending) return c.json({ error: "Viewer input busy" }, 409);
    const { threadId, hostId } = grant;
    try {
      grant.writing = action.data.type !== "frame";
      grant.pending = grant.relay ? grant.relay(threadId, action.data) :
        client.call("browserViewerControl", { threadId, action: action.data }, { hostId, timeoutMs: 30_000 }).then(result => {
          if (!result.ok) throw Error("Session unavailable");
          return action.data.type === "frame" ? JSON.parse(result.data) : null;
        });
      const result = await grant.pending;
      if (grants.get(key) !== grant || grant.expires <= Date.now()) return c.json({ error: "Viewer expired" }, 403);
      return c.json(action.data.type === "frame" ? result as object : { ok: true });
    } catch { return c.json({ error: "Page unavailable" }, 503); }
    finally { grant.pending = undefined; grant.writing = false; }
  });
  // A live screencast for one grant. The first message carries the token.
  bb.http.experimental_websocket("/viewer-stream", ({ headers }) => {
    const origin = headers.get("origin") ?? "";
    let stop: (() => void) | undefined, opened = false;
    const fail = (socket: Socket, reason: string) => {
      try { socket.send(JSON.stringify({ type: "closed", reason })); socket.close(1000, "closed"); } catch { }
    };
    let onMessage = (socket: Socket, raw: string) => {
      const message = streamMessage.safeParse(JSON.parse(raw));
      if (opened || !message.success || message.data.type !== "hello") return fail(socket, "Viewer expired");
      opened = true;
      const key = hash(message.data.token), grant = grants.get(key);
      if (!grant || grant.expires <= Date.now() || !grant.origins.includes(origin)) return fail(socket, "Viewer expired");
      if (grant.relay) return fail(socket, "Live stream unavailable");
      const { threadId, hostId, readOnly } = grant;
      const streamId = randomBytes(16).toString("base64url"), controller = new AbortController();
      // Send the newest frame only while the panel still draws older ones.
      let unacked = 0, waiting: string | undefined, closed = false;
      const queue: string[] = [];
      let sending = false;
      const finish = (reason: string) => {
        if (closed) return; closed = true;
        streams.delete(streamId); if (stop) grant.streams.delete(stop); controller.abort();
        clearTimeout(expiry);
        fail(socket, reason);
      };
      stop = () => finish("Viewer expired");
      const expiry = setTimeout(stop, Math.max(0, grant.expires - Date.now()));
      grant.streams.add(stop);
      streams.set(streamId, {
        hostId, deliver: line => {
          if (closed) return;
          if (!line.startsWith('{"type":"frame"')) return socket.send(line);
          if (unacked >= 2) { waiting = line; return; }
          unacked++; socket.send(line);
        },
      });
      // One host call at a time keeps input in order. Lines that wait are sent together.
      const pump = async () => {
        if (sending || !queue.length || closed) return;
        sending = true;
        const lines = queue.splice(0, 64);
        try {
          const result = await client.call("browserViewerStreamInput", { streamId, lines }, { hostId, timeoutMs: 30_000 });
          if (!result.ok) finish("Page unavailable");
        } catch { finish("Page unavailable"); }
        sending = false;
        void pump();
      };
      onMessage = (_socket, raw) => {
        let parsed;
        try { parsed = streamMessage.safeParse(JSON.parse(raw)); } catch { return finish("Invalid input"); }
        if (!parsed.success || closed) return finish("Invalid input");
        const value = parsed.data;
        if (grants.get(key) !== grant || grant.expires <= Date.now()) return finish("Viewer expired");
        if (value.type === "hello") return finish("Invalid input");
        if (value.type === "ack") {
          unacked = Math.max(0, unacked - 1);
          if (waiting && unacked < 2) { const line = waiting; waiting = undefined; unacked++; socket.send(line); }
          return;
        }
        if (value.type !== "resize" && readOnly) return finish("No control of this page");
        if (value.type === "input" && (value.action.type === "frame" || value.action.type === "dialog")) return finish("Invalid input");
        queue.push(JSON.stringify(value));
        void pump();
      };
      client.call("browserViewerStream", { threadId, streamId }, { hostId, signal: controller.signal, timeoutMs: 16 * 60_000 })
        .then(() => finish("Viewer stream ended"), () => finish("Live stream unavailable"));
    };
    return {
      onMessage: (socket, data) => {
        if (typeof data !== "string") return fail(socket, "Invalid input");
        try { onMessage(socket, data); } catch { fail(socket, "Invalid input"); }
      },
      onClose: () => stop?.(),
      onError: () => stop?.(),
    };
  });
  return { issue, revoke };
}
