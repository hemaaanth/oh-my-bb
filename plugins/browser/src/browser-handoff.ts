import { spawn } from "node:child_process";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { browserHandoffAnswer, browserHandoffHostContract, browserHandoffRpcContract, type BrowserLiveState } from "./browser-handoff-contract.js";
import { BROWSER_HANDOFF_RENDERER } from "./browser-handoff-renderer.js";
import { registerViewer } from "./viewer.js";
import type {ConnectStatus} from "./viewer-origins.js";
export { browserHandoffHostContract } from "./browser-handoff-contract.js";

/** Fixed argv only. The caller cannot choose a command, backend, or profile. */
const pausedWindow = z.object({ placement: z.enum(["desktop", "private"]).optional(), workspace: z.string().max(80).optional() });
export function browserThreadControl(input: { threadId: string; action: "pause" | "resume" | "show" | "close" | "discard" }, signal: AbortSignal): Promise<{ ok: boolean; error?: string; placement?: "desktop" | "private"; workspace?: string }> {
  browserHandoffHostContract.browserThreadControl.input.parse(input);
  return new Promise(resolve => {
    const child = spawn("bb-browser", ["thread", input.action], {
      env: { ...process.env, BB_THREAD_ID: input.threadId }, stdio: ["ignore", "pipe", "pipe"],
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    });
    let stdout = "", stderr = "";
    child.stdout?.on("data", chunk => { stdout = (stdout + String(chunk)).slice(0, 4000); });
    child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-2000); });
    child.once("error", error => resolve({ ok: false, error: error.message.slice(0, 2000) }));
    child.once("close", code => {
      if (code !== 0) return resolve({ ok: false, error: stderr.trim() || `bb-browser thread ${input.action} exited with code ${code}` });
      // Only pause reports a window. An older bb-browser prints less; that is not an error.
      let shown: z.infer<typeof pausedWindow> = {};
      if (input.action === "pause") try { shown = pausedWindow.catch({}).parse(JSON.parse(stdout)); } catch {}
      resolve({ ok: true, ...(shown.placement ? { placement: shown.placement } : {}), ...(shown.workspace ? { workspace: shown.workspace } : {}) });
    });
  });
}

export const BROWSER_AGENT_INSTRUCTIONS = 'Use bb-browser for browser work. Keep BB_THREAD_ID set so the thread owns its windows. Threads using the same native project and BB_BROWSER_PROFILE share sign-ins and storage. Each thread owns its window and named tab group. Set BB_BROWSER_NATIVE_PROFILE_MODE=isolated for disposable sign-ins and storage. Native placement follows BB_BROWSER_DISPLAY=auto|desktop|private: auto uses a private display when bb Connect has recent remote activity or when the host screen is locked/off with remote presence, and otherwise uses the local workspace. A running browser keeps its placement until it closes. Honor an explicit local workspace request with BB_BROWSER_DISPLAY=desktop and keep BB_THREAD_ID intact. Isolated sessions use private desktops. Use browser_handoff when login, OAuth, a bot check, or another manual browser action needs the user, or when the user should see or use a window. The thread browser closes when the turn ends unless browser_handoff holds it, so never point the user at a workspace window without one. It pauses automation until Done, Reply or Cancel. On sandbox hosts with the optional Sandboxes integration, browser_handoff streams isolated private desktops in a new browser tab and browser_live embeds a view-only preview. On the user\'s own computer, browser_live is unavailable; desktop-placed handoffs name the workspace with no remote page viewer, while private-display handoffs stream through Sandboxes in a new browser tab. Native desktop placement uses the configured workspace without focusing it; private placement stays off the user workspace. Never activate windows, change workspaces, or capture the user desktop. Relay/existing keep their supported page-only behavior. After opening a page with bb-browser, show a view-only browser_live card by default and immediately emit ::browser-live{} once on its own line in a progress message before continuing browser actions. Reuse the existing card during that browser session rather than posting one per action. Respect a user-closed view or a request to keep browsing hidden; do not reopen it automatically. If desktop streaming is unavailable, continue without enabling integrations or repeatedly retrying the viewer. Close owned browser sessions with bb-browser close --all when finished unless the user is still watching.';

const VIEWER_TTL_MS = 15 * 60_000;
const LOCAL_HANDOFF_TIMEOUT_MS = 24 * 60 * 60_000;
const SANDBOX_HANDOFF_TIMEOUT_MS = 60 * 60_000;

