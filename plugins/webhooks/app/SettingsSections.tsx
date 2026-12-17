import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Button } from "../components/ui/button.js";
import { PANEL_PATH } from "./data.js";

export function EndpointCredentials() {
  const navigate = useBbNavigate();
  return (
    <section className="space-y-4">
      <h2 className="text-sm font-medium text-foreground">Credentials</h2>
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-border bg-surface-recessed/70 px-3 py-3">
        <div className="min-w-0">
          <p className="text-sm text-foreground">Endpoint authentication</p>
          <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">Manage signing secrets and bearer tokens per endpoint.</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => navigate.toPluginPanel(PANEL_PATH)}>Manage endpoints</Button>
      </div>
    </section>
  );
}

export function SetupSettings() {
  const navigate = useBbNavigate();
  return (
    <section className="space-y-4">
      <h2 className="text-sm font-medium text-foreground">More</h2>
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-border bg-surface-recessed/70 px-3 py-3">
        <div className="min-w-0">
          <p className="text-sm text-foreground">Setup guide</p>
          <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">Connect a sender over public HTTPS.</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: "setup" })}>Open setup guide</Button>
      </div>
    </section>
  );
}
