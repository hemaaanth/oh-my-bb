import { useEffect, useState } from "react";
import {
  experimental_copyToClipboard,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  SettingsListItem,
  SettingsListMessage,
  SettingsListRows,
  SettingsSection,
} from "@/components/ui/settings-section";
import type { rpcContract, ShareStatus } from "./contract";
import {
  expiryLabel,
  keepLiveCodes,
  RevokeConfirmation,
  SETTINGS_REFRESH_MS,
  SETUP_PANEL_PATH,
  useShareSignals,
} from "./share-shared";

function SessionShareSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const { openUrl } = useBbNavigate();
  const [shares, setShares] = useState<ShareStatus[]>([]);
  const [message, setMessage] = useState("");
  const [scrubPending, setScrubPending] = useState(false);
  // A rotated code is shown once in this page's memory; the server keeps only its hash.
  const [shownCodes, setShownCodes] = useState<Record<string, string>>({});

  async function refresh() {
    const result = await rpc.call("list", null);
    setShares(result.shares);
    setScrubPending(result.scrubPending === true);
  }

  useEffect(() => {
    void refresh().catch(() => undefined);
    const timer = window.setInterval(
      () => void refresh().catch(() => undefined),
      SETTINGS_REFRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, []);
  useShareSignals(() => void refresh().catch(() => undefined));
  // Forget a code as soon as its share is revoked or ends.
  useEffect(() => setShownCodes((current) => keepLiveCodes(current, shares)), [shares]);

  async function revoke(shareId: string) {
    const result = await rpc.call("revoke", { shareId });
    setMessage(result.warning ?? "Share revoked.");
    await refresh();
  }

  async function rotate(shareId: string) {
    try {
      const { share, warning } = await rpc.call("rotate", { shareId });
      if (share.accessCode) setShownCodes((current) => ({ ...current, [shareId]: share.accessCode! }));
      setMessage(warning ?? "New access code created. The old code no longer works.");
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not rotate the access code.");
    }
  }

  function copy(value: string, label: string) {
    void experimental_copyToClipboard({ text: value }).then((copied) =>
      setMessage(copied ? `${label} copied.` : `Could not copy ${label.toLowerCase()}.`),
    );
  }

  return (
    <div className="space-y-4">
      {scrubPending && (
        <p className="flex gap-2 rounded-md border border-warning/30 bg-warning/10 p-2 text-xs text-warning-text" role="alert">
          <Icon name="Info" className="mt-0.5 size-3.5 shrink-0" />
          Old access codes are still on disk. The database was busy, so Session Share will try again soon.
        </p>
      )}
      <details className="group overflow-hidden rounded-lg border border-border bg-card">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 border-border px-4 py-3 text-sm group-open:border-b [&::-webkit-details-marker]:hidden">
          <span>Shared sessions</span>
          <span className="flex shrink-0 items-center gap-2">
            {shares.length > 0 && (
              <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                {shares.length}
              </span>
            )}
            <Icon name="ChevronDown" className="size-4 transition-transform group-open:rotate-180" />
          </span>
        </summary>

        <div className="px-4 py-3.5">
          <SettingsListRows label="Shared sessions">
            {shares.length === 0 ? (
              <SettingsListMessage>No active shares.</SettingsListMessage>
            ) : (
              shares.map((share) => (
                <SettingsListItem
                  key={share.id}
                  leading={
                    <span
                      className={cn(
                        "size-2 rounded-full",
                        share.ready ? "bg-success" : "bg-muted-foreground/50",
                      )}
                    />
                  }
                  title={share.title}
                  badge={share.mode === "review" ? "Pinpoint review" : "View only"}
                  meta={[
                    share.tunnelMode,
                    !share.ready && "restoring",
                    expiryLabel(share.expiresAt),
                  ]}
                  control={
                    <RevokeConfirmation title={share.title} onConfirm={() => revoke(share.id)}>
                      <Button className="text-destructive hover:text-destructive" size="sm" type="button" variant="ghost">
                        Revoke
                      </Button>
                    </RevokeConfirmation>
                  }
                  description={
                    <div className="mt-2 space-y-2">
                      {share.ready ? (
                        <div className="flex items-center gap-2 rounded-md bg-muted/40 p-2 pl-3 text-foreground">
                          <code className="min-w-0 flex-1 truncate text-xs">
                            {share.publicUrl}
                          </code>
                          <Button
                            aria-label="Copy public link"
                            className="size-7"
                            onClick={() => copy(share.publicUrl, "Link")}
                            size="icon"
                            type="button"
                            variant="ghost"
                          >
                            <Icon name="Copy" />
                          </Button>
                          <Button
                            aria-label="Open public link"
                            className="size-7"
                            onClick={() => openUrl(share.publicUrl)}
                            size="icon"
                            type="button"
                            variant="ghost"
                          >
                            <Icon name="ExternalLink" />
                          </Button>
                        </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">The link appears once the share is Ready.</p>
                      )}
                      {share.access === "invite" ? (
                        <p className="text-xs text-muted-foreground">
                          Personal invite links. Add guests from the thread&apos;s Session Share dialog.
                        </p>
                      ) : (
                        <>
                          {share.lockedUntil !== null && share.lockedUntil > Date.now() && (
                            <p className="flex gap-2 rounded-md border border-warning/30 bg-warning/10 p-2 text-xs text-warning-text" role="alert">
                              <Icon name="Info" className="mt-0.5 size-3.5 shrink-0" />
                              Locked after too many wrong codes. Rotate the code to unlock it now.
                            </p>
                          )}
                          <div className="flex items-center justify-between gap-3 text-xs">
                            <span className="text-muted-foreground">Access code</span>
                            <span className="flex items-center gap-2">
                              {shownCodes[share.id] ? (
                                <button
                                  className="font-mono text-foreground hover:underline"
                                  onClick={() => copy(shownCodes[share.id]!, "Access code")}
                                  title="Shown once. It is not stored."
                                  type="button"
                                >
                                  {shownCodes[share.id]}
                                </button>
                              ) : (
                                <span className="text-muted-foreground">Hidden</span>
                              )}
                              <Button onClick={() => void rotate(share.id)} size="sm" type="button" variant="ghost">
                                <Icon name="RotateCcw" />
                                Rotate code
                              </Button>
                            </span>
                          </div>
                        </>
                      )}
                    </div>
                  }
                />
              ))
            )}
          </SettingsListRows>
        </div>
      </details>
      <p aria-live="polite" className={cn("text-xs text-muted-foreground", !message && "sr-only")}>
        {message}
      </p>
    </div>
  );
}

function SetupGuide() {
  const navigate = useBbNavigate();
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-border bg-card px-3 py-3">
      <div className="min-w-0">
        <p className="text-sm text-foreground">Setup guide</p>
        <p className="mt-0.5 text-xs leading-snug text-muted-foreground">Cloudflare custom hostname, approvals, guests and roles.</p>
      </div>
      <Button onClick={() => navigate.toPluginPanel(SETUP_PANEL_PATH)} size="sm" type="button" variant="outline">Open setup guide</Button>
    </div>
  );
}

export function MoreSettings() {
  return (
    <SettingsSection title="More" bodyClassName="space-y-4 border-0 bg-transparent p-0">
      <SessionShareSettings />
      <SetupGuide />
    </SettingsSection>
  );
}
