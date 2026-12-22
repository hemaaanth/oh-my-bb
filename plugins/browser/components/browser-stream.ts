import { useEffect, useMemo, useRef, useState } from "react";
import type { ViewerAction } from "../src/viewer-contract";
import type { Frame, Send } from "./browser-page";

export const DROP_FILES = 16, DROP_FILE_LIMIT = 100 * 1024 * 1024, DROP_CHUNK = 256 * 1024;
const hover = (action: ViewerAction) => action.type === "pointer" && action.event === "move" && action.buttons === 0;
const move = (action?: ViewerAction) => action?.type === "pointer" && action.event === "move";

// Put a newer move or scroll into an older one that has not been sent yet.
// A drag keeps the older point in its trail. A hover needs only the newest point.
export function mergeAction(older: ViewerAction, newer: ViewerAction) {
  if (older.type === "scroll" && newer.type === "scroll" && older.current === newer.current && older.document === newer.document) {
    older.deltaY = Math.max(-1000, Math.min(1000, older.deltaY + newer.deltaY));
    return true;
  }
  if (older.type !== "pointer" || newer.type !== "pointer" || !move(older) || !move(newer) || older.current !== newer.current ||
    older.document !== newer.document || older.buttons !== newer.buttons || older.modifiers !== newer.modifiers) return false;
  let trail = newer.buttons ? [...older.trail ?? [], { x: older.x, y: older.y }, ...newer.trail ?? []] : [];
  while (trail.length > 63) trail = trail.filter((_, i) => i % 2 === 0);
  Object.assign(older, newer);
  if (trail.length) older.trail = trail; else delete older.trail;
  return true;
}
type Result = { ok: boolean; error?: string; };
export type Drop = (files: File[], at: { x: number; y: number; current: string; document: string; }) => Promise<void>;
export type DropProgress = { done: number; total: number; } | undefined;

