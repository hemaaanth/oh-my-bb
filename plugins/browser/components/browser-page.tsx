import { useEffect, useRef, useState, type DragEvent, type PointerEvent, type WheelEvent } from "react";
import { Button } from "./ui/button";
import type { ViewerAction } from "../src/viewer-contract";
import type { Drop, DropProgress } from "./browser-stream";

export type Frame = {
  data: string; document: string; width: number; height: number; pointerButtons?: boolean;
  current: string; tabs: { id: string; title: string; url: string; }[];
  dialog?: { message: string; type: string; defaultPrompt?: string; };
};
export type Send = (action: ViewerAction) => void;
const source = (frame: Frame) => "data:image/jpeg;base64," + frame.data;

const hover = (action: ViewerAction) => action.type === "pointer" && action.event === "move" && action.buttons === 0;

// One request at a time. Input interrupts polling and is never replayed.
export function usePage(token?: string) {
  const [frame, setFrame] = useState<Frame>(), [error, setError] = useState("");
  const send = useRef<Send>(() => { });
  const drain = useRef<() => Promise<void>>(async () => { });
  useEffect(() => {
    setFrame(undefined); setError("");
    if (!token) return;
    const key = token, controller = new AbortController(), queue: ViewerAction[] = [];
    let timer = 0, lastFrame = 0, moved = false, busy = false, misses = 0, flushing: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    drain.current = () => {
      window.clearTimeout(timer);
      if (!busy && !queue.length) return Promise.resolve();
      flushing ??= Promise.withResolvers<void>();
      return flushing.promise;
    };
    async function pump() {
      if (busy || controller.signal.aborted) return;
      busy = true;
      const started = performance.now();
      // Keep drawing during a long drag. Never delay a queued press or release for a frame.
      const moving = queue.length === 1 && queue[0].type === "pointer" && queue[0].event === "move";
      const action: ViewerAction = moving && moved && !flushing && started - lastFrame >= 200 ? { type: "frame" } : queue.shift() ?? { type: "frame" };
      moved = action.type === "pointer" && action.event === "move";
      if (action.type === "frame") lastFrame = started;
      try {
        const response = await fetch("/api/v1/plugins/browser/http/viewer-control", {
          method: "POST", headers: { "content-type": "application/json", "x-bb-browser-grant": key },
          body: JSON.stringify(action), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(32_000)]), cache: "no-store", redirect: "error"
        });
        if (!response.ok) throw Error();
        if (action.type === "frame") {
          const value: Frame = await response.json();
          if (!value.current || !value.tabs?.some(tab => tab.id === value.current) ||
            !value.dialog && (!value.document || !value.data || !(value.width > 0) || !(value.height > 0))) throw Error();
          if (!value.dialog) {
            const image = new Image();
            image.src = source(value);
            await image.decode?.();
          }
          if (!controller.signal.aborted) setFrame(value);
          misses = 0;
        }
      } catch {
        if (controller.signal.aborted) return;
        // Redirects can invalidate a frame or hover. Refresh without replaying the
        // old path. A queued press, release or keystroke must never cross a redirect.
        if ((action.type === "frame" || hover(action)) && queue.every(hover) && ++misses <= 2) {
          queue.length = 0;
        } else {
          queue.length = 0; setFrame(undefined);
          controller.abort();
          flushing?.reject(Error("Input interrupted"));
          setError(action.type === "frame" ? "Can’t reach this page." : "Input stopped. Check the page before trying again.");
          return;
        }
      } finally { busy = false; }
      if (flushing && !queue.length) { flushing.resolve(); return; }
      if (!controller.signal.aborted) timer = window.setTimeout(pump, queue.length || action.type !== "frame" ? 0 : Math.max(0, 100 - (performance.now() - started)));
    }
    send.current = action => {
      if (flushing || controller.signal.aborted) return;
      if (action.type === "text" && action.text.length > 4096) {
        controller.abort(); window.clearTimeout(timer); queue.length = 0; setFrame(undefined);
        setError("Paste up to 4,096 characters at a time."); return;
      }
      const last = queue.at(-1);
      if (last?.type === "text" && action.type === "text" && last.document === action.document && last.current === action.current && last.text.length + action.text.length <= 4096) last.text += action.text;
      else if (last?.type === "pointer" && last.event === "move" && action.type === "pointer" && action.event === "move" &&
        last.document === action.document && last.current === action.current && last.buttons === action.buttons && last.modifiers === action.modifiers) {
        // One host command for the path sampled while the previous request was in flight.
        // Bound a slow connection without losing the start or the latest position.
        if (action.buttons !== undefined) {
          const trail = last.trail ?? [];
          trail.push({ x: last.x, y: last.y });
          action.trail = trail.length > 63 ? trail.filter((_, i) => i % 2 === 0) : trail;
        }
        queue[queue.length - 1] = action;
      }
      else if (last?.type === "scroll" && action.type === "scroll" && last.document === action.document && last.current === action.current) last.deltaY = Math.max(-1000, Math.min(1000, last.deltaY + action.deltaY));
      else queue.push(action);
      window.clearTimeout(timer); void pump();
    };
    void pump();
    return () => { controller.abort(); flushing?.reject(Error("Viewer closed")); window.clearTimeout(timer); queue.length = 0; send.current = () => { }; drain.current = async () => { }; };
  }, [token]);
  return { frame, error, flush: () => drain.current(), send: (action: ViewerAction) => send.current(action) };
}

