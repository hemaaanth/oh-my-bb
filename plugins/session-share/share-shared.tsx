import { useEffect, useRef, useState } from "react";
import * as AlertDialogPrimitive from "@radix-ui/react-alert-dialog";
import {
  experimental_usePluginId,
  useRealtime,
  useRealtimeConnectionState,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import type { DetailLevel } from "./contract";

export const SHARE_SIGNAL_CHANNEL = "session-share";
export const OPEN_SHARE = "session-share:open";
export const PANEL_REFRESH_MS = 30_000;
export const SETTINGS_REFRESH_MS = 60_000;
export const PREPARING_REFRESH_MS = 15_000;
/** The hidden nav panel that holds the setup guide. */
export const SETUP_PANEL_PATH = "setup";

/** What a guest sees at each detail level. */
export const DETAIL_LEVELS: readonly { level: DetailLevel; label: string; hint: string }[] = [
  { level: "messages", label: "Messages", hint: "User and agent messages only." },
  { level: "tools", label: "Tools", hint: "Plus short tool summaries: the tool and its file or command. No tool output." },
  { level: "changes", label: "Changes", hint: "Plus compact diffs of the code changes." },
];

export function detailLabel(level: DetailLevel): string {
  return DETAIL_LEVELS.find((entry) => entry.level === level)?.label ?? "Messages";
}

export interface OpenShareRequest {
  threadId: string;
  returnFocusTo: HTMLElement | null;
}

/**
 * Calls `onChange` when the server signals a share change (optionally only for
 * one thread) and after the realtime connection recovers, since signals sent
 * while disconnected are lost.
 */
export function useShareSignals(onChange: () => void, threadId?: string) {
  const latest = useRef(onChange);
  latest.current = onChange;
  useRealtime(SHARE_SIGNAL_CHANNEL, (payload) => {
    if (
      threadId !== undefined &&
      (!payload ||
        typeof payload !== "object" ||
        !("threadId" in payload) ||
        payload.threadId !== threadId)
    ) {
      return;
    }
    latest.current();
  });
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    const previous = previousConnection.current;
    previousConnection.current = connection;
    if (connection === "connected" && previous === "reconnecting") {
      latest.current();
    }
  }, [connection]);
}

export function expiryLabel(expiresAt: number | null): string {
  if (expiresAt === null) return "Until revoked";
  const remainingMinutes = Math.max(
    0,
    Math.ceil((expiresAt - Date.now()) / 60_000),
  );
  if (remainingMinutes >= 24 * 60) {
    return `${Math.ceil(remainingMinutes / (24 * 60))}d`;
  }
  return remainingMinutes >= 60
    ? `${Math.ceil(remainingMinutes / 60)}h`
    : `${remainingMinutes}m`;
}

export function RevokeConfirmation({
  title,
  onConfirm,
  children,
}: {
  title: string;
  onConfirm(): Promise<void>;
  children: React.ReactNode;
}) {
  const pluginId = experimental_usePluginId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const confirmation = useRef({ title, onConfirm });
  const scope = {
    "data-bb-plugin": pluginId,
    "data-bb-plugin-root": "",
    "data-bb-portaled-overlay": "",
  };
  return (
    <AlertDialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (next) confirmation.current = { title, onConfirm };
        setOpen(next);
      }}
    >
      <AlertDialogPrimitive.Trigger asChild>{children}</AlertDialogPrimitive.Trigger>
      <AlertDialogPrimitive.Portal>
        <AlertDialogPrimitive.Overlay {...scope} className="fixed inset-0 z-[70] bg-black/40" />
        <AlertDialogPrimitive.Content
          {...scope}
          className="fixed bottom-0 left-0 z-[71] w-full rounded-t-md border border-border bg-background p-4 text-foreground shadow-lg sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:w-[calc(100%-2rem)] sm:max-w-sm sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-md"
        >
          <AlertDialogPrimitive.Title className="text-sm font-semibold">
            Revoke share?
          </AlertDialogPrimitive.Title>
          <AlertDialogPrimitive.Description className="mt-2 break-words text-sm text-muted-foreground">
            Guests will lose access to “{confirmation.current.title}”. This cannot be undone.
          </AlertDialogPrimitive.Description>
          {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
          <div className="mt-4 flex justify-end gap-2">
            <AlertDialogPrimitive.Cancel asChild>
              <Button variant="outline" disabled={busy}>Cancel</Button>
            </AlertDialogPrimitive.Cancel>
            <Button
              disabled={busy}
              className="text-destructive"
              onClick={() => {
                setBusy(true);
                setError("");
                void confirmation.current
                  .onConfirm()
                  .then(
                    () => setOpen(false),
                    (failure) =>
                      setError(
                        failure instanceof Error
                          ? failure.message
                          : "Could not revoke this share.",
                      ),
                  )
                  .finally(() => setBusy(false));
              }}
            >
              Revoke
            </Button>
          </div>
        </AlertDialogPrimitive.Content>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  );
}
