import { randomUUID } from "node:crypto";
import { browserViewerHostContract, type browserDesktopTarget } from "./viewer-contract.js";
import { spawn } from "node:child_process";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { browserHandoffAnswer, browserHandoffHostContract, browserHandoffRpcContract, type BrowserLiveState, type BrowserConnection } from "./browser-handoff-contract.js";
import { BROWSER_HANDOFF_RENDERER } from "./browser-handoff-renderer.js";
import { registerViewer, type RelayViewer } from "./viewer.js";
import type { ConnectStatus } from "./viewer-origins.js";
export { browserHandoffHostContract } from "./browser-handoff-contract.js";

/** Fixed argv only. The caller cannot choose a command, backend, or profile. */
const pausedWindow = z.object({ placement: z.enum(["desktop", "private"]).optional(), workspace: z.string().max(80).optional() });
export function browserThreadControl(input: { threadId: string; action: "pause" | "resume" | "show" | "close" | "discard"; }, signal: AbortSignal): Promise<{ ok: boolean; error?: string; placement?: "desktop" | "private"; workspace?: string; }> {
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
      if (input.action === "pause") try { shown = pausedWindow.catch({}).parse(JSON.parse(stdout)); } catch { }
      resolve({ ok: true, ...(shown.placement ? { placement: shown.placement } : {}), ...(shown.workspace ? { workspace: shown.workspace } : {}) });
    });
  });
}

export const BROWSER_AGENT_INSTRUCTIONS = "Use bb-browser exclusively. Keep BB_THREAD_ID set. Native threads in one project and BB_BROWSER_PROFILE share logins and storage. Each thread owns its window, tab group and viewer. Set BB_BROWSER_NATIVE_PROFILE_MODE=isolated before opening for disposable sign-ins. BB_BROWSER_DISPLAY=auto uses a private display with recent remote activity or when locked with remote presence. Honor an explicit local workspace request with BB_BROWSER_DISPLAY=desktop. Running windows keep their placement. Never activate windows, switch workspaces or capture the user's desktop. After opening a page, call browser_live once to show the Browser side panel. Never emit a viewer directive. Respect a closed panel or a request to browse hidden. For login, OAuth, bot checks or manual input call browser_handoff, then leave the browser alone. Hand back control means verify the page before continuing. Reply provides direction. Cancel stops the task. Use bb-browser close --all when finished unless the user is still watching.";

const TTL = 15 * 60_000;
type View = Exclude<BrowserLiveState, { kind: "closed"; }> & {
  hostId: string; deadline: number; watching: boolean; pageOnly?: boolean;
  lease?: { connection: string; expires: number; control: boolean; };
};
type Services = {
  hold(host: string, thread: string): void | Promise<void>;
  release(host: string, thread: string): void | Promise<void>;
  openDesktop?(thread: string, target: z.infer<typeof browserDesktopTarget>, readOnly: boolean, loopback: boolean): Promise<{ url: string; expires: number; } | null>;
  closeDesktop?(thread: string): Promise<void>;
  relay?: RelayViewer;
};

