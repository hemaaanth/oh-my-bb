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

function Command({ children }: { children: string }) {
  return (
    <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-3 text-xs text-foreground"><code>{children}</code></pre>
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
            <p className="text-xs text-muted-foreground">Choose a way in for guests. Session Share never installs a tool or changes your tailnet.</p>
          </div>
        </header>
        <div className="space-y-3">
          <Step label="1. Choose a way in">
            <ul className="list-disc space-y-1 pl-5">
              <li><span className="text-foreground">Cloudflare:</span> a public link. Cloudflare can read the traffic.</li>
              <li><span className="text-foreground">Funnel:</span> a public link through Tailscale Funnel. The relay cannot read the traffic.</li>
              <li><span className="text-foreground">Tailnet:</span> Tailscale Serve. Only people on your tailnet, each let in by their Tailscale login.</li>
            </ul>
            <p>Each way in has its own listener. A share is reachable only through the way in it started with. You approve every public link (Cloudflare or Funnel) in the thread before it opens.</p>
          </Step>

          <Step label="2. Cloudflare">
            <p>Install <code>cloudflared</code> on the BB machine. Set its path in Configuration if it is not on PATH.</p>
            <p>Without a custom hostname, Session Share makes a temporary quick-tunnel address. It can change after a restart; the dialog then says so and you must resend links you have not sent yet. For a stable address, add a custom hostname and named tunnel token in Configuration, and route only the viewer port, not BB.</p>
          </Step>

          <Step label="3. Tailscale on a dedicated node">
            <p>Run BB on its own Tailscale node, or use a tagged node. Session Share uses Serve on port 443 and Funnel on port 8443 of this node. Change them in Configuration (Tailnet (Serve) port, Funnel port). If a port already serves something else, that way in shows as not available, and Session Share leaves it alone. Stop removes only its own handler.</p>
            <p>After a crash, an old Session Share handler can keep the port busy. Check with <code>tailscale serve status</code>, and remove a stale Session Share handler with <code>tailscale serve --https=&lt;port&gt; --set-path=/ off</code>. Then check that Funnel is off with <code>tailscale funnel status</code>. Tailscale leaves Funnel on while other handlers remain on the port.</p>
            <p>In the Tailscale admin console, turn on MagicDNS and HTTPS certificates. Then let the BB user run Serve without sudo:</p>
            <Command>sudo tailscale set --operator=$USER</Command>
            <p>Set the Tailscale path in Configuration if it is not on PATH. Session Share only runs <code>tailscale status</code>, <code>serve</code> and <code>funnel</code>. The listener is a Unix socket that only the BB user can open.</p>
          </Step>

          <Step label="4. Turn on Funnel only if you want it">
            <p>Funnel puts the share on the public internet. It needs the <code>funnel</code> node attribute in your tailnet policy. Leave it off if Tailnet sharing is enough; the dialog then shows Funnel as not available.</p>
            <p>Funnel guests use one-time invite links, like Cloudflare.</p>
          </Step>

          <Step label="5. Run the Require sign-in check">
            <p>Start a Tailnet share. Then check each case:</p>
            <ol className="list-decimal space-y-1 pl-5">
              <li>From a device that is not on the tailnet, or signed out, the link must not load.</li>
              <li>From a tailnet device whose login is not on the guest list, the page must refuse with 403. The refusal shows in the Activity log.</li>
              <li>Add that login as a guest and reload. The page loads. Remove the guest, and the next request is refused.</li>
            </ol>
            <p>The Tailnet listener also refuses Funnel traffic. If case 1 loads anyway, stop the share and check <code>tailscale serve status</code> for a Funnel on the Tailnet port.</p>
          </Step>

          <Step label="6. Guests and roles">
            <p>A Viewer can watch. A Reviewer can also leave Pinpoint feedback. Review needs a compatible Pinpoint installation and a site open in that thread. Session Share never installs or enables Pinpoint. <UrlLink href="/settings/plugins/pinpoint" className="underline">Pinpoint settings</UrlLink></p>
            <p>An invite link is shown once and works once. The secret is after the # in the link, so it is not sent when the page loads. Guest sign-ins survive a restart and end with the share, at most 30 days later. Removing a guest ends their access at once.</p>
            <p>Shares created before version 0.5.0 keep their access code until version 1.0.0, on Cloudflare only. Use Rotate code if that code is lost or the link locks.</p>
          </Step>
        </div>
      </div>
    </div>
  );
}
