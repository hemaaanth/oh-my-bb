// The BB side of spec fences: BB's code and diff viewers, Markdown, links, and the Pages server for
// Query tools and web lookups. The chat fence and the gallery share it; group files only see the Host.
import { useCallback, useMemo, useRef } from "react";
import { Markdown, experimental_Diff as Diff, useBbContext, useBbNavigate, useRpc, useSdk, useSettings, type ExperimentalLiveFileTarget } from "@get-bb/plugin-sdk/app";
import type { PagesRpc, SpecResult } from "../contract.js";
import { CodeFrame, type Host, type UploadedAttachment } from "./spec/host.js";
import type { Tools } from "./spec/kit.js";
import { specTools } from "./spec/tools.js";
import { NativeCode } from "./NativeCode.js";
import { hostResources } from "./spec/resources.js";
import { NativeApp } from "./apps/NativeApp.js";

// BB's `*` scrollbar-color reaches into the viewer's shadow DOM and turns off its hidden scrollbar, so the
// system bar shows and reserves a gutter on the right. Reset it, and drop the bottom padding kept for that bar.
const noIdleScrollbar = "[--diffs-overflow-override:auto] [--diffs-scrollbar-gutter-override:0px] [&_*]:[scrollbar-color:auto]";
const unwrap = (result: SpecResult): unknown => { if (result.ok) return result.data; throw new Error(result.message); };

