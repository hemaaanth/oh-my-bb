import { useEffect, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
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
  RevokeConfirmation,
  SETTINGS_REFRESH_MS,
  SETUP_PANEL_PATH,
  useShareSignals,
} from "./share-shared";

function SessionShareSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [shares, setShares] = useState<ShareStatus[]>([]);
  const [message, setMessage] = useState("");

  async function refresh() {
    const result = await rpc.call("list", null);
    setShares(result.shares);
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
    const result = await rpc.call("revoke", { shareId });
    setMessage(result.warning ?? "Share revoked.");
    await refresh();
  }

  return (
    <div className="space-y-4">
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
                    <p className="mt-2 text-xs text-muted-foreground">
                      {share.ready
                        ? "Personal invite links. Add guests from the thread's Session Share dialog."
                        : "You can add guests once the share is Ready."}
                    </p>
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
