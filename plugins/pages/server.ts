import path from "node:path";
import { createHash } from "node:crypto";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { REALTIME_CHANNEL, rpcContract } from "./contract.js";
import { PAGE_MIGRATIONS } from "./migrations.js";
import { injectPage, inspectCharts, readPageAsset } from "./render/index.js";
import { hasSpecBlocks } from "./render/spec-baked.js";
import { registerPagesCli } from "./cli.js";
import { registerRoutes } from "./server/http.js";
import { importLegacyArtifacts } from "./server/import.js";
import { createPageService } from "./server/service.js";
import { registerShare, type ShareDeps } from "./server/share/index.js";
import { registerSpec } from "./server/spec/index.js";
import { createPageStore } from "./server/store.js";
import { registerTools } from "./server/tools.js";
import { definePageSettings } from "./server/settings.js";
import { registerAuthoring } from "./server/spec/authoring.js";
import { registerAsk } from "./server/spec/ask.js";
import { registerPin } from "./server/spec/pin.js";
import { createLiveStore } from "./server/spec/live-store.js";
import { registerMentions } from "./server/mentions.js";

/** The core (T1) half of the RPC contract. Share methods are registered by server/share (T4). */
export const coreRpcContract = defineRpcContract({
  publishFile: rpcContract.publishFile,
  publishDocument: rpcContract.publishDocument,
  getPage: rpcContract.getPage,
  findPage: rpcContract.findPage,
  resolveFile: rpcContract.resolveFile,
  listPages: rpcContract.listPages,
  listFolders: rpcContract.listFolders,
  renamePage: rpcContract.renamePage,
  deletePage: rpcContract.deletePage,
  runProducerAction: rpcContract.runProducerAction,
  sendFeedback: rpcContract.sendFeedback,
  submitForm: rpcContract.submitForm,
  sentForms: rpcContract.sentForms,
  threadSummaryCounts: rpcContract.threadSummaryCounts,
});

