// Pure-React attachment state, paste/drop handlers, and preview tray for interactive OpenUI cards.
// Keeps zero BB SDK imports so the standalone page bundle stays self-contained; uploads delegate to Host.uploadAttachment.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type InputHTMLAttributes, type ReactNode } from "react";
import { File as FileIcon, Upload, X } from "./icons.generated.js";
import { useHost, type UploadedAttachment } from "./host.js";
import { focusRing } from "./kit.js";
import { Lightbox, lightboxImage } from "./viewer.js";

export type { UploadedAttachment } from "./host.js";

export type ScopeAttachmentsState = {
  items: UploadedAttachment[];
  uploading: number;
  error: string | null;
};

type AttachmentsStore = {
  get: (scope: string) => ScopeAttachmentsState;
  addFiles: (scope: string, files: readonly File[]) => Promise<void>;
  remove: (scope: string, index: number) => void;
  clear: (scope?: string) => void;
  peek: (scope: string) => UploadedAttachment[];
};

const EMPTY_STATE: ScopeAttachmentsState = { items: [], uploading: 0, error: null };

const noopStore: AttachmentsStore = {
  get: () => EMPTY_STATE,
  addFiles: async () => undefined,
  remove: () => undefined,
  clear: () => undefined,
  peek: () => [],
};

export const AttachmentsContext = createContext<AttachmentsStore>(noopStore);

/** Current attachment scope (Form name, Decision name, or "" for FollowUps). */
export const AttachmentScopeContext = createContext<string | null>(null);

export type AttachmentsHandle = {
  getItems: (scope: string) => UploadedAttachment[];
  clear: (scope?: string) => void;
};

function extForMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower === "image/png") return "png";
  if (lower === "image/jpeg" || lower === "image/jpg") return "jpg";
  if (lower === "image/webp") return "webp";
  if (lower === "image/gif") return "gif";
  if (lower === "image/svg+xml") return "svg";
  if (lower === "application/pdf") return "pdf";
  if (lower === "text/plain") return "txt";
  return "bin";
}

/** Gives pasted screenshots without a useful name a unique timestamped filename. */
export function normalizePastedFile(file: File, index: number, now = Date.now()): File {
  const rawName = (file.name || "").trim();
  const isGeneric = !rawName || rawName === "image.png" || rawName === "blob";
  if (!isGeneric) return file;
  const ext = extForMime(file.type || "image/png");
  const prefix = file.type.startsWith("image/") ? "pasted-image" : "pasted-file";
  const name = `${prefix}-${now}${index > 0 ? `-${index + 1}` : ""}.${ext}`;
  try {
    return new File([file], name, { type: file.type, lastModified: file.lastModified || now });
  } catch {
    return file;
  }
}

/** Pulls files/images from a paste event's DataTransfer. */
export function extractClipboardFiles(data: DataTransfer | null | undefined, now = Date.now()): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      if (item?.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(normalizePastedFile(file, files.length, now));
      }
    }
  }
  if (files.length === 0 && data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i++) {
      const file = data.files[i];
      if (file) files.push(normalizePastedFile(file, files.length, now));
    }
  }
  return files;
}

/** Pulls dropped files from a drag/drop DataTransfer. */
export function extractDropFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i++) {
      const file = data.files[i];
      if (file) files.push(file);
    }
    return files;
  }
  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      if (item?.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  return files;
}

export function hasDraggedFiles(data: DataTransfer | null | undefined): boolean {
  if (!data) return false;
  if (data.types && Array.from(data.types).includes("Files")) return true;
  if (data.items && Array.from(data.items).some((item) => item.kind === "file")) return true;
  return Boolean(data.files && data.files.length > 0);
}