export function PageSurface({ frame, send, control, drop, progress }: { frame: Frame; send: Send; control: boolean; drop?: Drop; progress?: DropProgress; }) {
  const keyboard = useRef<HTMLTextAreaElement>(null), prompt = useRef<HTMLInputElement>(null), picture = useRef<HTMLImageElement>(null);
  const [dragging, setDragging] = useState(false), [notice, setNotice] = useState("");
  const touch = useRef<{ y: number; moved: boolean; } | undefined>(undefined);
  const click = useRef<{ button: "left" | "middle" | "right"; time: number; x: number; y: number; count: number; document: string; } | undefined>(undefined);
  const page = { current: frame.current, document: frame.document };
  const text = (text: string) => { if (text && control) send({ type: "text", ...page, text }); };
  function point(e: { clientX: number; clientY: number; }) {
    const rect = picture.current!.getBoundingClientRect();
    const scale = (value: number, limit: number, size: number) => Math.min(limit - 1, Math.max(0, value * limit / size));
    return { x: scale(e.clientX - rect.left, frame.width, rect.width), y: scale(e.clientY - rect.top, frame.height, rect.height) };
  }
  function pointer(e: PointerEvent<HTMLImageElement>, event: "down" | "up" | "move" | "cancel") {
    if (!control || !e.isPrimary || (e.buttons & ~7) !== 0) return;
    if (event === "down") e.currentTarget.setPointerCapture?.(e.pointerId);
    if (e.pointerType === "touch") {
      if (event === "down") { touch.current = { y: e.clientY, moved: false }; return; }
      const start = touch.current;
      if (!start) return;
      if (event !== "move") touch.current = undefined;
      if (event === "cancel") return;
      const dy = start.y - e.clientY;
      if (Math.abs(dy) > 5 || start.moved) {
        start.moved = true; start.y = e.clientY;
        const deltaY = dy * frame.height / e.currentTarget.getBoundingClientRect().height;
        if (dy) send({ type: "scroll", ...page, ...point(e), deltaY: Math.max(-1000, Math.min(1000, deltaY)) });
      } else if (event === "up") {
        keyboard.current?.focus({ preventScroll: true });
        send({ type: "pointer", event: "tap", ...page, ...point(e) });
      }
      return;
    }
    // Old relay extensions and sandbox runtimes treat every move as a left drag.
    if (!frame.pointerButtons) {
      if (event === "move" ? e.buttons !== 1 : event !== "cancel" && e.button !== 0) return;
      if (event === "down") keyboard.current?.focus({ preventScroll: true });
      return send({ type: "pointer", event: event === "cancel" ? "up" : event, ...page, ...point(e) });
    }
    const modifiers = +e.altKey | (+e.ctrlKey << 1) | (+e.metaKey << 2) | (+e.shiftKey << 3);
    const sample = { type: "pointer" as const, ...page, ...point(e), buttons: e.buttons, modifiers };
    if (event === "move") return send({ ...sample, event });
    const last = click.current;
    const button = event === "cancel" ? last?.button : (["left", "middle", "right"] as const)[e.button];
    if (!button) return;
    if (event === "down") {
      keyboard.current?.focus({ preventScroll: true });
      const repeat = last && last.document === page.document && last.button === button && e.timeStamp - last.time < 500 &&
        Math.hypot(e.clientX - last.x, e.clientY - last.y) <= 4;
      click.current = { button, time: e.timeStamp, x: e.clientX, y: e.clientY, count: repeat ? Math.min(3, last.count + 1) : 1, document: page.document };
    }
    send({ ...sample, event: event === "down" ? "down" : "up", button, clickCount: click.current?.count ?? 1 });
    if (event === "cancel") click.current = undefined;
  }
  const files = (e: DragEvent) => control && !!drop && !progress && e.dataTransfer.types.includes("Files");
  async function dropFiles(e: DragEvent<HTMLDivElement>) {
    e.preventDefault(); setDragging(false);
    if (!files(e)) return;
    const rect = picture.current!.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;
    // Folders arrive as empty files. Refuse them instead of dropping nothing.
    if ([...e.dataTransfer.items].some(item => item.kind === "file" && item.webkitGetAsEntry?.()?.isDirectory)) return setNotice("Drop files, not folders.");
    setNotice("");
    try { await drop!([...e.dataTransfer.files], { ...page, ...point(e) }); }
    catch (error) { setNotice(error instanceof Error ? error.message : "Drop failed."); }
  }
  if (frame.dialog) return <div className="m-auto max-w-sm space-y-3 p-5 text-sm">
    <p className="break-words">{frame.dialog.message}</p>
    {frame.dialog.type === "prompt" && <input aria-label="Page prompt" className="w-full rounded-md border border-border bg-transparent p-2" ref={prompt} defaultValue={frame.dialog.defaultPrompt} disabled={!control} />}
    {control && <div className="flex gap-2">{[true, false].map(accept => <Button key={String(accept)} size="sm" variant={accept ? "default" : "ghost"}
      onClick={() => send({ type: "dialog", current: page.current, accept, promptText: prompt.current?.value })}>{accept ? "Accept" : "Dismiss"}</Button>)}</div>}
  </div>;
  return <div className="relative flex h-full min-h-0 items-center justify-center overflow-hidden bg-muted/30 has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring"
    onDragEnter={e => { if (files(e)) { e.preventDefault(); setDragging(true); setNotice(""); } }}
    onDragOver={e => { if (files(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={dropFiles}>
    <img ref={picture} src={source(frame)} alt="Browser page" draggable={false}
      className="block max-h-full max-w-full select-none" style={{ touchAction: control ? "none" : "auto", aspectRatio: frame.width + "/" + frame.height, width: "auto", height: "auto" }}
      onPointerDown={e => pointer(e, "down")} onPointerUp={e => pointer(e, "up")} onPointerCancel={e => pointer(e, "cancel")} onPointerMove={e => pointer(e, "move")}
      // The mousedown default moves focus off the keyboard that pointerdown just focused.
      onMouseDown={e => { if (control) e.preventDefault(); }}
      onContextMenu={e => { if (control) e.preventDefault(); }} onAuxClick={e => { if (control) e.preventDefault(); }}
      onWheel={e => { if (control) send({ type: "scroll", ...page, ...point(e), deltaY: Math.max(-1000, Math.min(1000, e.deltaY)) }); }} />
    {control && <textarea ref={keyboard} aria-label="Browser keyboard" aria-description="Press Escape to leave the browser page." className="sr-only" autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false}
      onInput={e => { if (!(e.nativeEvent as InputEvent).isComposing) { text(e.currentTarget.value); e.currentTarget.value = ""; } }}
      onPaste={e => { e.preventDefault(); text(e.clipboardData.getData("text/plain")); }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing || ["Meta", "Control", "Shift", "Alt", "Process", "Unidentified"].includes(e.key)) return;
        if (e.key === "Escape") { e.currentTarget.blur(); return; }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") return;
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) return;
        e.preventDefault();
        send({ type: "key", ...page, key: e.key, modifiers: (["Control", "Shift", "Meta", "Alt"] as const).filter(k => e.getModifierState(k)) });
      }} />}
    {(dragging || progress || notice) && <div role={notice ? "alert" : "status"} className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
      <span className="rounded-md bg-background/90 px-3 py-1.5 text-xs text-foreground shadow-sm">
        {progress ? `Uploading ${progress.total ? Math.floor(progress.done * 100 / progress.total) : 100}%` : dragging ? "Drop files on the page" : notice}
      </span>
    </div>}
  </div>;
}
