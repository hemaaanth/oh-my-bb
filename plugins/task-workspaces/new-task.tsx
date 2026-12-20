import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  experimental_useSidebarThreads as useSidebarThreads,
  useRpc, useSdk, type PluginComposerApi, type PluginRpcResult,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { ActivityMotion } from "@/components/ui/activity-motion";
import { Button } from "@/components/ui/button";
import { COARSE_POINTER_TEXT_BASE_CLASS } from "@/components/ui/coarse-pointer-sizing";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { createBoardTask, type NewTaskPriority, type TaskImageAttachment, type TasksRpc } from "./board-store";
import type { rpcContract } from "./server";
import { DestinationPicker, lastProjectId, rememberDestination, useDestinations } from "./task-destinations";
import { taskProjectName, type Task } from "./task-layout";

type Project = { id: string; name: string; isPersonal: boolean };
type Suggestion = PluginRpcResult<typeof rpcContract.suggestTaskProject>;
type ComposerDraft = PluginComposerApi["draft"];

function useProjectSuggestion(rpc: TasksRpc, text: string) {
  const prompt = text.trim().slice(0, 20_000);
  const [result, setResult] = useState<Suggestion>(null);
  const [routedProject, setRoutedProject] = useState(lastProjectId);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (prompt.length < 10) {
      setResult(null);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    const timer = setTimeout(() => {
      void rpc.call("suggestTaskProject", { prompt }).then(
        (suggestion) => {
          if (!active) return;
          setResult(suggestion);
          // Keep the project through short edits and temporary routing failures.
          if (suggestion?.suggestion && suggestion.autoApply) setRoutedProject(suggestion.suggestion.id);
        },
        () => { if (active) setResult(null); },
      ).finally(() => { if (active) setLoading(false); });
    }, 500);
    return () => { active = false; clearTimeout(timer); };
  }, [rpc, prompt]);
  return { result, loading, routedProject };
}

const acceptedImage = /^image\/(png|jpe?g|webp|gif)$/i;
const maxImageBytes = 11_000_000;
function readImage(file: File): Promise<TaskImageAttachment | null> {
  // The server accepts up to 15 MB including the data URL's base64 expansion.
  if (!acceptedImage.test(file.type) || file.size > maxImageBytes) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string"
      ? { name: (file.name || "screenshot.png").slice(0, 200), dataUrl: reader.result } : null);
    reader.onerror = reader.onabort = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