function formatSize(bytes: number | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function revokePreview(url: string | undefined): void {
  if (url && url.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }
}

export function AttachmentsProvider({ handleRef, children }: { handleRef?: { current: AttachmentsHandle | null }; children: ReactNode }) {
  const host = useHost();
  const [byScope, setByScope] = useState<Record<string, ScopeAttachmentsState>>({});
  const stateRef = useRef(byScope);
  stateRef.current = byScope;
  const previewsRef = useRef<Set<string>>(new Set());

  useEffect(() => () => {
    for (const url of previewsRef.current) revokePreview(url);
    previewsRef.current.clear();
  }, []);

  const addFiles = useCallback(async (scope: string, files: readonly File[]) => {
    if (!files.length || !host.uploadAttachment) return;
    setByScope((prev) => {
      const cur = prev[scope] ?? EMPTY_STATE;
      return { ...prev, [scope]: { ...cur, uploading: cur.uploading + files.length, error: null } };
    });
    const uploaded: UploadedAttachment[] = [];
    let firstError: string | null = null;
    for (const file of files) {
      try {
        const result = await host.uploadAttachment(file);
        if (result.previewUrl) previewsRef.current.add(result.previewUrl);
        uploaded.push(result);
      } catch (cause) {
        if (!firstError) firstError = cause instanceof Error ? cause.message : "Could not upload attachment.";
      }
    }
    setByScope((prev) => {
      const cur = prev[scope] ?? EMPTY_STATE;
      return {
        ...prev,
        [scope]: {
          items: [...cur.items, ...uploaded],
          uploading: Math.max(0, cur.uploading - files.length),
          error: firstError ?? cur.error,
        },
      };
    });
  }, [host]);

  const remove = useCallback((scope: string, index: number) => {
    setByScope((prev) => {
      const cur = prev[scope];
      if (!cur || index < 0 || index >= cur.items.length) return prev;
      const target = cur.items[index];
      if (target?.previewUrl) {
        revokePreview(target.previewUrl);
        previewsRef.current.delete(target.previewUrl);
      }
      return {
        ...prev,
        [scope]: { ...cur, items: cur.items.filter((_, i) => i !== index), error: null },
      };
    });
  }, []);

  const clear = useCallback((scope?: string) => {
    setByScope((prev) => {
      if (scope === undefined) {
        for (const entry of Object.values(prev)) {
          for (const item of entry.items) {
            if (item.previewUrl) {
              revokePreview(item.previewUrl);
              previewsRef.current.delete(item.previewUrl);
            }
          }
        }
        return {};
      }
      const cur = prev[scope];
      if (!cur) return prev;
      for (const item of cur.items) {
        if (item.previewUrl) {
          revokePreview(item.previewUrl);
          previewsRef.current.delete(item.previewUrl);
        }
      }
      const next = { ...prev };
      delete next[scope];
      return next;
    });
  }, []);

  const get = useCallback((scope: string): ScopeAttachmentsState => byScope[scope] ?? EMPTY_STATE, [byScope]);
  const peek = useCallback((scope: string): UploadedAttachment[] => stateRef.current[scope]?.items ?? [], []);

  useEffect(() => {
    if (!handleRef) return;
    handleRef.current = { getItems: peek, clear };
    return () => { handleRef.current = null; };
  }, [handleRef, peek, clear]);

  const store = useMemo<AttachmentsStore>(() => ({ get, addFiles, remove, clear, peek }), [get, addFiles, remove, clear, peek]);
  return <AttachmentsContext.Provider value={store}>{children}</AttachmentsContext.Provider>;
}

export function useScopeAttachments(scope: string): ScopeAttachmentsState & {
  supported: boolean;
  addFiles: (files: readonly File[]) => Promise<void>;
  remove: (index: number) => void;
} {
  const host = useHost();
  const store = useContext(AttachmentsContext);
  const state = store.get(scope);
  return {
    ...state,
    supported: Boolean(host.uploadAttachment),
    addFiles: (files) => store.addFiles(scope, files),
    remove: (index) => store.remove(scope, index),
  };
}

/** Paste handler for any Input or TextArea nested inside an AttachmentScopeContext. */
export function useFieldPaste(disabled: boolean): ((event: ClipboardEvent<HTMLElement>) => void) | undefined {
  const host = useHost();
  const scope = useContext(AttachmentScopeContext);
  const store = useContext(AttachmentsContext);
  if (disabled || scope === null || !host.uploadAttachment) return undefined;
  return (event: ClipboardEvent<HTMLElement>) => {
    const files = extractClipboardFiles(event.clipboardData);
    if (!files.length) return;
    const hasText = Boolean(event.clipboardData?.getData("text/plain"));
    if (!hasText) event.preventDefault();
    void store.addFiles(scope, files);
  };
}

/** Drag-and-drop, paste, and file-picker helpers for an interactive Form, FollowUps, or Decision card. */
export function useAttachmentDropZone(scope: string, disabled: boolean) {
  const host = useHost();
  const store = useContext(AttachmentsContext);
  const [dragging, setDragging] = useState(false);
  const depthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const enabled = !disabled && Boolean(host.uploadAttachment);

  const onDragEnter = useCallback((event: DragEvent<HTMLElement>) => {
    if (!enabled || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    depthRef.current += 1;
    setDragging(true);
  }, [enabled]);

  const onDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (!enabled || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    if (!dragging) setDragging(true);
  }, [enabled, dragging]);

  const onDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
    if (!enabled) return;
    if (depthRef.current > 0) depthRef.current -= 1;
    if (depthRef.current === 0) setDragging(false);
  }, [enabled]);

  const onDrop = useCallback((event: DragEvent<HTMLElement>) => {
    if (!enabled) return;
    const files = extractDropFiles(event.dataTransfer);
    depthRef.current = 0;
    setDragging(false);
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    void store.addFiles(scope, files);
  }, [enabled, scope, store]);

  const onPaste = useCallback((event: ClipboardEvent<HTMLElement>) => {
    if (!enabled) return;
    const files = extractClipboardFiles(event.clipboardData);
    if (!files.length) return;
    const hasText = Boolean(event.clipboardData?.getData("text/plain"));
    if (!hasText) event.preventDefault();
    event.stopPropagation();
    void store.addFiles(scope, files);
  }, [enabled, scope, store]);

  const openPicker = useCallback(() => {
    if (!enabled) return;
    fileInputRef.current?.click();
  }, [enabled]);

  const fileInputProps: InputHTMLAttributes<HTMLInputElement> = {
    type: "file",
    multiple: true,
    className: "sr-only",
    tabIndex: -1,
    "aria-hidden": true,
    onChange: (event) => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = "";
      if (files.length) void store.addFiles(scope, files);
    },
  };

  return {
    enabled,
    dragging,
    dropProps: enabled ? { onDragEnter, onDragOver, onDragLeave, onDrop } : {},
    onPaste: enabled ? onPaste : undefined,
    openPicker,
    fileInputRef,
    fileInputProps,
  };
}

