import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_Icon as Icon,
  useRealtime,
  useRpc,
  type ExperimentalThreadTabProps,
  type JsonValue,
} from "@get-bb/plugin-sdk/app";
import type {
  browserHandoffRpcContract,
  BrowserLiveState,
} from "../src/browser-handoff-contract";
import { BrowserFrame, ViewerStallNotice } from "./browser-live";
import { acquireDockedBrowser } from "./docked-view";
import { useViewerPopout } from "./viewer-controls";

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function TabIconButton({
  label,
  icon,
  onClick,
  disabled,
}: {
  label: string;
  icon: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-50 ${focusRing}`}
    >
      <Icon name={icon} aria-hidden className="size-3.5" />
    </button>
  );
}

export function BrowserLiveTab({
  threadId,
}: ExperimentalThreadTabProps & { params: JsonValue | null }) {
  const rpc = useRpc<typeof browserHandoffRpcContract>();
  const [view, setView] = useState<BrowserLiveState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => acquireDockedBrowser(threadId), [threadId]);

  const refresh = useCallback(() => {
    setView(null);
    setError(null);
    void rpc
      .call("getBrowserView", { threadId })
      .then(setView)
      .catch(() => setError("Couldn’t load the live view."));
  }, [rpc, threadId]);

  useEffect(refresh, [refresh]);
  useRealtime("browser-view:" + threadId, refresh);

  const change = async (open: boolean) => {
    setBusy(true);
    setError(null);
    try {
      if (open) {
        setView(await rpc.call("openBrowserView", { threadId }));
      } else {
        await rpc.call("closeBrowserView", { threadId });
        setView({ kind: "closed" });
      }
    } catch {
      setError(
        open
          ? "The browser isn’t running. Ask the agent to open it again."
          : "Couldn’t close the view.",
      );
    } finally {
      setBusy(false);
    }
  };

  const watching = view?.kind === "watch" && view.url ? view.url : null;
  const popout = useViewerPopout(frame, watching, attempt);

  const statusText = error
    ? error
    : view === null
      ? "Loading…"
      : watching
        ? "View only"
        : view.kind === "local"
          ? "Live view works on sandbox hosts. On this computer, a browser handoff gives page controls."
          : view.kind === "handoff"
            ? "Use the browser handoff in this chat."
            : busy
              ? "Opening…"
              : "Closed";

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-sm">
      <header className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border px-3 text-xs">
        <Icon name="Globe" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-medium text-foreground">Live browser</span>
        <span
          role={error ? "alert" : undefined}
          className={`min-w-0 flex-1 truncate ${error ? "text-destructive" : "text-muted-foreground"}`}
          title={statusText}
        >
          {statusText}
        </span>
        {watching ? (
          <span className="flex shrink-0 items-center gap-0.5">
            <TabIconButton
              label="Fullscreen"
              icon="Maximize2"
              onClick={() => void frame.current?.requestFullscreen?.().catch(() => {})}
            />
            <TabIconButton
              label="Open in new tab"
              icon="ExternalLink"
              disabled={!popout.canOpen}
              onClick={() => {
                try {
                  popout.open();
                } catch (cause) {
                  setError(
                    cause instanceof Error ? cause.message : "Couldn’t open the session.",
                  );
                }
              }}
            />
            <TabIconButton
              label="Close view"
              icon="X"
              disabled={busy}
              onClick={() => void change(false)}
            />
          </span>
        ) : view?.kind === "closed" ? (
          <TabIconButton
            label="Show live browser"
            icon="Eye"
            disabled={busy}
            onClick={() => void change(true)}
          />
        ) : null}
      </header>
      {watching && popout.stalled ? (
        <ViewerStallNotice
          onOpen={() => {
            try {
              popout.openInBrowser();
            } catch (cause) {
              setError(
                cause instanceof Error ? cause.message : "Couldn’t open the session.",
              );
            }
          }}
          onRetry={() => {
            setError(null);
            setAttempt((n) => n + 1);
          }}
        />
      ) : null}
      <div className="min-h-0 flex-1">
        {watching ? (
          <BrowserFrame key={attempt} url={watching} frameRef={frame} fill />
        ) : (
          <div className="flex h-full items-center justify-center p-4 text-center">
            <div className="max-w-xs space-y-2">
              <p className={`text-xs ${error ? "text-destructive" : "text-muted-foreground"}`}>
                {statusText}
              </p>
              {view?.kind === "closed" ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void change(true)}
                  className={`inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-state-hover disabled:opacity-50 ${focusRing}`}
                >
                  <Icon name="Eye" aria-hidden className="size-3.5" />
                  Show live browser
                </button>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