function useTaskImages(draft: ComposerDraft | undefined, projectId: string | null) {
  const sdk = useSdk();
  const [images, setImages] = useState<TaskImageAttachment[]>([]);
  const [reading, setReading] = useState(Boolean(draft?.attachments.length));
  const [skipped, setSkipped] = useState(false);
  const [imageError, setImageError] = useState(false);
  useEffect(() => {
    if (!draft?.attachments.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all(draft.attachments.slice(0, 6).map(async (file) => {
      const owner = file.sourceProjectId ?? projectId;
      if (!owner || file.hostId || file.type !== "localImage" || (file.sizeBytes ?? 0) > maxImageBytes) return null;
      try {
        const { bytes, mimeType } = await sdk.projects.attachments.read({ projectId: owner, path: file.path, signal });
        return await readImage(new File([new Uint8Array(bytes)], file.name, { type: mimeType }));
      } catch { return null; }
    })).then((loaded) => {
      if (signal.aborted) return;
      const valid = loaded.filter((item) => item !== null);
      setImages(valid);
      setSkipped(valid.length !== draft.attachments.length);
      setReading(false);
    });
    return () => controller.abort();
  }, [draft, projectId, sdk]);

  async function add(files: File[]) {
    if (reading || !files.length) return;
    setReading(true);
    try {
      const loaded = await Promise.all(files.slice(0, 6 - images.length).map(readImage));
      const valid = loaded.filter((item) => item !== null);
      setImages((current) => [...current, ...valid].slice(0, 6));
      setImageError(valid.length !== files.length);
    } finally { setReading(false); }
  }
  return { images, reading, skipped, imageError, add, remove: (index: number) => setImages((items) => items.filter((_, i) => i !== index)) };
}

export function ComposerTaskDialog({ composer, draft, projectId, onClose }: {
  composer: PluginComposerApi; draft: ComposerDraft; projectId: string | null; onClose: () => void;
}) {
  const { projects } = useSidebarThreads();
  const text = draft.text.trim();
  const [first, ...rest] = text.split(/\r?\n/);
  const longTitle = first.length > 500;
  return <NewTaskDialog
    projects={projects.map((project) => ({ ...project, name: taskProjectName(project) }))}
    initialProjectId={projectId}
    initialTitle={longTitle ? first.slice(0, 100).trimEnd() + "…" : first.trim()}
    initialDescription={longTitle ? text : rest.join("\n").trim()}
    draft={draft}
    onClose={() => {
      onClose();
      // Wait for either the desktop dialog or the compact drawer to release focus.
      setTimeout(() => composer.focus(), 0);
    }}
    onCreated={(skipped) => {
      if (!skipped) {
        // The editor can return a fresh snapshot. Preserve any edits made while creating the task.
        composer.replace((current) => current.text === draft.text
          && JSON.stringify(current.mentions) === JSON.stringify(draft.mentions)
          && JSON.stringify(current.attachments) === JSON.stringify(draft.attachments)
          ? { text: "", mentions: [], attachments: [] } : current);
      }
      toast.success("Task created");
    }}
  />;
}

type NewTaskProps = {
  projects: readonly Project[];
  initialProjectId: string | null;
  initialTitle?: string;
  initialDescription?: string;
  draft?: ComposerDraft;
  thread?: { id: string; title: string };
  priority?: NewTaskPriority;
  onClose: () => void;
  onCreated?: (skippedAttachments: boolean) => void;
  onCreatedAndStartChat?: (task: Task, description?: string) => void;
};

export function NewTaskDialog({
  projects, initialProjectId, initialTitle = "", initialDescription = "", draft,
  thread, priority, onClose, onCreated, onCreatedAndStartChat,
}: NewTaskProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [title, setTitle] = useState(initialTitle);
  const [description, setDescription] = useState(initialDescription);
  const [submitting, setSubmitting] = useState<"task" | "chat" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [selected, setSelected] = useState(initialProjectId);
  const fileInput = useRef<HTMLInputElement>(null);
  const attachments = useTaskImages(draft, initialProjectId);
  const { result, loading, routedProject } = useProjectSuggestion(rpc, `${title}\n\n${description}`);
  const suggestion = result?.suggestion
    ? projects.find((project) => project.id === result.suggestion?.id)
    : result?.noProject ? projects.find((project) => project.isPersonal) : undefined;
  const probability = result?.suggestion?.probability ?? result?.noProject?.probability;
  const projectId = selected ?? projects.find((project) => project.id === routedProject)?.id ?? projects[0]?.id ?? "";
  const options = useDestinations(rpc, projectId);
  const { destination } = options;
  const busy = submitting !== null;
  const canStartChat = !thread && Boolean(onCreatedAndStartChat);
  const primaryLabel = canStartChat ? "Create & start chat" : "Create task";
  const primaryBusy = submitting === "chat" || (!canStartChat && busy);
  const lengthError = title.trim().length > 500 ? "Shorten the title to 500 characters or fewer."
    : description.trim().length > 50_000 ? "Shorten the details to 50,000 characters or fewer." : null;
  const error = lengthError || failure || options.error;
  const canSubmit = Boolean(title.trim() && !lengthError && destination && projects.some((p) => p.id === projectId) && !busy && !attachments.reading);

  function chooseProject(id: string) {
    if (!projects.some((project) => project.id === id)) return;
    setSelected(id);
    options.setChosen(null);
    setFailure(null);
  }

  async function submit(startChat: boolean) {
    if (!canSubmit || !destination) return;
    setSubmitting(startChat ? "chat" : "task");
    setSelected(projectId);
    options.setChosen(destination.id);
    setFailure(null);
    let created;
    try {
      created = await createBoardTask(rpc, projectId, destination.id, title.trim(), {
        threadId: thread?.id, priority, description, images: attachments.images,
      });
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
      setSubmitting(null);
      if (destination.provider === "github" || destination.provider === "linear") options.refresh();
      return;
    }
    rememberDestination(projectId, destination.id);
    onClose();
    onCreated?.(attachments.skipped);
    if (startChat) onCreatedAndStartChat?.(created, created.description ?? (description.trim() || undefined));
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto" onCloseAutoFocus={draft ? (event) => event.preventDefault() : undefined}>
      <form aria-busy={busy} onSubmit={(event) => { event.preventDefault(); void submit(canStartChat); }}>
        <fieldset disabled={busy} className="grid min-w-0 gap-3">
          <DialogHeader>
            <DialogTitle>{priority === "urgent" ? "New task in Now" : "New task"}</DialogTitle>
            {thread
              ? <DialogDescription className="flex min-w-0 items-center gap-1.5">
                  <Icon name="MessageSquare" className="size-3.5 shrink-0" aria-hidden />
                  <span className="sr-only">Links the chat</span><span className="truncate"><span data-bb-demo-sensitive>{thread.title}</span></span>
                </DialogDescription>
              : <DialogDescription className="sr-only">Name the task, add details or screenshots, then choose its project and source.</DialogDescription>}
          </DialogHeader>
          <Input data-bb-demo-sensitive autoFocus aria-label="Task title" placeholder="Task title" value={title} onChange={(event) => setTitle(event.target.value)} />
          <textarea
            data-bb-demo-sensitive
            aria-label="Task details"
            placeholder="Add details, context, or paste screenshots…"
            rows={3}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            onPaste={(event) => {
              const files = Array.from(event.clipboardData.files).filter((file) => acceptedImage.test(file.type));
              if (files.length) {
                event.preventDefault();
                void attachments.add(files);
              }
            }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                void submit(canStartChat);
              }
            }}
            className={`min-h-[4.5rem] w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm leading-5 placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${COARSE_POINTER_TEXT_BASE_CLASS}`}
          />
          {attachments.images.length ? <div className="flex flex-wrap gap-2">
            {attachments.images.map((image, index) => <div key={index} className="relative h-12 w-16 overflow-hidden rounded-md border border-border bg-muted/40">
              <img data-bb-demo-sensitive src={image.dataUrl} alt={image.name} className="size-full object-cover" />
              <button type="button" data-bb-demo-label aria-label={`Remove ${image.name}`} onClick={() => attachments.remove(index)}
                className="absolute right-0.5 top-0.5 inline-flex size-4 items-center justify-center rounded-full bg-black/75 text-white opacity-80 hover:opacity-100">
                <Icon name="X" className="size-2.5" aria-hidden />
              </button>
            </div>)}
          </div> : null}
          {attachments.skipped ? <p role="status" className="text-xs text-muted-foreground">
            Some files couldn’t be added. Only the screenshots shown here will be included. Your original draft will stay in the composer.
          </p> : null}
          {attachments.imageError ? <p role="alert" className="text-xs text-destructive">Couldn’t add every image. Choose up to six PNG, JPEG, WebP or GIF files under 11 MB each.</p> : null}
          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            <div className="grid min-w-0 gap-1.5">
              <span className="text-xs text-muted-foreground">BB project</span>
              <Select value={projectId} onValueChange={chooseProject} onOpenChange={(open) => { if (open) setSelected(projectId); }} disabled={busy}>
                <SelectTrigger data-bb-demo-sensitive aria-label="BB project"><SelectValue placeholder="Choose a project" /></SelectTrigger>
                <SelectContent>{projects.map((project) => <SelectItem key={project.id} value={project.id}><span data-bb-demo-sensitive>{project.name}</span></SelectItem>)}</SelectContent>
              </Select>
            </div>
            <DestinationPicker options={options} disabled={busy} onOpen={() => setSelected(projectId)} onChoose={(id) => {
              setSelected(projectId);
              options.setChosen(id);
              setFailure(null);
            }} />
          </div>
          {error ? <div role="alert" className="flex items-start gap-2 text-sm text-destructive">
            <Icon name="AlertCircle" className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 break-words" data-bb-demo-sensitive>{error}</span>
            {options.error && !lengthError ? <button type="button" className="shrink-0 font-medium underline" onClick={options.refresh}>Retry</button> : null}
          </div> : null}
          <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple className="hidden"
            onChange={(event) => {
              if (event.target.files) void attachments.add(Array.from(event.target.files));
              event.target.value = "";
            }} />
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <ActionHint label={attachments.images.length >= 6 ? "Max 6 screenshots" : "Attach screenshot"} align="left"><Button type="button" size="icon" variant="ghost" aria-label="Attach screenshot"
              disabled={attachments.reading || attachments.images.length >= 6} className="size-8 text-muted-foreground" onClick={() => fileInput.current?.click()}>
              <ActivityMotion motion="spin" active={attachments.reading} icon={attachments.reading ? "Loading" : "Paperclip"} className="size-4" aria-hidden />
            </Button></ActionHint>
            <div role="status" className="order-first flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground empty:hidden sm:order-none sm:w-auto sm:flex-1">
              {loading ? <span className="flex items-center gap-1.5"><span aria-hidden className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary" />Jev is finding the right project…</span>
                : suggestion ? <>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${suggestion.id === projectId ? "bg-success" : "bg-primary"}`} />
                    <span className="truncate">{suggestion.id !== projectId ? "Jev suggests " : !selected && result?.autoApply ? "Jev chose " : "Jev agrees with "}
                      <span data-bb-demo-sensitive className="font-medium text-foreground">{suggestion.name}</span>
                    </span>
                    {probability !== undefined ? <span className="shrink-0 text-[10px] tabular-nums text-subtle-foreground">{Math.round(probability * 100)}%</span> : null}
                  </span>
                  {suggestion.id !== projectId ? <button type="button" className="font-medium text-foreground underline-offset-2 hover:underline" onClick={() => chooseProject(suggestion.id)}>Use suggestion</button> : null}
                </> : null}
            </div>
            <div className="ms-auto flex items-center gap-2">
              {canStartChat ? <ActionHint label="Create task">
                <Button type="button" size="icon" variant="ghost" disabled={!canSubmit} aria-label="Create task"
                  onClick={() => void submit(false)} className="size-8 text-muted-foreground hover:text-foreground">
                  <ActivityMotion motion="spin" active={submitting === "task"} icon={submitting === "task" ? "Loading" : "Check"} className="size-4" aria-hidden />
                </Button>
              </ActionHint> : null}
              <ActionHint label={canStartChat ? primaryLabel : null}>
                <Button type="submit" size={canStartChat ? "icon" : "sm"} disabled={!canSubmit}
                  aria-label={primaryLabel} className={canStartChat ? "size-8" : "h-8"}>
                  <ActivityMotion motion="spin" active={primaryBusy}
                    icon={primaryBusy ? "Loading" : canStartChat ? "MessageSquarePlus" : "Check"} className="size-4" aria-hidden />
                  {canStartChat ? null : "Create task"}
                </Button>
              </ActionHint>
            </div>
          </div>
        </fieldset>
      </form>
    </DialogContent>
  </Dialog>;
}

function ActionHint({ label, align = "right", children }: { label: string | null; align?: "left" | "right"; children: ReactNode }) {
  if (!label) return children;
  return <span className="group/tip relative inline-flex">
    {children}
    <span role="tooltip" className={`pointer-events-none absolute bottom-full ${align === "left" ? "left-0" : "right-0"} z-40 mb-1 hidden whitespace-nowrap rounded border border-border/80 bg-popover px-1.5 py-0.5 text-[11px] leading-4 text-popover-foreground opacity-0 shadow-sm transition-opacity duration-100 sm:block group-hover/tip:opacity-100 group-focus-within/tip:opacity-100`}>
      {label}
    </span>
  </span>;
}
