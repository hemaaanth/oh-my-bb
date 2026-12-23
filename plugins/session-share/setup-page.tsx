import { UrlLink } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";

function Step({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2 rounded-lg border border-border bg-card px-4 py-3">
      <h2 className="text-sm font-medium text-foreground">{label}</h2>
      <div className="space-y-2 text-sm leading-relaxed text-muted-foreground">{children}</div>
    </section>
  );
}

/** The setup guide. A hidden nav panel, linked from settings and from "not available" warnings. */
export function SetupPage() {
  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-[760px] px-4 pb-4 pt-4 md:pt-5">
        <header className="mb-4 flex items-center gap-3">
          <Icon name="session-share/share" aria-hidden className="size-6 text-foreground" />
          <div>
            <h1 className="text-base font-semibold text-foreground">Set up Session Share</h1>
            <p className="text-xs text-muted-foreground">Share threads through Cloudflare Tunnel. Session Share never installs a tool.</p>
          </div>
        </header>
        <div className="space-y-3">
          <Step label="1. Cloudflare">
            <p>Install <code>cloudflared</code> on the BB machine. Set its path in Configuration if it is not on PATH. Without it, the dialog shows Cloudflare as not available.</p>
            <p>Without a custom hostname, Session Share makes a temporary quick-tunnel address. It can change after a restart; the dialog then says so and you must resend links you have not sent yet. For a stable address, add a custom hostname and named tunnel token in Configuration, and route only the viewer port, not BB.</p>
            <p>Quick and custom tunnels each have their own listener. A share is reachable only through the way in it started with. Cloudflare can read the traffic.</p>
          </Step>

          <Step label="2. Approve each start">
            <p>Every share is a public link. You approve each start in the thread composer before it opens. No answer in 5 minutes means no.</p>
          </Step>

          <Step label="3. Guests and roles">
            <p>A Viewer can watch. A Reviewer can also leave Pinpoint feedback. Review needs a compatible Pinpoint installation and a site open in that thread. Session Share never installs or enables Pinpoint. <UrlLink href="/settings/plugins/pinpoint" className="underline">Pinpoint settings</UrlLink></p>
            <p>An invite link is shown once and works once. The secret is after the # in the link, so it is not sent when the page loads. Guest sign-ins survive a restart and end with the share, at most 30 days later. Removing a guest ends their access at once.</p>
            <p>Shares created before version 0.5.0 keep their access code until version 1.0.0. Use Rotate code if that code is lost or the link locks.</p>
          </Step>
        </div>
      </div>
    </div>
  );
}
