Give named guests a temporary, private view of a BB session without exposing BB's server.

## Share a conversation

Open Session Share beside Scripts in a thread's **⋯ menu**. A compact dialog offers Conversation or Pinpoint review and a duration. Every link uses your configured custom hostname. An active Pinpoint preview selects Review by default. If Pinpoint is inactive, open it manually before choosing Review. Conversation mode renders the session in a separate guest viewer. Guests see the agent's reply while it is being written. Choose an expiry or revoke access yourself. Add each guest by name and role, Viewer or Reviewer. Each guest gets a personal link, shown once. The link works once, for one person. Opening it spends nothing; the guest clicks Join to use it. Send each link privately. Guest sessions survive a plugin restart and end at share expiry or after 30 days, whichever comes first. Shares made before 0.5.0 used an access code; 0.11.0 revokes them.

Guests see user messages, agent messages and messages from reviewer guests. Tool calls, tool output and code changes are never sent, and a guest cannot ask for them. Before anything leaves the plugin, the server removes text that looks like a secret: tokens, keys, private key bodies, credential flag values and `.env` values. This is a safety net, not a guarantee; the share dialog says so. Images in messages load only through the guest's own session. BB Pages, OpenUI cards and Pages apps show as "Not shared"; their content is never sent. Review shares made before 0.12.0 end on upgrade.

Remove one guest to end only that guest's access at once. The Guests list shows whether each guest joined.

## Ways in

Every share goes through your named Cloudflare tunnel on your custom hostname. Cloudflare can read this traffic. Without a custom hostname, a tunnel token and cloudflared, sharing is not available; the dialog and the CLI link to the setup guide.

You approve every start in the thread composer before the link opens. No answer in 5 minutes means no. The link stays hidden until a request through your hostname reaches the guest viewer. A slow check never replaces the tunnel or changes the link.

## Review an app

Optional Review mode requires a separately installed Pinpoint 0.3.3 or newer with guest-preview isolation contract v1. Session Share refuses a new Review on an older Pinpoint. Guests see the chat beside the app preview on wide screens, and switch between Chat and Preview on narrow ones. Reviewer guests can capture feedback, reply and delete their own open captures. Their feedback goes to the agent like the owner's, with no extra confirm and no owner approval step. Viewer guests can only look. Reviewer guests can also write in the chat. Every guest page shows each message with the guest's name, and the owner's BB chat shows it as one line: the name and the note, ending with "…" when it is too long. On a child thread whose parent notifications are on, the owner's chat shows no row. The agent does not get these chat messages. Review shares started before 0.14.0 have no chat. Pinpoint rows show which guest did each action. Guests cannot approve, dismiss or submit learning. Each guest has its own preview position and cannot move the owner's panel or another guest. Each review uses its own Pinpoint guest pass, which ends when the share stops. Removing a guest renews the pass, so that guest's later Pinpoint calls are not stored.

Reviewed apps run in opaque sandboxed previews. BB and guest cookies, Authorization headers and plugin tokens are not forwarded. Incompatible older Pinpoint output fails closed. View works without Pinpoint. Session Share never installs or enables another plugin.

## Requirements and private state

Requires BB 0.52.0 or newer, Node 22.15 or newer, and cloudflared installed on the BB server. Cloudflare Tunnel carries the connection. Sharing needs an existing named tunnel, its token and a custom hostname. Session Share does not install cloudflared or change ingress. A fresh install starts no tunnel. No paid model service is required.

Use native Configuration for tunnel settings. The setup guide opens from settings and from the "not available" warning. Invite secrets are stored only as a hash. The tunnel stops when no share is live.