/** Compact attach trigger button (opens native file picker). */
export function AttachButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      title="Attach image or file (or paste / drop)"
      aria-label="Attach image or file"
      className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-input px-2 text-xs text-muted-foreground transition-colors enabled:hover:bg-state-hover enabled:hover:text-foreground disabled:cursor-default disabled:opacity-50 ${focusRing}`}
    >
      <Upload className="size-3.5 shrink-0" aria-hidden />
      <span>Attach</span>
    </button>
  );
}

/** Thumbnails and file chips for uploaded attachments inside an interactive card. */
export function AttachmentTray({ scope, disabled }: { scope: string; disabled: boolean }) {
  const { items, uploading, error, remove } = useScopeAttachments(scope);
  const [preview, setPreview] = useState<UploadedAttachment | null>(null);
  if (items.length === 0 && uploading === 0 && !error) return null;
  return (
    <div className="flex flex-col gap-1.5" aria-label="Attachments">
      {items.length > 0 || uploading > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {items.map((item, index) => {
            const size = formatSize(item.sizeBytes);
            const isImage = item.type === "localImage" && Boolean(item.previewUrl);
            return (
              <div key={`${item.path}:${index}`} className="group/att relative inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs text-foreground">
                {isImage ? (
                  <button
                    type="button"
                    onClick={() => setPreview(item)}
                    aria-label={`Preview ${item.name}`}
                    className={`flex items-center gap-1.5 cursor-pointer rounded-sm text-left ${focusRing}`}
                  >
                    <img src={item.previewUrl} alt={item.name} className="size-7 shrink-0 rounded object-cover" />
                    <span className="max-w-36 truncate">{item.name}</span>
                  </button>
                ) : (
                  <span className="flex items-center gap-1.5 min-w-0">
                    <FileIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="max-w-44 truncate">{item.name}</span>
                  </span>
                )}
                {size ? <span className="shrink-0 text-muted-foreground tabular-nums">{size}</span> : null}
                {!disabled ? (
                  <button
                    type="button"
                    aria-label={`Remove ${item.name}`}
                    onClick={() => remove(index)}
                    className={`inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`}
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                ) : null}
              </div>
            );
          })}
          {uploading > 0 ? (
            <span role="status" className="text-xs text-muted-foreground">
              Uploading {uploading === 1 ? "file" : `${uploading} files`}…
            </span>
          ) : null}
        </div>
      ) : null}
      {error ? <p role="alert" className="m-0 text-xs text-destructive">{error}</p> : null}
      <Lightbox open={Boolean(preview?.previewUrl)} onClose={() => setPreview(null)} label={preview?.name ?? "Attachment"}>
        {preview?.previewUrl ? <img src={preview.previewUrl} alt={preview.name} className={lightboxImage} /> : null}
      </Lightbox>
    </div>
  );
}
