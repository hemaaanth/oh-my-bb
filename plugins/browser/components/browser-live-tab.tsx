import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_Icon as Icon, experimental_useTabVisible, useRealtime, useRpc, useSdk,
  type ExperimentalThreadActionTabProps,
} from "@get-bb/plugin-sdk/app";
import type { browserHandoffRpcContract, BrowserConnection, BrowserLiveState } from "../src/browser-handoff-contract";
import { BROWSER_HANDOFF_RENDERER } from "../src/browser-handoff-renderer";
import { PageSurface, usePage } from "./browser-page";
import { useStream } from "./browser-stream";
import { cardClicks, consumeControl } from "./browser-tab";
import { Button } from "./ui/button";

export function BrowserLiveTab({ threadId }: ExperimentalThreadActionTabProps) {
  const visible = experimental_useTabVisible();
  const [foreground, setForeground] = useState(() => !document.hidden);
  useEffect(() => {
    const check = () => setForeground(!document.hidden);
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);
  return visible && foreground ? <Browser key={threadId} threadId={threadId} /> : null;
}

function Browser({ threadId }: { threadId: string; }) {
  const rpc = useRpc<typeof browserHandoffRpcContract>();
  const [view, setView] = useState<BrowserLiveState>(), [error, setError] = useState("");
  const request = useRef(0);
  const load = useCallback(async (open = false) => {
    const seq = ++request.current;
    try {
      const next = await rpc.call(open ? "openBrowserView" : "getBrowserView", { threadId });
      if (seq !== request.current) return;
      setView(next);
      setError("");
    } catch { if (seq === request.current) setError("Can’t reach this browser. Check that it’s open on the host."); }
  }, [threadId, rpc]);
  const refresh = useCallback(() => void load(), [load]);
  useEffect(refresh, [refresh]);
  useRealtime("browser-view:" + threadId, refresh);
  if (error || !view || view.kind === "closed") return <div className="flex h-full flex-col items-center justify-center gap-3 p-5 text-center text-sm text-muted-foreground">
    <span role="status">{error || (!view ? "Connecting…" : "This thread has no live view.")}</span>
    {(error || view?.kind === "closed") && <Button size="sm" variant="outline" onClick={() => load(true)}>{error ? "Retry" : "Open browser"}</Button>}
  </div>;
  return <Session key={view.generation} threadId={threadId} view={view} refresh={refresh} />;
}

function Session({ threadId, view, refresh }: { threadId: string; view: Exclude<BrowserLiveState, { kind: "closed"; }>; refresh: () => void; }) {
  const { generation } = view;
  const rpc = useRpc<typeof browserHandoffRpcContract>(), sdk = useSdk();
  const [grant, setGrant] = useState<BrowserConnection>(), [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false), [ready, setReady] = useState(false), [returning, setReturning] = useState(false);
  const root = useRef<HTMLDivElement>(null), frame = useRef<HTMLIFrameElement>(null), connection = useRef<string | undefined>(undefined);
  // A live stream when the host has one. Polling covers relays and older hosts.
  const live = useStream(grant?.kind === "page" && grant.stream ? grant.token : undefined);
  const polled = usePage(grant?.kind === "page" && (!grant.stream || live.failed) ? grant.token : undefined);
  const streaming = grant?.kind === "page" && grant.stream && !live.failed;
  const page = streaming ? live : polled;
  const surface = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = surface.current;
    if (!streaming || !element) return;
    // Ask for frames at the panel's real pixel size, so text stays sharp.
    const observer = new ResizeObserver(() => live.resize(element.clientWidth * devicePixelRatio, element.clientHeight * devicePixelRatio));
    observer.observe(element);
    return () => observer.disconnect();
  }, [streaming, live.resize]);
  const control = grant && grant.kind !== "elsewhere" && grant.control;
  const connect = useCallback(async (take = false, pageOnly = false, previous?: string) => {
    const id = crypto.randomUUID();
    connection.current = id;
    setGrant(undefined); setError(""); setReady(false);
    try {
      const next = await rpc.call("connectBrowserView", { threadId, generation, connection: id, origin: location.origin, control: take, ...previous ? { previous } : {}, pageOnly });
      if (id === connection.current) setGrant(next);
      else await rpc.call("disconnectBrowserView", { threadId, generation, connection: id });
    } catch {
      if (id === connection.current) {
        setError("Can’t reach the browser. Check that it’s still open on the host.");
        refresh();
      }
    }
  }, [rpc, threadId, generation, refresh]);
  useEffect(() => {
    void connect(view.kind === "handoff" && consumeControl(threadId, generation));
    return () => {
      const id = connection.current;
      connection.current = undefined;
      if (id) void rpc.call("disconnectBrowserView", { threadId, generation, connection: id }).catch(() => { });
    };
  }, [connect, rpc, generation, threadId, view.kind]);
  useEffect(() => {
    if (view.kind !== "handoff") return;
    const take = () => {
      if (consumeControl(threadId, generation) && !returning && !control)
        void connect(true, grant?.kind === "page");
    };
    cardClicks.addEventListener("open", take);
    return () => cardClicks.removeEventListener("open", take);
  }, [connect, control, generation, grant, returning, threadId, view.kind]);
  useEffect(() => {
    if (!grant || grant.kind === "elsewhere" || returning || error || page.error) return;
    const remaining = grant.expires - Date.now();
    const timer = window.setTimeout(() => void connect(grant.control, grant.kind === "page", connection.current), Math.max(1000, remaining - Math.min(10_000, remaining / 5)));
    return () => window.clearTimeout(timer);
  }, [grant, connect, returning, error, page.error]);
  useEffect(() => {
    if (grant?.kind !== "desktop" || !frame.current) return;
    const origin = new URL(grant.url).origin, child = frame.current.contentWindow;
    // Never display a Connect login page. Fall back to this thread's page through BB.
    const timer = window.setTimeout(() => void connect(grant.control, true, connection.current), 8000);
    const listen = (event: MessageEvent) => {
      if (event.source !== child || event.origin !== origin || event.data?.protocol !== "bb-desktop-v1") return;
      if (event.data.state === "frame") { window.clearTimeout(timer); setReady(true); }
      if (event.data.state === "elsewhere") { window.clearTimeout(timer); setError("The desktop disconnected."); }
    };
    window.addEventListener("message", listen);
    return () => { window.clearTimeout(timer); window.removeEventListener("message", listen); };
  }, [grant, connect]);

  const handBack = async () => {
    const id = connection.current;
    if (!id || returning) return;
    setReturning(true);
    try {
      await page.flush();
      setGrant(undefined);
      const pending = view.kind === "handoff" ? (await sdk.threads.interactions.list({ threadId })).find(item => {
        if (item.status !== "pending" || item.threadId !== threadId || item.origin?.kind !== "plugin" ||
          item.origin.pluginId !== "browser" || item.origin.rendererId !== BROWSER_HANDOFF_RENDERER || item.payload.kind !== "plugin") return false;
        const data = item.payload.data;
        return data && typeof data === "object" && "generation" in data && data.generation === generation;
      }) : null;
      if (view.kind === "handoff" && !pending) throw Error();
      await rpc.call("returnBrowserControl", { threadId, generation, connection: id });
      if (pending) await sdk.threads.interactions.respond({ threadId, interactionId: pending.id, value: { done: true } });
      refresh();
    } catch {
      await rpc.call("disconnectBrowserView", { threadId, generation, connection: id }).catch(() => { });
      setError("Couldn’t confirm handback. Reconnect to check the browser.");
      refresh();
    }
    finally { setReturning(false); }
  };
  useEffect(() => {
    const sync = () => setExpanded(document.fullscreenElement === root.current);
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.fullscreenElement) setExpanded(false); };
    document.addEventListener("fullscreenchange", sync); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("fullscreenchange", sync); document.removeEventListener("keydown", escape); };
  }, []);
  const resize = async () => {
    if (document.fullscreenElement === root.current) return document.exitFullscreen();
    if (expanded) return setExpanded(false);
    try { await root.current!.requestFullscreen(); } catch { setExpanded(true); }
  };
  const image = page.frame, tabs = image?.tabs ?? [], selected = tabs.find(t => t.id === image?.current);
  const site = selected?.url && URL.canParse(selected.url) ? new URL(selected.url).host : "";
  const label = selected?.title || site || (grant?.kind === "desktop" ? "Private desktop" : "Browser");
  const problem = error || page.error;
  const loaded = grant?.kind === "desktop" ? ready : !!image;
  const resizeLabel = expanded ? "Exit fullscreen" : "Fullscreen";
  const desktop = grant?.kind === "desktop" ? new URL(grant.url) : null;
  if (desktop) desktop.hash += "&parentOrigin=" + encodeURIComponent(location.origin) + "&panel=1";
  return <div ref={root} className={"flex min-h-0 flex-col bg-background text-foreground " + (expanded ? "fixed inset-0 z-50" : "h-full")}>
    <div ref={surface} className="relative min-h-0 flex-1 overflow-hidden">
      {desktop && !problem && <iframe ref={frame} title="Browser session" src={desktop.href} sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer"
        tabIndex={ready && control && !returning ? 0 : -1} className="absolute inset-0 h-full w-full border-0" style={{ opacity: ready ? 1 : 0, pointerEvents: ready && control && !returning ? "auto" : "none" }} />}
      {image && !problem && grant?.kind === "page" && <PageSurface key={image.current + ":" + image.document} frame={image} send={page.send} control={grant.control && !returning}
        drop={streaming ? live.drop : undefined} progress={streaming ? live.progress : undefined} />}
      {(!loaded || problem) && <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-4 text-center text-sm text-muted-foreground">
        <span role={problem ? "alert" : "status"}>{problem || (grant?.kind === "elsewhere" ? "Open in another panel." : "Connecting…")}</span>
        {problem && <Button size="sm" variant="outline" onClick={() => connect(!!control, true, grant && grant.kind !== "elsewhere" ? connection.current : undefined)}>Retry</Button>}
      </div>}
    </div>
    <footer className="flex shrink-0 items-center gap-1 px-2 py-1">
      <div title={site && site !== label ? site + " · " + label : label}
        className="relative flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground focus-within:ring-1 focus-within:ring-ring">
        <bdi className="truncate">{site || label}</bdi>
        {image && tabs.length > 1 && <><span className="shrink-0">{tabs.length} tabs</span>{control && <Icon name="ChevronDown" className="size-3 shrink-0" aria-hidden />}
          <select aria-label="Browser tabs" className="absolute inset-0 w-full cursor-pointer opacity-0" disabled={!control || returning}
            value={image.current} onChange={e => page.send({ type: "tab", current: image.current, target: e.target.value })}>
            {tabs.map((tab, i) => <option key={tab.id} value={tab.id}>{tab.title || "Tab " + (i + 1)}</option>)}
          </select></>}
      </div>
      {grant && !problem && (loaded || grant.kind === "elsewhere") && (control ? <Button size="sm" className="h-7 px-2.5" disabled={returning} onClick={handBack}>Hand back control</Button>
        : <Button size="sm" className="h-7 px-2.5" onClick={() => connect(true, grant.kind === "page", grant.kind === "elsewhere" ? undefined : connection.current)}>{grant.kind === "elsewhere" ? "Take control here" : "Take control"}</Button>)}
      {control && desktop && ready && <Button size="icon" variant="ghost" aria-label="Keyboard" className="hidden size-8 [@media(pointer:coarse)]:inline-flex" onClick={() =>
        frame.current?.contentWindow?.postMessage({ protocol: "bb-desktop-v1", action: "keyboard", id: crypto.randomUUID() }, desktop.origin)}><Icon name="Keyboard" aria-hidden /></Button>}
      <Button variant="ghost" size="icon" className="size-8 shrink-0" aria-label={resizeLabel} onClick={resize}><Icon name={expanded ? "Minimize2" : "Maximize2"} aria-hidden /></Button>
    </footer>
  </div>;
}