export function registerBrowserHandoff(bb: BbPluginApi, idle?: { hold(hostId: string, threadId: string): void | Promise<void>; release(hostId: string, threadId: string): void | Promise<void>;openDesktop?(hostId:string,threadId:string,viewOnly?:boolean):Promise<string|null>;closeDesktop?(threadId:string):Promise<void> },connect?:ConnectStatus) {
  const viewer = registerViewer(bb,connect);
  const client = bb.hosts.experimental_client({ contract: browserHandoffHostContract });
  const controller = new AbortController();
  const pending = new Set<string>();
  const pendingHandoffs = new Map<string, {
    hostId: string;
    sandbox: boolean;
    localDesktop: boolean;
    localPrivate: boolean;
    refreshing?: Promise<{ viewerUrl?: string; viewerExpiresAt?: number; inlineViewer: boolean }>;
  }>();
  const active = new Set<string>();
  bb.events.on("thread.active", ({ thread }) => { active.add(thread.id); });
  bb.onDispose(() => controller.abort());
  const hostForThread = async (id: string) => {
    const thread = await bb.sdk.threads.get({ threadId: id });
    if (!thread.environmentId) throw new Error("This thread has no browser host");
    return (await bb.sdk.environments.get({ environmentId: thread.environmentId })).hostId;
  };
  const control = async (id: string, action: "pause" | "resume" | "show" | "close" | "discard", signal = controller.signal, hostId?: string) =>
    client.call("browserThreadControl", { threadId: id, action }, { hostId: hostId ?? await hostForThread(id), signal, timeoutMs: 65_000 });

  const live=new Map<string,{url:string;expires:number}>();
  const opening=new Map<string,Promise<BrowserLiveState>>();
  const changed=(id:string)=>bb.realtime.publish('browser-view:'+id,null);
  const state=(id:string):BrowserLiveState=>pending.has(id)?{kind:'handoff'}:live.has(id)?{kind:'watch',url:live.get(id)!.url}:{kind:'closed'};
  const stopLive=async(id:string)=>{
    try{
      await opening.get(id)?.catch(()=>{});
      await idle?.closeDesktop?.(id)?.catch((error)=>{
        bb.log.warn(`Could not close live browser desktop for ${id}: ${String(error)}`);
      });
    }finally{
      if(live.delete(id))changed(id);
    }
  };
  const startLive=(id:string):Promise<BrowserLiveState>=>{
    if(pending.has(id)||live.has(id))return Promise.resolve(state(id));
    const existing=opening.get(id);if(existing)return existing;
    const task=(async()=>{
      const hostId=await hostForThread(id),host=await bb.sdk.hosts.get({hostId});
      const url=await idle?.openDesktop?.(hostId,id,true);
      if(!url&&!host.machineProviderId?.startsWith('sandbox-'))return {kind:'local'} as const;
      if(!url)throw Error('Open a headed sandbox browser with bb-browser first');
      live.set(id,{url,expires:Date.now()+15*60000});changed(id);return state(id);
    })().finally(()=>opening.delete(id));
    opening.set(id,task);return task;
  };
  const openHandoffViewer = async (
    threadId: string,
    meta: { hostId: string; sandbox: boolean; localDesktop: boolean; localPrivate: boolean },
  ): Promise<{ viewerUrl?: string; viewerExpiresAt?: number; inlineViewer: boolean }> => {
    const desktopUrl = meta.localDesktop ? null : await idle?.openDesktop?.(meta.hostId, threadId);
    // Per-port getbb.app desktop shares cannot complete BB Connect sign-in inside
    // an iframe (and race tunnel setup on mount), so open handoff desktops in a
    // new browser tab on both sandbox and local private displays.
    // Local desktop windows never expose the /viewer screenshot fallback.
    const inlineViewer = false;
    const viewerUrl = desktopUrl ?? (meta.localDesktop || meta.localPrivate ? undefined : await viewer.issue(threadId, meta.hostId));
    const viewerExpiresAt = viewerUrl ? Date.now() + VIEWER_TTL_MS : undefined;
    return { inlineViewer, ...(viewerUrl ? { viewerUrl } : {}), ...(viewerExpiresAt ? { viewerExpiresAt } : {}) };
  };
  bb.rpc.register(browserHandoffRpcContract, {
    openBrowserView:({threadId})=>startLive(threadId),
    getBrowserView:async({threadId})=>state(threadId),
    closeBrowserView:async({threadId})=>{await finishLive(threadId);return null;},
    showBrowserHandoff: async ({ threadId: id }) => {
      if (!pending.has(id)) throw new Error("This thread is not waiting for browser input");
      return control(id, "show");
    },
    refreshBrowserHandoff: async ({ threadId: id }) => {
      const meta = pendingHandoffs.get(id);
      if (!meta) throw new Error("This thread is not waiting for browser input");
      meta.refreshing ??= openHandoffViewer(id, meta).finally(() => {
        if (pendingHandoffs.get(id) === meta) meta.refreshing = undefined;
      });
      return meta.refreshing;
    },
  });
  bb.agents.registerTool({
    name:'browser_live',description:'Show or close an inline live view of this thread’s private browser desktop on a sandbox host. Requires the optional Sandboxes desktop integration. Does not pause automation.',
    instructions:'Open the page with bb-browser first, then show this view-only card by default when browser work starts. Reuse the existing card during the session; do not post one per action. Respect a user-closed view or a request to browse hidden. After opening, immediately emit ::browser-live{} exactly once on its own line in a progress message before continuing browser actions. Viewing is read-only and does not pause automation; use browser_handoff when the user needs to interact.',
    parameters:z.object({action:z.enum(['open','close']).default('open')}).strict(),
    execute:async({action},context)=>{
      if(action==='close'){await finishLive(context.threadId);return 'Live browser view closed.';}
      try{
        const view=await startLive(context.threadId);
        return view.kind==='local'?'Live view works only on sandbox hosts. This browser runs on the user\'s own computer. Continue without a live view. Use browser_handoff when the user must act in the browser; it offers page-only controls.':view.kind==='handoff'?'A browser handoff is already waiting in this chat.':'Live browser view opened. Automation can continue.\n::browser-live{}';
      }catch(error){
        if(error instanceof Error&&error.message==='This thread has no browser host'){
          return 'This thread has no workspace or browser host attached. Open a workspace thread before starting a live browser view.';
        }
        throw error;
      }
    },
  });
  bb.agents.registerTool({
    name: "browser_handoff",
    description: "Pause this thread's browser and ask the user to complete a login, OAuth, button click, or bot check. Shows a native BB action card. Returns after Done, Reply or Cancel.",
    instructions: "Use when browser work needs a person. Open the relevant page with bb-browser first. Explain the exact action. Refer to the pending browser action card without saying 'above'. Do not ask for passwords or codes in chat. While this tool waits, leave the browser alone. After Done, take a fresh snapshot and verify the result before continuing. A reply returns the user’s context or direction without confirming completion; follow that direction. On cancellation stop this browser task.",
    parameters: z.object({ reason: z.enum(["login", "oauth", "bot-check", "button", "other"]), instructions: z.string().trim().min(1).max(2000) }).strict(),
    presentation: { label: { pending: "Browser needs your attention", completed: "Browser handoff answered" }, icon: { glyph: "Globe" } },
    execute: async (input, context) => {
      if (pending.has(context.threadId)) throw new Error("This thread already has a browser handoff");
      let hostId: string;
      try {
        hostId = await hostForThread(context.threadId);
      } catch (error) {
        if (error instanceof Error && error.message === "This thread has no browser host") {
          return { content: [{ type: "text" as const, text: "This thread has no workspace or browser host attached. Open a workspace thread or ask the user directly in chat." }], isError: true };
        }
        throw error;
      }
      if (pending.has(context.threadId)) throw new Error("This thread already has a browser handoff");
      pending.add(context.threadId);
      let completed = false;
      let timedOut = false;
      let reply: string | null = null;
      let cleanupOk = false;
      let pauseAttempted = false;
      try {
        await stopLive(context.threadId);changed(context.threadId);
        await idle?.hold(hostId, context.threadId);
        pauseAttempted = true;
        const paused = await control(context.threadId, "pause", context.signal, hostId);
        if (!paused.ok) throw new Error(`Could not pause the browser for manual input: ${paused.error || "bb-browser thread pause failed on this host"}`);
        const host = await bb.sdk.hosts.get({ hostId });
        const sandbox = !!host.machineProviderId?.startsWith("sandbox-");
        const localDesktop = !sandbox && paused.placement === "desktop";
        const localPrivate = !sandbox && paused.placement === "private";
        const meta = { hostId, sandbox, localDesktop, localPrivate };
        const { inlineViewer, viewerUrl, viewerExpiresAt } = await openHandoffViewer(context.threadId, meta);
        const hasDesktopStream = !!viewerUrl && !viewerUrl.startsWith("/api/v1/plugins/browser/http/viewer");
        const viewerNotice = localDesktop
          ? `The browser window is on workspace ${paused.workspace ?? "8"} of ${host.name}. Use it there, then select Done.`
          : hasDesktopStream && !inlineViewer
            ? "Open the browser session in a new tab to act in the browser, then select Done here."
            : localPrivate
              ? `Remote browser streaming requires Sandboxes integration in Browser settings. Enable it and retry, or use BB_BROWSER_DISPLAY=desktop at ${host.name}.`
              : !hasDesktopStream
                ? "Open the page view to act in the browser. It has no browser toolbar or system dialogs."
                : undefined;
        pendingHandoffs.set(context.threadId, meta);
        const result = await bb.ui.requestInput({
          threadId: context.threadId, rendererId: BROWSER_HANDOFF_RENDERER,
          title: "Browser needs your attention",
          payload: {
            ...input,
            host: host.name,
            inlineViewer,
            ...(viewerUrl ? { viewerUrl } : {}),
            ...(viewerExpiresAt ? { viewerExpiresAt } : {}),
            ...(viewerNotice ? { viewerNotice } : {}),
          },
          timeoutMs: sandbox ? SANDBOX_HANDOFF_TIMEOUT_MS : LOCAL_HANDOFF_TIMEOUT_MS,
          presentation: { label: { pending: "Waiting for your browser action", completed: "Browser action answered" }, icon: { glyph: "Globe" } },
          describeSubmission: value => { const parsed = browserHandoffAnswer.safeParse(value); return { title: parsed.success && "reply" in parsed.data ? "Replied to browser request" : parsed.success && "done" in parsed.data && parsed.data.done ? "Finished browser action" : "Cancelled browser action" }; },
        }, { signal: context.signal });
        timedOut = result.outcome === "cancelled" && result.reason === "timeout";
        const answer = result.outcome === "submitted" ? browserHandoffAnswer.safeParse(result.value) : null;
        if (answer?.success) {
          if ("reply" in answer.data) reply = answer.data.reply;
          else completed = answer.data.done;
        }

      } finally {
        const meta = pendingHandoffs.get(context.threadId);
        pendingHandoffs.delete(context.threadId);
        await meta?.refreshing?.catch(() => {});
        viewer.revoke(context.threadId);
        let desktopClosed=true;
        try{await idle?.closeDesktop?.(context.threadId);}catch{desktopClosed=false;bb.log.warn("Desktop viewer cleanup could not be confirmed; discarding its browser");}
        // A separate signal is necessary when the tool was stopped by the user.
        const signal = AbortSignal.timeout(65_000);
        const released = pauseAttempted ? await control(context.threadId, (completed || reply !== null) && desktopClosed ? "resume" : "discard", signal, hostId).catch(() => ({ ok: false })) : { ok: true };
        cleanupOk = released.ok && desktopClosed;
        pending.delete(context.threadId);changed(context.threadId);
        await idle?.release(hostId, context.threadId);
        if (!released.ok) bb.log.warn(`Browser handoff cleanup failed for ${context.threadId}; retry bb-browser thread resume or discard on its host`);
      }
      if (!cleanupOk) return { content: [{ type: "text" as const, text: "Browser handoff cleanup could not be confirmed. Stop automation. Check that its viewer has closed before reopening the browser." }], isError: true };
      if (reply !== null) return `The user replied to the browser request:\n\n${reply}\n\nThe browser action is not confirmed complete. The session is available. Follow the user’s direction before further checks or actions; do not treat this as Done.`;
      if (completed) return "The user finished the browser action. Take a fresh bb-browser snapshot and verify it before continuing.";
      // Return a non-error string on timeout so BB delivers it to an idle thread instead of dropping it silently.
      if (timedOut) return "Browser handoff expired after waiting with no response. Its window has been closed. Tell the user the handoff expired and offer to reopen it if they still want to continue; do not say a handoff card is still open.";
      return { content: [{ type: "text" as const, text: "Browser handoff cancelled or expired. Stop this browser task. Its window has been closed." }], isError: true };
    },
  });

  const clean = async ({ thread }: { thread: { id: string; environmentId: string | null } }) => {
    active.delete(thread.id);
    if (pending.has(thread.id) || live.has(thread.id) || opening.has(thread.id) || !thread.environmentId) return;
    try {
      const hostId = (await bb.sdk.environments.get({ environmentId: thread.environmentId })).hostId;
      const host = await bb.sdk.hosts.get({ hostId });
      if (host.status !== "connected" || host.lifecycle.phase !== "active") return;
      if (active.has(thread.id) || pending.has(thread.id)) return;
      if (!(await control(thread.id, "close", controller.signal, hostId)).ok) bb.log.warn(`Browser cleanup failed for ${thread.id}`);
    } catch { if (!controller.signal.aborted) bb.log.warn(`Browser cleanup unavailable for ${thread.id}`); }
  };
  async function finishLive(id:string){const existed=live.has(id)||opening.has(id);await stopLive(id);if(existed&&!active.has(id)){try{const thread=await bb.sdk.threads.get({threadId:id});if(!active.has(id))await clean({thread});}catch{}}}
  for (const event of ["thread.idle", "thread.failed", "thread.archived", "thread.deleted"] as const) bb.events.on(event,async value=>{
    if(event==='thread.archived'||event==='thread.deleted')await stopLive(value.thread.id);
    await clean(value);
  });
  const sweep=setInterval(()=>{for(const [id,view]of live)if(view.expires<=Date.now())void finishLive(id).catch(()=>bb.log.warn('Expired live browser view cleanup failed'));},10000);sweep.unref();
  bb.onDispose(async()=>{clearInterval(sweep);await Promise.allSettled([...new Set([...live.keys(),...opening.keys()])].map(stopLive));});
}
