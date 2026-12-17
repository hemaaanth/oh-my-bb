import { useCallback, useEffect, useState } from "react";
import { BuiltinActionType, type ActionEvent } from "@openuidev/react-lang";
import {
  experimental_Icon as Icon,
  experimental_copyToClipboard,
  experimental_useAppPanel,
  useBbNavigate,
  useRpc,
  useSdk,
  type PluginFileOpenerProps,
  type PluginFileOpenerSource,
} from "@get-bb/plugin-sdk/app";
import type { PagesRpc } from "../contract.js";
import { UUID } from "./directives.js";
import { PAGE_THREAD_TAB } from "./PageCard.js";
import { specLibrary } from "./spec/catalog.js";
import { HostContext } from "./spec/host.js";
import { MotionBoundary } from "./spec/motion.js";
import { SpecRenderer } from "./spec/SpecRenderer.js";
import { useBbHost, useBbTools } from "./specHost.js";
import { focusRing, messageOf } from "./ui.js";

function basenameOf(filePath: string): string {
  const parts = filePath.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

function joinPosix(rootPath: string, relative: string): string {
  const cleanRel = relative.replace(/^\/+/u, "");
  if (relative.startsWith("/")) return relative;
  return `${rootPath.replace(/\/+$/u, "")}/${cleanRel}`;
}

async function readOpenUiFile(
  sdk: ReturnType<typeof useSdk>,
  rpc: ReturnType<typeof useRpc<PagesRpc>>,
  path: string,
  source: PluginFileOpenerSource,
): Promise<string> {
  if (source.threadId && (source.kind === "workspace" || source.kind === "thread-storage")) {
    const res = await rpc.call("specTool", { threadId: source.threadId, tool: "read_text", args: { path } });
    if (!res.ok) throw new Error(res.message);
    if (typeof res.data !== "string") throw new Error("Unexpected response when reading .openui file.");
    return res.data;
  }
  if (source.kind === "host") {
    const res = await sdk.files.read({ path, ...(source.experimental_hostId ? { hostId: source.experimental_hostId } : {}) });
    if (res.contentEncoding !== "utf8") throw new Error("The file is not valid UTF-8 text.");
    return res.content;
  }
  if (source.environmentId) {
    const env = await sdk.environments.get({ environmentId: source.environmentId });
    if (!env.path) throw new Error("Environment has no local workspace path.");
    const hostId = source.experimental_hostId ?? env.hostId;
    const res = await sdk.files.read({ path: joinPosix(env.path, path), rootPath: env.path, ...(hostId ? { hostId } : {}) });
    if (res.contentEncoding !== "utf8") throw new Error("The file is not valid UTF-8 text.");
    return res.content;
  }
  if (source.projectId) {
    const project = await sdk.projects.get({ projectId: source.projectId });
    const projSource = (source.experimental_hostId
      ? project.sources.find((s) => s.hostId === source.experimental_hostId)
      : project.sources.find((s) => s.isDefault)) ?? project.sources[0];
    if (!projSource) throw new Error("Project has no workspace folder.");
    const res = await sdk.files.read({ path: joinPosix(projSource.path, path), rootPath: projSource.path, hostId: projSource.hostId });
    if (res.contentEncoding !== "utf8") throw new Error("The file is not valid UTF-8 text.");
    return res.content;
  }
  throw new Error("No readable workspace, thread, or host source for this file.");
}

/** Previews `.openui` files with live SpecRenderer alongside a toggle to inspect raw source via BB's Original viewer. */
export function OpenUiFileOpener({ path, source, Original }: PluginFileOpenerProps) {
  const sdk = useSdk();
  const rpc = useRpc<PagesRpc>();
  const navigate = useBbNavigate();
  const panel = experimental_useAppPanel();
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [hasRoot, setHasRoot] = useState<boolean | null>(null);

  const threadId = source.threadId ?? "";
  const host = useBbHost("chat", { threadId: threadId || undefined, blockKey: `file-opener:${path}`, appsReady: !loading && error === null });
  const bbTools = useBbTools(threadId, { refreshNonce });
  const tools = threadId ? bbTools : undefined;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    readOpenUiFile(sdk, rpc, path, source)
      .then((text) => {
        if (cancelled) return;
        setCode(text);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setCode(null);
        setError(messageOf(cause, "Could not load .openui file."));
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [sdk, rpc, path, source, refreshNonce]);

  const onAction = useCallback((event: ActionEvent) => {
    if (event.type === BuiltinActionType.OpenUrl) {
      host.openUrl(String(event.params.url ?? ""));
      return;
    }
    if (event.type === "OpenFile") {
      const target = typeof event.params.path === "string" ? event.params.path : "";
      if (target && host.openFile) void host.openFile(target, typeof event.params.startLine === "number" ? event.params.startLine : undefined, typeof event.params.endLine === "number" ? event.params.endLine : undefined);
      return;
    }
    if (event.type === "CopyText") {
      const text = typeof event.params.text === "string" ? event.params.text : "";
      void experimental_copyToClipboard({ text }).catch(() => navigator.clipboard?.writeText?.(text));
      return;
    }
    if (event.type === "OpenPage") {
      const pageId = typeof event.params.pageId === "string" ? event.params.pageId.trim() : "";
      const versionId = typeof event.params.versionId === "string" ? event.params.versionId.trim() : "";
      if (!pageId) return;
      if (UUID.test(pageId)) panel.openTab({ tab: PAGE_THREAD_TAB, title: "Page", params: { pageId, ...(UUID.test(versionId) ? { versionId } : {}) } });
      else navigate.toPluginPanel("pages", { subPath: pageId });
      return;
    }
    if (event.type === "OpenThread") {
      const targetThreadId = typeof event.params.threadId === "string" ? event.params.threadId.trim() : "";
      if (targetThreadId) navigate.toThread(targetThreadId, event.params.split === true ? { split: true } : undefined);
    }
  }, [host, panel, navigate]);

  const tabClass = (active: boolean) => `inline-flex h-6 cursor-pointer items-center rounded px-2 text-xs font-medium ${active ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"} ${focusRing}`;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="border-b border-border bg-card/50">
        <div className="mx-auto flex h-10 max-w-[760px] items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 items-center gap-2">
            <Icon name="pages/pages" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate text-xs font-medium text-foreground">{basenameOf(path)}</span>
          </div>
          <div className="flex items-center gap-2">
            <div role="tablist" aria-label="View mode" className="inline-flex rounded-md border border-border bg-muted/50 p-0.5">
              <button type="button" role="tab" aria-selected={mode === "preview"} onClick={() => setMode("preview")} className={tabClass(mode === "preview")}>Preview</button>
              <button type="button" role="tab" aria-selected={mode === "source"} onClick={() => setMode("source")} className={tabClass(mode === "source")}>Source</button>
            </div>
            <button
              type="button"
              aria-label="Refresh .openui preview"
              onClick={() => setRefreshNonce((n) => n + 1)}
              className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`}
            >
              <Icon name="ArrowReloadHorizontal" aria-hidden className="size-3.5" />
            </button>
          </div>
        </div>
      </div>

      {mode === "source" ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <Original />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto py-4">
          <div className="mx-auto max-w-[760px] px-4">
            {loading ? (
              <p className="text-xs text-muted-foreground">Loading OpenUI preview...</p>
            ) : error ? (
              <div className="rounded-lg border border-border bg-card p-4 text-xs text-foreground">
                <p className="mb-2 text-destructive">{error}</p>
                <button type="button" onClick={() => setMode("source")} className={`inline-flex cursor-pointer items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-state-hover ${focusRing}`}>
                  View source
                </button>
              </div>
            ) : code !== null ? (
              <>
                {hasRoot === false ? (
                  <div className="mb-3 rounded-lg border border-border bg-card p-3 text-xs text-muted-foreground">
                    Could not render a complete root element from this file. Switch to Source to edit it.
                  </div>
                ) : null}
                <HostContext.Provider value={host}>
                  <MotionBoundary>
                    <SpecRenderer
                      response={code}
                      library={specLibrary}
                      isStreaming={false}
                      onParseResult={(result) => setHasRoot(Boolean(result?.root))}
                      onAction={onAction}
                      toolProvider={tools}
                      refreshNonce={refreshNonce}
                    />
                  </MotionBoundary>
                </HostContext.Provider>
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