export function registerBrowserHandoff(bb: BbPluginApi, services?: Services, connect?: ConnectStatus) {
  const viewer = registerViewer(bb, connect);
  const client = bb.hosts.experimental_client({ contract: { ...browserHandoffHostContract, ...browserViewerHostContract } });
  const views = new Map<string, View>(), active = new Set<string>();
  const queues = new Map<string, Promise<unknown>>();
  const controller = new AbortController();
  // Serialize only state changes. A pending human answer never holds this queue.
  function serial<T>(id: string, run: () => Promise<T>) {
    const task = (queues.get(id) ?? Promise.resolve()).then(run, run);
    queues.set(id, task);
    return task.finally(() => { if (queues.get(id) === task) queues.delete(id); });
  }
  const hostForThread = async (threadId: string) => {
    const thread = await bb.sdk.threads.get({ threadId });
    if (!thread.environmentId) throw Error("This thread has no browser host");
    return (await bb.sdk.environments.get({ environmentId: thread.environmentId })).hostId;
  };
  const control = (threadId: string, hostId: string, action: "close" | "pause" | "discard" | "resume", signal = AbortSignal.timeout(65_000)) =>
    client.call("browserThreadControl", { threadId, action }, { hostId, signal, timeoutMs: 65_000 });
  const state = (id: string): BrowserLiveState => {
    const view = views.get(id);
    if (!view) return { kind: "closed" };
    return { kind: view.kind, generation: view.generation };
  };
  const changed = (id: string) => bb.realtime.publish("browser-view:" + id, null);
  const reveal = (threadId: string) => bb.realtime.publish("browser-reveal", { threadId, issuedAt: Date.now() });
  const current = (id: string, generation: string) => {
    const view = views.get(id);
    if (!view || view.generation !== generation || view.deadline <= Date.now()) throw Error("Browser view expired");
    return view;
  };
  async function disconnect(id: string) {
    // Never release the pause while a page action or desktop can still write.
    await viewer.revoke(id);
    await services?.closeDesktop?.(id);
    const view = views.get(id);
    if (view) view.lease = undefined;
  }
  const inspect = (threadId: string, hostId: string) => client.call("browserViewTarget", { threadId }, { hostId, timeoutMs: 30_000 });
  async function watch(id: string, hostId: string) {
    if (!views.has(id)) {
      await disconnect(id);
      await inspect(id, hostId);
      views.set(id, { kind: "watch", hostId, deadline: Date.now() + TTL, watching: true, generation: randomUUID() });
      changed(id);
    }
    return state(id);
  }
  async function pause(id: string, hostId: string, signal: AbortSignal, handoff = false) {
    const previous = views.get(id);
    if (previous && previous.kind !== "watch") throw Error("This thread already has a browser handoff");
    let attempted = false;
    try {
      // The sandbox hold checks integration consent before any host call.
      await services?.hold(hostId, id);
      if (handoff) await inspect(id, hostId);
      await disconnect(id);
      attempted = true;
      const paused = await control(id, hostId, "pause", signal);
      if (!paused.ok) throw Error("Could not pause the browser for manual input: " + (paused.error || "bb-browser thread pause failed on this host"));
      const host = await bb.sdk.hosts.get({ hostId }), sandbox = host.machineProviderId?.startsWith("sandbox-");
      const workspace = !sandbox && paused.placement === "desktop" ? (paused.workspace ?? "8") + " on " + host.name : undefined;
      const timeoutMs = sandbox ? 60 * 60_000 : 24 * 60 * 60_000;
      const generation = handoff ? randomUUID() : previous!.generation;
      views.set(id, { kind: handoff ? "handoff" : "manual", generation, hostId, watching: !!previous, pageOnly: previous?.pageOnly, deadline: Date.now() + timeoutMs });
      if (handoff) changed(id);
      return { generation, workspace, timeoutMs, host: host.name };
    } catch (error) {
      if (attempted) {
        views.delete(id); changed(id);
        await control(id, hostId, "discard").catch(() => bb.log.warn("Browser discard failed for " + id));
      }
      await services?.release(hostId, id);
      throw error;
    }
  }
  async function finish(id: string, view: View, resume: boolean) {
    let closed = true;
    try { await disconnect(id); } catch { closed = false; }
    const result = await control(id, view.hostId, resume && closed ? "resume" : "discard").catch(() => ({ ok: false }));
    views.delete(id);
    if (closed && result.ok && resume && view.watching)
      views.set(id, { kind: "watch", generation: randomUUID(), watching: true, pageOnly: view.pageOnly, hostId: view.hostId, deadline: Date.now() + TTL });
    changed(id);
    await services?.release(view.hostId, id);
    if (!closed || !result.ok) throw Error("Browser handoff cleanup could not be confirmed. Stop automation and check the viewer before reopening.");
  }
  const clean = async (id: string) => {
    if (active.has(id) || views.has(id)) return;
    const hostId = await hostForThread(id), host = await bb.sdk.hosts.get({ hostId });
    if (!active.has(id) && host.status === "connected" && host.lifecycle.phase === "active")
      if (!(await control(id, hostId, "close", controller.signal)).ok) throw Error("Browser cleanup failed");
  };
  const stopWatch = async (id: string, generation?: string) => {
    const view = views.get(id);
    if (view && (view.kind !== "watch" || view.generation !== generation)) return null;
    await disconnect(id);
    if (view) { views.delete(id); changed(id); await clean(id).catch(() => bb.log.warn("Browser cleanup unavailable for " + id)); }
    return null;
  };
  bb.rpc.register(browserHandoffRpcContract, {
    getBrowserView: async ({ threadId }) => state(threadId),
    openBrowserView: ({ threadId: id }) => serial(id, async () => watch(id, await hostForThread(id))),
    closeBrowserView: ({ threadId: id, generation }) => serial(id, () => stopWatch(id, generation)),
    connectBrowserView: ({ threadId: id, generation, connection, previous, origin, control: take, pageOnly }, context) => serial(id, async (): Promise<BrowserConnection> => {
      if (context.experimental_caller.kind !== "client") throw Error("Open the Browser panel in BB");
      let view = current(id, generation);
      if (previous && previous !== view.lease?.connection) throw Error("This connection ended");
      if (view.lease && !previous && !take && view.lease.expires > Date.now()) return { kind: "elsewhere" };
      const { hostId } = view;
      if (hostId !== await hostForThread(id)) throw Error("Browser host changed");
      const target = await inspect(id, hostId);
      if (take && view.kind === "watch") {
        await pause(id, view.hostId, context.experimental_signal);
        view = current(id, generation);
      } else await disconnect(id);
      let desktop = null;
      if (!pageOnly && !view.pageOnly && target.kind === "desktop") {
        const loopback = origin === new URL(bb.server.loopbackBaseUrl).origin;
        try { desktop = await services?.openDesktop?.(id, target.target, !take, loopback); }
        catch { await services?.closeDesktop?.(id); }
      }
      const grant: BrowserConnection = desktop ? { kind: "desktop", control: take, ...desktop }
        : { kind: "page", control: take, ...await viewer.issue(id, hostId, !take, target.kind === "relay" ? services?.relay : undefined) };
      view.lease = { connection, expires: grant.expires, control: take };
      if (view.kind === "watch") view.deadline = grant.expires;
      if (context.experimental_signal.aborted) { await disconnect(id); throw Error("Viewer closed"); }
      // Keep the working page through handback and reconnects after a blocked embed.
      if (target.kind === "desktop" && grant.kind === "page") view.pageOnly = true;
      return grant;
    }),
    disconnectBrowserView: ({ threadId: id, generation, connection }) => serial(id, async () => {
      const view = views.get(id);
      if (view?.generation === generation && view.lease?.connection === connection) await disconnect(id);
      return null;
    }),
    returnBrowserControl: ({ threadId: id, generation, connection }) => serial(id, async () => {
      const view = current(id, generation);
      if (!view.lease?.control || view.lease.connection !== connection) throw Error("This viewer no longer has control");
      if (view.kind === "manual") await finish(id, view, true);
      else if (view.kind === "handoff") await disconnect(id);
      return null;
    }),
  });
  bb.agents.registerTool({
    name: "browser_live", description: "Show this thread’s browser in the BB side panel or close its live view. Watching does not pause automation.",
    instructions: "Open with bb-browser first. Call once at the start of browsing unless hidden or closed by the user. The panel opens directly. Do not emit a directive. Use browser_handoff for manual actions.",
    parameters: z.object({ action: z.enum(["open", "close"]).default("open") }).strict(),
    execute: ({ action }, { threadId: id }) => serial(id, async () => {
      if (action === "close") { await stopWatch(id, views.get(id)?.generation); return "Live browser view closed."; }
      if (views.has(id)) return "This thread already has a browser view. Respect a closed panel.";
      let hostId: string;
      try { hostId = await hostForThread(id); } catch { return "This thread has no workspace or browser host attached."; }
      await watch(id, hostId);
      reveal(id);
      return "The Browser side panel is available. Automation can continue.";
    }),
  });
  bb.agents.registerTool({
    name: "browser_handoff", description: "Pause this thread’s browser for a manual step in the Browser panel.",
    instructions: "Open the page with bb-browser first. Give one short action such as Sign in to ZipHQ. Skip workspace and button directions. Open browser gives control immediately. Never request credentials in chat. Wait for Hand back control, Reply or Cancel. Verify the page before continuing. A reply gives direction without confirming completion. Stop on cancellation.",
    parameters: z.object({ reason: z.enum(["login", "oauth", "bot-check", "button", "other"]), instructions: z.string().trim().min(1).max(2000) }).strict(),
    presentation: { label: { pending: "Browser", completed: "Browser handoff answered" }, icon: { glyph: "Globe" } },
    execute: async (input, context) => {
      const id = context.threadId;
      let hostId: string;
      try { hostId = await hostForThread(id); } catch { return { content: [{ type: "text" as const, text: "This thread has no workspace or browser host attached." }], isError: true }; }
      const { generation, workspace, timeoutMs, host } = await serial(id, () => pause(id, hostId, context.signal, true));
      let completed = false, timedOut = false, reply: string | null = null, cleanupOk = false;
      const brief = input.instructions.split(/(?<=[.!?])\s|\s+(?:at\s+)?https?:\/\//u, 1)[0];
      const title = brief.length <= 72 ? brief : ({ login: "Sign in", oauth: "Authorize access", "bot-check": "Complete the check", button: "Confirm in browser", other: "Browser action" })[input.reason];
      try {
        if (!views.get(id)?.watching) reveal(id);
        const result = await bb.ui.requestInput({
          threadId: id, rendererId: BROWSER_HANDOFF_RENDERER, title, timeoutMs,
          payload: { ...input, generation, host, ...(workspace ? { workspace } : {}) },
          presentation: { label: { pending: title, completed: "Browser action answered" }, icon: { glyph: "Globe" } },
          describeSubmission: value => {
            const answer = browserHandoffAnswer.safeParse(value);
            return { title: answer.success && "reply" in answer.data ? "Replied to browser request" : answer.success && "done" in answer.data && answer.data.done ? "Handed back control" : "Cancelled browser action" };
          },
        }, { signal: context.signal });
        timedOut = result.outcome === "cancelled" && result.reason === "timeout";
        const answer = result.outcome === "submitted" ? browserHandoffAnswer.safeParse(result.value) : null;
        if (answer?.success) {
          if ("reply" in answer.data) reply = answer.data.reply;
          else completed = answer.data.done;
        }
      } finally {
        cleanupOk = await serial(id, async () => {
          const view = views.get(id);
          if (view?.generation !== generation) return false;
          await finish(id, view, completed || reply !== null);
          return true;
        }).catch(() => false);
      }
      if (!cleanupOk) return { content: [{ type: "text" as const, text: "Browser handoff cleanup could not be confirmed. Stop automation. Check that its viewer has closed before reopening the browser." }], isError: true };
      if (reply !== null) return `The user replied to the browser request:\n\n${reply}\n\nThe browser action is not confirmed complete. The session is available. Follow the user’s direction before further checks or actions; do not treat this as Done.`;
      if (completed) return "The user handed back control. Take a fresh bb-browser snapshot and verify it before continuing.";
      // Return a non-error string on timeout so BB delivers it to an idle thread instead of dropping it silently.
      if (timedOut) return "Browser handoff expired after waiting with no response. Its window has been closed. Tell the user the handoff expired and offer to reopen it if they still want to continue; do not say a handoff card is still open.";
      return { content: [{ type: "text" as const, text: "Browser handoff cancelled or expired. Stop this browser task. Its window has been closed." }], isError: true };
    },
  });

  bb.events.on("thread.active", ({ thread }) => { active.add(thread.id); });
  for (const event of ["thread.idle", "thread.failed", "thread.archived", "thread.deleted"] as const) bb.events.on(event, ({ thread }) => {
    const id = thread.id;
    active.delete(id);
    return serial(id, async () => {
      const view = views.get(id);
      if (view && (event === "thread.archived" || event === "thread.deleted")) {
        if (view.kind === "watch") await stopWatch(id, view.generation);
        else await finish(id, view, false);
      } else await clean(id);
    }).catch(() => bb.log.warn("Browser cleanup unavailable for " + id));
  });
  const sweep = setInterval(() => {
    for (const [id, view] of views) if (Math.min(view.deadline, view.lease?.expires ?? Infinity) <= Date.now())
      void serial(id, async () => {
        if (view !== views.get(id)) return;
        if (view.deadline <= Date.now() && view.kind === "watch") await stopWatch(id, view.generation);
        else if (view.deadline <= Date.now() && view.kind === "manual") await finish(id, view, false);
        else if (view.lease && view.lease.expires <= Date.now()) await disconnect(id);
      }).catch(() => bb.log.warn("Browser expiry cleanup failed for " + id));
  }, 10_000);
  sweep.unref();
  bb.onDispose(async () => {
    clearInterval(sweep); controller.abort();
    await Promise.allSettled([...new Set([...views.keys(), ...queues.keys()])].map(id => serial(id, async () => {
      const view = views.get(id);
      if (view && view.kind !== "watch") await finish(id, view, false);
      else await disconnect(id);
    })));
  });
}