export default function plugin(bb: BbPluginApi) {
  const settings = definePageSettings(bb);
  const db = bb.storage.database();
  bb.storage.migrate(db, [...PAGE_MIGRATIONS]);
  const store = createPageStore(db);
  const liveStore = createLiveStore(db);

  // `sourceKey` lets a live ::inline-vis card refresh only when its own file becomes (or changes) a page.
  const publishChanged = (pageId: string, versionId?: string) => {
    const sourceKey = store.rawPage(pageId)?.page.sourceKey ?? null;
    bb.realtime.publish(REALTIME_CHANNEL, { pageId, ...(versionId ? { versionId } : {}), ...(sourceKey ? { sourceKey } : {}) });
  };
  const shareDeps: ShareDeps = {
    getPage: (pageId) => store.livePage(pageId),
    getPublishBundle: (versionId) => {
      const stored = store.storedHtml(versionId);
      if (!stored) return null;
      // A folder's other files go up at their own paths, so relative references work on the real site.
      // Its other HTML pages get the theme like index.html, with `_page/` resolved from their depth.
      const folderFiles = store.versionFiles(versionId).map((file) => {
        const bytes = store.blobBytes(file.sha256) ?? Buffer.alloc(0);
        if (!/^text\/html\b/iu.test(file.contentType)) return { path: file.path, contentType: file.contentType, bytes, hasCharts: false, hasSpecs: false };
        const html = bytes.toString("utf8");
        const hasCharts = inspectCharts(html).hasCharts;
        return { path: file.path, contentType: file.contentType, bytes: Buffer.from(injectPage(html, { assetBase: "../".repeat(file.path.split("/").length - 1) || "./", theme: null, hasCharts }), "utf8"), hasCharts, hasSpecs: hasSpecBlocks(html) };
      });
      const hasCharts = stored.hasCharts || folderFiles.some((file) => file.hasCharts);
      const hasSpecs = hasSpecBlocks(stored.html) || folderFiles.some((file) => file.hasSpecs);
      const assets = ["theme.css", "inter.roman.var.woff2", ...(hasCharts ? ["charts.js"] as const : []), ...(hasSpecs ? ["spec.js"] as const : [])] as const;
      return {
        files: [
          { path: "index.html", contentType: "text/html; charset=utf-8", bytes: Buffer.from(injectPage(stored.html, { assetBase: "./", theme: null, hasCharts: stored.hasCharts }), "utf8") },
          ...folderFiles.map(({ path: file, contentType, bytes }) => ({ path: file, contentType, bytes })),
          ...assets.map((name) => { const asset = readPageAsset(name); return { path: `_page/${name}`, contentType: asset.contentType, bytes: asset.bytes }; }),
        ],
      };
    },
    publishChanged: (pageId) => publishChanged(pageId),
    getRemoteFolder: async (page) => {
      if (!page.projectId) return undefined;
      const project = await bb.sdk.projects.get({ projectId: page.projectId }).catch(() => null);
      if (!project) return undefined;
      const full = `${project.name}${page.folderPath ? ` / ${page.folderPath}` : ""}`;
      if (full.length <= 60) return full;
      return `${full.slice(0, 51).trimEnd()}-${createHash("sha256").update(full).digest("hex").slice(0, 8)}`;
    },
  };
  const share = registerShare(bb, shareDeps, settings);

  const spec = registerSpec(bb, settings);
  const service = createPageService({
    sdk: bb.sdk,
    store,
    bake: spec.bake,
    changed: publishChanged,
    pageDeleted: (pageId) => share.onPageDeleted(pageId),
    versionCreated: (pageId, versionId) => {
      share.onVersionCreated(pageId, versionId).catch((error: unknown) => {
        bb.log.warn(`share update failed for page ${pageId} version ${versionId}: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
  });

  bb.rpc.register(coreRpcContract, {
    publishFile: async (input) => (await service.publishFile(input)).result,
    publishDocument: (input) => service.publishDocument(input).result,
    getPage: ({ pageId, versionId }) => service.getPage(pageId, versionId),
    findPage: (ref) => service.findPage(ref),
    resolveFile: (input) => service.resolveFile(input),
    listPages: (input) => service.listPages(input),
    listFolders: ({ projectId }) => ({ folders: service.listFolders(projectId) }),
    renamePage: ({ pageId, title }) => service.renamePage(pageId, title),
    deletePage: ({ pageId }) => service.deletePage(pageId),
    runProducerAction: (input) => service.runProducerAction(input),
    sendFeedback: (input) => service.sendFeedback(input),
    submitForm: (input) => service.submitForm(input),
    sentForms: (input) => service.listSentForms(input),
    threadSummaryCounts: ({ threadIds }) => {
      const pageCounts = store.countPagesByThreads(threadIds);
      const pinCounts = liveStore.countPinsByThreads(threadIds);
      const counts: Record<string, { pages: number; pins: number }> = {};
      for (const id of new Set([...Object.keys(pageCounts), ...Object.keys(pinCounts)])) {
        const pages = pageCounts[id] ?? 0;
        const pins = pinCounts[id] ?? 0;
        if (pages > 0 || pins > 0) counts[id] = { pages, pins };
      }
      return { counts };
    },
  });
  registerRoutes(bb, store);
  registerTools(bb, service, settings);
  registerAsk(bb);
  registerMentions(bb, store, liveStore);
  const pinCommands = registerPin(bb);
  // BB allows one CLI registration; share, author, and pin commands join Pages here.
  registerPagesCli(bb, service, store, { ...share.cliCommands, ...registerAuthoring(bb), ...pinCommands });

  // Debounced per-project realtime event push so live OpenUI cards update promptly when threads move.
  const threadEventTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const queueThreadSignal = (thread: { id: string; projectId: string }) => {
    const scopeKey = thread.projectId || thread.id;
    const existing = threadEventTimers.get(scopeKey);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      threadEventTimers.delete(scopeKey);
      bb.realtime.publish(REALTIME_CHANNEL, {
        kind: "thread-event",
        threadId: thread.id,
        projectId: thread.projectId,
      });
    }, 1000);
    if (typeof timer === "object" && "unref" in timer) timer.unref();
    threadEventTimers.set(scopeKey, timer);
  };
  for (const eventName of ["thread.created", "thread.active", "thread.idle", "thread.failed", "thread.archived"] as const) {
    bb.events.on(eventName, ({ thread }) => queueThreadSignal(thread));
  }
  bb.onDispose(() => {
    for (const timer of threadEventTimers.values()) clearTimeout(timer);
    threadEventTimers.clear();
  });

  try {
    // Open the old database with the host's own better-sqlite3 build; the plugin bundles no native module.
    const Sqlite = db.constructor as new (file: string, options: Database.Options) => Database.Database;
    importLegacyArtifacts({
      db, store,
      legacyPath: path.join(bb.server.experimental_dataDir, "plugins", "artifacts", "data.db"),
      open: (file) => new Sqlite(file, { readonly: true, fileMustExist: true }),
      log: bb.log,
    });
  } catch (error) {
    bb.log.warn(`artifacts import failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  bb.log.info("loaded");
}
