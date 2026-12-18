import { useCallback, useMemo, useRef, useState } from "react";
import { BuiltinActionType, type ActionEvent, type ParseResult } from "@openuidev/react-lang";
import type { JsonValue, PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { AppBlock } from "./apps/AppBlock.js";
import { ADDITIONAL_COMMENTS_FIELD, formFields, replyParts, type FormFields } from "./spec/answers.js";
import { AttachmentsProvider, type AttachmentsHandle } from "./spec/attachments.js";
import { specLibrary } from "./spec/catalog.js";
import { HostContext } from "./spec/host.js";
import { SentContext } from "./spec/kit.js";
import { MotionBoundary } from "./spec/motion.js";
import { SpecRenderer } from "./spec/SpecRenderer.js";
import { useBbHost, useBbTools } from "./specHost.js";
import { QuietLine, focusRing, messageOf } from "./ui.js";

export const ASK_RENDERER_ID = "page-ask";

type AskPayload = { language: "openui-lang" | "app"; code: string };

function isAskPayload(value: unknown): value is AskPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (record.language === "openui-lang" || record.language === "app")
    && typeof record.code === "string"
    && record.code.trim().length > 0;
}

function extractValues(event: ActionEvent): Record<string, unknown> {
  const formState = event.formState as Record<string, unknown> | undefined;
  if (!formState || typeof formState !== "object") return {};
  const named = event.formName && formState[event.formName] && typeof formState[event.formName] === "object"
    ? { [event.formName]: formState[event.formName] }
    : formState;
  const values: Record<string, unknown> = {};
  for (const entries of Object.values(named)) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
    for (const [key, item] of Object.entries(entries as Record<string, unknown>)) {
      if (item && typeof item === "object" && !Array.isArray(item) && "value" in item) {
        const raw = (item as { value?: unknown }).value;
        if (raw !== undefined) {
          values[key === ADDITIONAL_COMMENTS_FIELD ? "additionalComments" : key] = raw;
        }
      }
    }
  }
  return values;
}

const skipButton = `inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-border bg-transparent px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:cursor-default disabled:opacity-50 ${focusRing}`;

/** Blocking interactive UI prompt rendered in the composer slot for `page_ask`. */
export function AskPicker({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const payload = isAskPayload(interaction.payload) ? interaction.payload : null;
  const blockKey = `bb.pages.ask:${interaction.id}`;
  const host = useBbHost("chat", { threadId: interaction.threadId, blockKey, appsReady: true });
  const tools = useBbTools(interaction.threadId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fields = useRef<FormFields>(new Map());
  const attachmentsRef = useRef<AttachmentsHandle | null>(null);

  const submitAnswer = useCallback(async (value: JsonValue) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await submit(value);
    } catch (cause) {
      setError(messageOf(cause, "Could not submit your answer."));
    } finally {
      setBusy(false);
    }
  }, [busy, submit]);

  const onSkip = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await cancel();
    } catch (cause) {
      setError(messageOf(cause, "Could not cancel."));
    } finally {
      setBusy(false);
    }
  }, [busy, cancel]);

  const sentValue = useMemo(() => ({ sent: {}, unlock: () => undefined, cancel: () => { void onSkip(); } }), [onSkip]);

  const onParseResult = useCallback((result: ParseResult | null) => {
    fields.current = formFields(result);
  }, []);

  const onAction = useCallback((event: ActionEvent) => {
    if (event.type === BuiltinActionType.OpenUrl) {
      host.openUrl(String(event.params.url ?? ""));
      return;
    }
    if (event.type === "OpenFile") {
      const path = typeof event.params.path === "string" ? event.params.path : "";
      const startLine = typeof event.params.startLine === "number" ? event.params.startLine : undefined;
      const endLine = typeof event.params.endLine === "number" ? event.params.endLine : undefined;
      if (path && host.openFile) void host.openFile(path, startLine, endLine);
      return;
    }
    if (event.type !== BuiltinActionType.ContinueConversation) return;
    const { text } = replyParts(event, fields.current);
    const scope = event.formName ?? "";
    const uploaded = attachmentsRef.current?.getItems(scope) ?? [];
    const attachments = uploaded.map(({ type, path, name, mimeType, sizeBytes, sourceProjectId }) => ({
      type,
      path,
      name,
      ...(mimeType ? { mimeType } : {}),
      ...(sizeBytes ? { sizeBytes } : {}),
      ...(sourceProjectId ? { sourceProjectId } : {}),
    }));
    const baseSummary = text || event.humanFriendlyMessage || (attachments.length ? `Attached ${attachments.map((a) => a.name).join(", ")}` : "Submitted");
    const summary = attachments.length && text
      ? `${baseSummary} (${attachments.length} ${attachments.length === 1 ? "attachment" : "attachments"})`
      : baseSummary;
    const isDirection = event.params?.direction === true;
    const answer: Record<string, unknown> = {
      summary,
      values: isDirection ? { direction: typeof event.params?.answer === "string" ? event.params.answer : "" } : extractValues(event),
      ...(isDirection ? { direction: true } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(event.humanFriendlyMessage ? { button: event.humanFriendlyMessage } : {}),
    };
    void submitAnswer(JSON.parse(JSON.stringify(answer)) as JsonValue);
  }, [host, submitAnswer]);

  if (!payload) {
    return (
      <div className="flex w-full max-w-[680px] flex-col gap-2 text-[13px]">
        <p role="alert" className="text-sm text-destructive">This interactive prompt is malformed.</p>
        <div>
          <button type="button" className={skipButton} disabled={busy} onClick={() => void onSkip()}>Skip</button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex w-full max-w-[680px] flex-col gap-2 text-[13px]">
      <HostContext.Provider value={host}>
        <MotionBoundary>
          <AttachmentsProvider handleRef={attachmentsRef}>
            <SentContext.Provider value={sentValue}>
              {payload.language === "openui-lang" ? (
                <SpecRenderer
                  response={payload.code}
                  library={specLibrary}
                  isStreaming={false}
                  onParseResult={onParseResult}
                  onAction={onAction}
                  toolProvider={tools}
                />
              ) : (
                <AppBlock
                  html={payload.code}
                  ready
                  stateKey={blockKey}
                  persist={false}
                  onAnswer={(text) => { if (text !== null) void submitAnswer({ text, summary: text }); }}
                />
              )}
            </SentContext.Provider>
          </AttachmentsProvider>
        </MotionBoundary>
      </HostContext.Provider>
      <div className="flex items-center justify-between gap-2">
        {error ? <QuietLine tone="error">{error}</QuietLine> : <span />}
        <button type="button" className={skipButton} disabled={busy} onClick={() => void onSkip()}>Skip</button>
      </div>
    </div>
  );
}