export function useBbHost(kind: Host["kind"], scope: { threadId?: string; blockKey?: string; appsReady?: boolean } = {}): Host {
  const rpc = useRpc<PagesRpc>();
  const sdk = useSdk();
  const bbContext = useBbContext();
  const navigate = useBbNavigate();
  const { threadId, blockKey = null, appsReady = true } = scope;
  const settings = useSettings();
  const animations = !settings.isLoading && settings.values?.animations !== false;
  const projectIdRef = useRef<{ threadId: string; projectId: string } | null>(null);
  const uploadAttachment = useMemo(() => {
    if (kind !== "chat" || !threadId) return undefined;
    return async (file: File): Promise<UploadedAttachment> => {
      let projectId = bbContext.threadId === threadId ? bbContext.projectId : null;
      if (!projectId && projectIdRef.current?.threadId === threadId) {
        projectId = projectIdRef.current.projectId;
      }
      if (!projectId) {
        const thread = await sdk.threads.get({ threadId });
        projectId = thread.projectId;
        projectIdRef.current = { threadId, projectId };
      }
      const filename = file.name?.trim() || (file.type?.startsWith("image/") ? `pasted-image-${Date.now()}.png` : `attachment-${Date.now()}`);
      const uploaded = await sdk.projects.attachments.upload({
        projectId,
        clientFile: file,
        filename,
        ...(file.type ? { mimeType: file.type } : {}),
      });
      const isImage = uploaded.type === "localImage" || file.type.startsWith("image/");
      const previewUrl = isImage && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : undefined;
      return {
        type: uploaded.type,
        path: uploaded.path,
        name: uploaded.name || filename,
        ...(uploaded.mimeType ? { mimeType: uploaded.mimeType } : file.type ? { mimeType: file.type } : {}),
        ...(uploaded.sizeBytes ? { sizeBytes: uploaded.sizeBytes } : file.size ? { sizeBytes: file.size } : {}),
        ...(uploaded.sourceProjectId ? { sourceProjectId: uploaded.sourceProjectId } : {}),
        ...(previewUrl ? { previewUrl } : {}),
      };
    };
  }, [kind, threadId, bbContext.threadId, bbContext.projectId, sdk]);
  const resources = useMemo(() => hostResources(
    async (src) => {
      if (!threadId) throw new Error("A local asset needs a thread.");
      return unwrap(await rpc.call("specTool", { threadId, tool: "asset", args: { path: src } }));
    },
    async (src) => unwrap(await rpc.call("specWeb", { method: "image", input: { url: src } })),
  ), [rpc, threadId]);
  const loadText = useCallback(async (src: string): Promise<string> => {
    if (!threadId) throw new Error("A local source file needs a thread.");
    const data = unwrap(await rpc.call("specTool", { threadId, tool: "read_text", args: { path: src } }));
    if (typeof data !== "string") throw new Error("Source text has an invalid response.");
    return data;
  }, [rpc, threadId]);
  return useMemo(() => ({
    kind,
    threadId: threadId ?? null,
    blockKey,
    appsReady,
    App: NativeApp,
    SourceCode: NativeCode,
    Diff: ({ patch, path }) => <CodeFrame label={path} text={patch}><Diff patch={patch} path={path} overflow="wrap" className={noIdleScrollbar} /></CodeFrame>,
    Markdown: ({ content }) => <Markdown content={content} />,
    web: async (method, input) => unwrap(await rpc.call("specWeb", { method, input })),
    ...resources,
    loadText,
    animations,
    // Only web links open: the URL comes from model output.
    openUrl: (url) => { if (/^https?:\/\//iu.test(url) && !navigate.openUrl(url)) window.open(url, "_blank", "noopener,noreferrer"); },
    openFile: !threadId ? null : async (path, startLine, endLine) => {
      const target = unwrap(await rpc.call("specTool", { threadId, tool: "file_target", args: { path } })) as ExperimentalLiveFileTarget;
      const location = startLine ? endLine ? { kind: "range" as const, startLine, endLine } : { kind: "line" as const, line: startLine, column: null } : null;
      return navigate.experimental_openFilePreview({ target, location });
    },
    replies: true,
    ...(uploadAttachment ? { uploadAttachment } : {}),
  }), [kind, rpc, navigate, resources, animations, threadId, blockKey, appsReady, loadText, uploadAttachment]);
}

export const MIN_POLL_SECONDS = 5;
export const MIN_POLL_MS = MIN_POLL_SECONDS * 1_000;
export const READ_ONLY_TOOLS = new Set(specTools.filter((tool) => tool.annotations?.readOnlyHint !== false).map((tool) => tool.name));
export const MUTATION_TOOLS = new Set(specTools.filter((tool) => tool.annotations?.readOnlyHint === false).map((tool) => tool.name));

export type BbToolsOptions = {
  refreshNonce?: number;
  paused?: boolean;
  visible?: boolean;
  onActivity?: (event: { tool: string; kind: "read" | "write"; at: number }) => void;
  onLoadingChange?: (loading: boolean) => void;
  onSkippedPoll?: () => void;
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The Renderer's toolProvider in chat: each listed tool goes to the Pages server with cooldown, pause, and visibility gating. */
export function useBbTools(threadId: string, options?: BbToolsOptions): Tools {
  const rpc = useRpc<PagesRpc>();
  const refreshNonce = options?.refreshNonce ?? 0;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const cacheRef = useRef(new Map<string, { value: unknown; fetchedAt: number }>());
  const inFlightRef = useRef(new Map<string, Promise<unknown>>());
  const activeCountRef = useRef(0);
  const prevNonceRef = useRef(refreshNonce);

  return useMemo(() => {
    if (prevNonceRef.current !== refreshNonce) {
      prevNonceRef.current = refreshNonce;
      for (const entry of cacheRef.current.values()) entry.fetchedAt = 0;
    }

    const track = async <T,>(work: () => Promise<T>): Promise<T> => {
      if (activeCountRef.current++ === 0) optionsRef.current?.onLoadingChange?.(true);
      try {
        return await work();
      } finally {
        if (--activeCountRef.current === 0) optionsRef.current?.onLoadingChange?.(false);
      }
    };

    return Object.fromEntries(specTools.map(({ name }) => [name, async (args: Record<string, unknown>) => {
      const normalizedArgs = args ?? {};
      if (MUTATION_TOOLS.has(name)) {
        return track(async () => {
          const data = unwrap(await rpc.call("specTool", { threadId, tool: name, args: normalizedArgs }));
          if (name === "kv_set" || name === "kv_delete") {
            for (const [key, entry] of cacheRef.current) {
              if (key.startsWith("kv_get:") || key.startsWith("kv_list:")) entry.fetchedAt = 0;
            }
          }
          optionsRef.current?.onActivity?.({ tool: name, kind: "write", at: Date.now() });
          return data;
        });
      }

      const key = `${name}:${stableJson(normalizedArgs)}`;
      const opts = optionsRef.current;
      const cached = cacheRef.current.get(key);
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (cached && (opts?.paused || opts?.visible === false || hidden)) {
        opts?.onSkippedPoll?.();
        return cached.value;
      }
      if (cached && Date.now() - cached.fetchedAt < MIN_POLL_MS) {
        return cached.value;
      }

      const existing = inFlightRef.current.get(key);
      if (existing) return existing;

      const promise = track(async () => {
        const data = unwrap(await rpc.call("specTool", { threadId, tool: name, args: normalizedArgs }));
        cacheRef.current.set(key, { value: data, fetchedAt: Date.now() });
        optionsRef.current?.onActivity?.({ tool: name, kind: "read", at: Date.now() });
        return data;
      }).finally(() => {
        inFlightRef.current.delete(key);
      });
      inFlightRef.current.set(key, promise);
      return promise;
    }]));
  }, [rpc, threadId, refreshNonce]);
}