function base64(bytes: Uint8Array) {
  const native = (bytes as Uint8Array & { toBase64?: () => string; }).toBase64;
  if (native) return native.call(bytes);
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

// A live screencast over one socket. Input is never replayed. Clicks and keys go
// out at once. Moves and scrolls keep one in flight and merge the rest, because
// the screen can fire them faster than the page takes them.
// `failed` means the socket closed before the first frame; use polling instead.
export function useStream(token?: string) {
  const [frame, setFrame] = useState<Frame>(), [error, setError] = useState(""), [failed, setFailed] = useState(false);
  const [progress, setProgress] = useState<DropProgress>();
  const api = useRef<{ send: Send; flush(): Promise<void>; resize(width: number, height: number): void; drop: Drop; }>({
    send: () => { }, flush: async () => { }, resize: () => { }, drop: async () => { },
  });
  useEffect(() => {
    setFrame(undefined); setError(""); setFailed(false); setProgress(undefined);
    if (!token) return;
    const url = new URL("/api/v1/plugins/browser/http/viewer-stream", location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    const waiting = new Map<number, { action?: ViewerAction; done?: (result: Result) => void; }>();
    let seq = 0, closed = false, shown = false, dropping = false, image: Omit<Frame, "tabs" | "dialog"> | undefined, size = "";
    let meta: Pick<Frame, "tabs" | "dialog" | "current"> | undefined, idle: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let held: ViewerAction | undefined;
    const merging = (action?: ViewerAction) => move(action) || action?.type === "scroll";
    const moving = () => [...waiting.values()].some(entry => merging(entry.action));
    const post = (message: object) => { if (!closed && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
    const show = () => {
      if (closed || !meta || !meta.tabs.some(tab => tab.id === meta!.current)) return;
      if (meta.dialog) return setFrame({ data: "", document: image?.document ?? "", width: 1, height: 1, ...meta, dialog: meta.dialog });
      if (!image || image.current !== meta.current) return;
      shown = true;
      setFrame({ ...image, tabs: meta.tabs, current: meta.current });
    };
    const stop = (reason: string) => {
      if (closed) return;
      closed = true;
      for (const entry of waiting.values()) entry.done?.({ ok: false, error: reason });
      const lost = [...waiting.values()].some(entry => entry.action && !hover(entry.action)) || !!held && !hover(held);
      waiting.clear(); held = undefined; idle?.reject(Error(reason));
      try { socket.close(); } catch { }
      if (!shown) { setFailed(true); return; }
      setFrame(undefined);
      setError(lost ? "Input stopped. Check the page before trying again." : reason || "Can’t reach this page.");
    };
    const settle = () => { if (idle && !held && ![...waiting.values()].some(entry => entry.action)) { idle.resolve(); idle = undefined; } };
    const input = (action: ViewerAction) => request({ type: "input", action }, { action });
    const release = () => { if (held) { const action = held; held = undefined; input(action); } };
    const request = (message: object, entry: { action?: ViewerAction; done?: (result: Result) => void; }) => {
      const id = ++seq;
      waiting.set(id, entry);
      post({ ...message, seq: id });
    };
    socket.onopen = () => {
      post({ type: "hello", token });
      if (size) post(JSON.parse(size));
    };
    socket.onmessage = async event => {
      if (typeof event.data !== "string") return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === "closed") return stop(String(message.reason || ""));
      if (message.type === "meta") { meta = { tabs: message.tabs ?? [], current: message.current, dialog: message.dialog ?? undefined }; return show(); }
      if (message.type === "result") {
        const entry = waiting.get(message.seq);
        if (!entry) return;
        waiting.delete(message.seq);
        entry.done?.(message);
        // A press, release or keystroke that failed must never be followed blindly.
        if (!message.ok && entry.action && !hover(entry.action)) return stop("Input stopped. Check the page before trying again.");
        if (!moving()) release();
        return settle();
      }
      if (message.type !== "frame" || !message.data || !message.document || !(message.width > 0) || !(message.height > 0)) return;
      const next = { data: message.data, document: message.document, current: message.current, width: message.width, height: message.height, pointerButtons: true };
      const decoded = new Image();
      decoded.src = "data:image/jpeg;base64," + next.data;
      try { await decoded.decode?.(); } catch { }
      if (closed) return;
      image = next; show();
      post({ type: "ack" });
    };
    socket.onclose = () => stop("");
    socket.onerror = () => stop("");
    api.current = {
      send: action => {
        if (closed) return;
        if (action.type === "text" && action.text.length > 4096) return stop("Paste up to 4,096 characters at a time.");
        // Dialogs answer through the control route. The socket carries page input only.
        if (action.type === "dialog") {
          void fetch("/api/v1/plugins/browser/http/viewer-control", {
            method: "POST", headers: { "content-type": "application/json", "x-bb-browser-grant": token },
            body: JSON.stringify(action), cache: "no-store", redirect: "error",
          }).then(response => { if (!response.ok) throw Error(); }).catch(() => stop("Input stopped. Check the page before trying again."));
          return;
        }
        if (!merging(action)) { release(); return input(action); }
        if (held && mergeAction(held, action)) return;
        release();
        if (moving()) held = action;
        else input(action);
      },
      flush: () => {
        if (closed || !held && ![...waiting.values()].some(entry => entry.action)) return Promise.resolve();
        idle ??= Promise.withResolvers<void>();
        return idle.promise;
      },
      resize: (width, height) => {
        const next = JSON.stringify({ type: "resize", width: Math.max(64, Math.min(7680, Math.round(width))), height: Math.max(64, Math.min(4320, Math.round(height))) });
        if (next === size) return;
        size = next;
        if (socket.readyState === WebSocket.OPEN) post(JSON.parse(next));
      },
      // Files go to a private folder on the host and drop as real files on the page.
      drop: async (files, at) => {
        if (closed || dropping) throw Error("Wait for the current drop to finish.");
        if (!files.length || files.length > DROP_FILES || files.some(file => file.size > DROP_FILE_LIMIT)) throw Error("Drop up to 16 files of 100 MB each.");
        const call = (message: object) => new Promise<Result>(done => closed ? done({ ok: false }) : request(message, { done }));
        const check = (result: Result) => { if (!result.ok) throw Error(result.error || "Drop failed."); };
        const id = crypto.randomUUID().replaceAll("-", "");
        const total = files.reduce((sum, file) => sum + file.size, 0);
        let done = 0;
        dropping = true; setProgress({ done, total });
        try {
          check(await call({ type: "drop-start", id, ...at, files: files.map(file => ({ name: file.name.slice(-255), size: file.size })) }));
          for (const [index, file] of files.entries()) {
            // Keep a few chunks in flight. Each result means the host wrote it.
            const inflight: Promise<Result>[] = [];
            for (let offset = 0; offset < file.size; offset += DROP_CHUNK) {
              const bytes = new Uint8Array(await file.slice(offset, offset + DROP_CHUNK).arrayBuffer());
              inflight.push(call({ type: "drop-chunk", id, file: index, data: base64(bytes) }).then(result => {
                if (result.ok) { done += bytes.length; setProgress({ done, total }); }
                return result;
              }));
              if (inflight.length >= 4) check(await inflight.shift()!);
            }
            for (const pending of inflight) check(await pending);
          }
          check(await call({ type: "drop-end", id }));
        } catch (error) {
          request({ type: "drop-cancel", id }, {});
          throw error;
        } finally { dropping = false; setProgress(undefined); }
      },
    };
    return () => {
      closed = true; idle?.reject(Error("Viewer closed"));
      try { socket.close(); } catch { }
      api.current = { send: () => { }, flush: async () => { }, resize: () => { }, drop: async () => { } };
    };
  }, [token]);
  // Stable callbacks, so effects that use them do not restart on every frame.
  const calls = useMemo(() => ({
    send: (action: ViewerAction) => api.current.send(action),
    flush: () => api.current.flush(),
    resize: (width: number, height: number) => api.current.resize(width, height),
    drop: ((files, at) => api.current.drop(files, at)) as Drop,
  }), []);
  return { frame, error, failed, progress, ...calls };
}
