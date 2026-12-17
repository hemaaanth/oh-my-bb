import { useEffect, useState } from "react";
import {
  experimental_copyToClipboard,
  UrlLink,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { rpcContract, ShareStatus } from "./contract";
import {
  expiryLabel,
  RevokeConfirmation,
  SETTINGS_REFRESH_MS,
  useShareSignals,
} from "./share-shared";

function SessionShareSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const { openUrl } = useBbNavigate();
  const [shares, setShares] = useState<ShareStatus[]>([]);
  const [message, setMessage] = useState("");

  async function refresh() {
    setShares((await rpc.call("list", null)).shares);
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

  async function revoke(shareId: string) {
    await rpc.call("revoke", { shareId });
    setMessage("Share revoked.");
    await refresh();
  }

  function copy(value: string, label: string) {
    void experimental_copyToClipboard({ text: value }).then((copied) =>
      setMessage(copied ? `${label} copied.` : `Could not copy ${label.toLowerCase()}.`),
    );
  }

  return (
    <div className="space-y-4">
      <details className="group overflow-hidden rounded-md border border-border bg-surface-recessed/70">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 border-border p-3 text-sm group-open:border-b [&::-webkit-details-marker]:hidden">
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

        {shares.length === 0 ? (
          <p className="p-3 text-sm text-muted-foreground">
            No active shares.
          </p>
        ) : (
          <div className="divide-y divide-border">
            {shares.map((share) => {
              return (
                <div className="space-y-3 p-3" key={share.id}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            "size-2 rounded-full",
                            share.ready ? "bg-success" : "bg-muted-foreground/50",
                          )}
                        />
                        <span className="truncate text-sm font-medium">
                          {share.title}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {share.mode === "review" ? "Pinpoint review" : "View only"}
                        {" · "}
                        {share.tunnelMode}
                        {!share.ready && " · restoring"}
                        {" · "}
                        {expiryLabel(share.expiresAt)}
                      </p>
                    </div>
                    <RevokeConfirmation title={share.title} onConfirm={() => revoke(share.id)}>
                      <Button className="text-destructive hover:text-destructive" size="sm" type="button" variant="ghost">
                        Revoke
                      </Button>
                    </RevokeConfirmation>
                  </div>

                  <div className="flex items-center gap-2 rounded-md bg-muted/40 p-2 pl-3">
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
                      disabled={!share.ready}
                      onClick={() => openUrl(share.publicUrl)}
                      size="icon"
                      type="button"
                      variant="ghost"
                    >
                      <Icon name="ExternalLink" />
                    </Button>
                  </div>

                  <div className="flex items-center justify-between gap-3 text-xs">
                    <span className="text-muted-foreground">Access code</span>
                    <button
                      className="font-mono text-foreground hover:underline"
                      onClick={() => copy(share.accessCode, "Access code")}
                      type="button"
                    >
                      {share.accessCode}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </details>
      <p aria-live="polite" className={cn("text-xs text-muted-foreground", !message && "sr-only")}>
        {message}
      </p>
    </div>
  );
}

function SetupGuide() {
  return (
    <details className="group rounded-md border border-border bg-surface-recessed/70 p-3">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-sm [&::-webkit-details-marker]:hidden">
        Setup guide<Icon name="ChevronDown" className="size-4 shrink-0 transition-transform group-open:rotate-180" />
      </summary>
      <div className="mt-3 space-y-3 border-t border-border pt-3 text-sm text-muted-foreground">
        <p>Install cloudflared on the BB server machine. Session Share never downloads or installs it. Set its path in Configuration if it is not on PATH.</p>
        <p>A configured custom hostname is used automatically. Otherwise, Session Share creates a temporary Cloudflare hostname. For a named tunnel, configure its token and route only the isolated viewer port, not BB.</p>
        <p>Open Session Share beside Scripts in a thread&apos;s ⋯ menu. Choose what to share and a duration, then Start sharing. Send the link and access code privately. Stored shares restore after restart; temporary hostnames may change.</p>
        <p>The dialog checks for an active Pinpoint preview and selects Review when one is available. Review requires a compatible Pinpoint installation and a site open in that thread. Session Share never installs or enables Pinpoint. <UrlLink href="/settings/plugins/pinpoint" className="underline">Pinpoint settings</UrlLink></p>
        <p>Access codes remain in the local plugin database so owners can copy them again. Guest cookies expire after four hours or at the share expiry, whichever comes first. Until revoked links have no automatic share expiry.</p>
      </div>
    </details>
  );
}

export function MoreSettings() {
  return (
    <section className="space-y-4">
      <h2 className="text-sm font-medium">More</h2>
      <SessionShareSettings />
      <SetupGuide />
    </section>
  );
}
