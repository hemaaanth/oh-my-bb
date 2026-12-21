import { useEffect, useRef, useState, type PointerEvent, type WheelEvent } from "react";
import { Button } from "./ui/button";
import type { ViewerAction } from "../src/viewer-contract";

type Frame = {
  data: string; document: string; width: number; height: number;
  current: string; tabs: { id: string; title: string; url: string; }[];
  dialog?: { message: string; type: string; defaultPrompt?: string; };
};
export type Send = (action: ViewerAction) => void;
const source = (frame: Frame) => "data:image/jpeg;base64," + frame.data;

// One request at a time. Input interrupts polling and is never replayed.
export function usePage(token?: string) {
  const [frame, setFrame] = useState<Frame>(), [error, setError] = useState("");
  const send = useRef<Send>(() => { });
  const drain = useRef<() => Promise<void>>(async () => { });
  useEffect(() => {
    setFrame(undefined); setError("");
    if (!token) return;
    const key = token, controller = new AbortController(), queue: ViewerAction[] = [];
    let timer = 0, busy = false, misses = 0, flushing: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    drain.current = () => {
      window.clearTimeout(timer);
      if (!busy && !queue.length) return Promise.resolve();
      flushing ??= Promise.withResolvers<void>();
      return flushing.promise;
    };
    async function pump() {
      if (busy || controller.signal.aborted) return;
      busy = true;
      const action = queue.shift() ?? { type: "frame" };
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
        if (action.type !== "frame" || queue.length || ++misses > 2) {
          queue.length = 0; setFrame(undefined);
          controller.abort();
          flushing?.reject(Error("Input interrupted"));
          setError(action.type === "frame" ? "Can’t reach this page." : "Input stopped. Check the page before trying again.");
          return;
        }
      } finally { busy = false; }
      if (flushing && !queue.length) { flushing.resolve(); return; }
      if (!controller.signal.aborted) timer = window.setTimeout(pump, queue.length || action.type !== "frame" ? 0 : 100);
    }
    send.current = action => {
      if (flushing || controller.signal.aborted) return;
      if (action.type === "text" && action.text.length > 4096) {
        controller.abort(); window.clearTimeout(timer); queue.length = 0; setFrame(undefined);
        setError("Paste up to 4,096 characters at a time."); return;
      }
      const last = queue.at(-1);
      if (last?.type === "text" && action.type === "text" && last.document === action.document && last.current === action.current && last.text.length + action.text.length <= 4096) last.text += action.text;
      else if (last?.type === "pointer" && last.event === "move" && action.type === "pointer" && action.event === "move") queue[queue.length - 1] = action;
      else if (last?.type === "scroll" && action.type === "scroll" && last.document === action.document && last.current === action.current) last.deltaY = Math.max(-1000, Math.min(1000, last.deltaY + action.deltaY));
      else queue.push(action);
      window.clearTimeout(timer); void pump();
    };
    void pump();
    return () => { controller.abort(); flushing?.reject(Error("Viewer closed")); window.clearTimeout(timer); queue.length = 0; send.current = () => { }; drain.current = async () => { }; };
  }, [token]);
  return { frame, error, flush: () => drain.current(), send: (action: ViewerAction) => send.current(action) };
}

export function PageSurface({ frame, send, control }: { frame: Frame; send: Send; control: boolean; }) {
  const keyboard = useRef<HTMLTextAreaElement>(null), prompt = useRef<HTMLInputElement>(null);
  const touch = useRef<{ y: number; moved: boolean; } | undefined>(undefined);
  const page = { current: frame.current, document: frame.document };
  const text = (text: string) => { if (text && control) send({ type: "text", ...page, text }); };
  function point(e: PointerEvent<HTMLImageElement> | WheelEvent<HTMLImageElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const scale = (value: number, limit: number) => Math.min(limit - 1, Math.max(0, value * limit));
    return { x: scale((e.clientX - rect.left) / rect.width, frame.width), y: scale((e.clientY - rect.top) / rect.height, frame.height) };
  }
  function pointer(e: PointerEvent<HTMLImageElement>, event: "down" | "up" | "move" | "cancel") {
    if (!control || !e.isPrimary || event === "move" && !e.buttons) return;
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
    if (event === "down") keyboard.current?.focus({ preventScroll: true });
    send({ type: "pointer", event: event === "cancel" ? "up" : event, ...page, ...point(e) });
  }
  if (frame.dialog) return <div className="m-auto max-w-sm space-y-3 p-5 text-sm">
    <p className="break-words">{frame.dialog.message}</p>
    {frame.dialog.type === "prompt" && <input aria-label="Page prompt" className="w-full rounded-md border border-border bg-transparent p-2" ref={prompt} defaultValue={frame.dialog.defaultPrompt} disabled={!control} />}
    {control && <div className="flex gap-2">{[true, false].map(accept => <Button key={String(accept)} size="sm" variant={accept ? "default" : "ghost"}
      onClick={() => send({ type: "dialog", current: page.current, accept, promptText: prompt.current?.value })}>{accept ? "Accept" : "Dismiss"}</Button>)}</div>}
  </div>;
  return <div className="relative flex h-full min-h-0 items-center justify-center overflow-hidden bg-muted/30 has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring">
    <img src={source(frame)} alt="Browser page" draggable={false}
      className="block max-h-full max-w-full select-none" style={{ touchAction: control ? "none" : "auto", aspectRatio: frame.width + "/" + frame.height, width: "auto", height: "auto" }}
      onPointerDown={e => pointer(e, "down")} onPointerUp={e => pointer(e, "up")} onPointerCancel={e => pointer(e, "cancel")} onPointerMove={e => pointer(e, "move")}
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
  </div>;
}
