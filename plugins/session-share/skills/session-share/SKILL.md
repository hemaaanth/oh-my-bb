---
name: session-share
description: Create, inspect, and revoke Session Share links for BB threads, and add named guests by one-time invite link.
---

# Session Share

Use `bb session-share` only when the owner intentionally asks to share or revoke a session, or to add a guest. Creating a share starts a Cloudflare tunnel. Never use live public shares as a test fixture.

- `bb session-share start [<thread-id>] [--minutes N|0] [--mode view|review]`
- `bb session-share list`
- `bb session-share status [<thread-id>]`
- `bb session-share guest [<thread-id>] --name <name> [--role viewer|reviewer]`
- `bb session-share guest remove [<thread-id>] <guest-id-or-name>`
- `bb session-share stop [<thread-id>]`

The thread defaults to the current thread. CLI defaults remain View and 60 minutes. Guests see messages only; tool calls and diffs are never sent. `--detail` was removed in 0.13.0 and exits 2. The server removes text that looks like a secret, but that is only a safety net. Zero minutes means Until revoked. `start` waits until the share is Ready, then prints the share's status but no link or secret. No link is shown while it is Preparing. Run `guest` once per person. It prints that person's invite link once. The secret is after `#` and is stored only as a hash, so `list` and `status` cannot show it. The link works once. Opening it spends nothing; the guest clicks Join to use it. Role defaults to `viewer`. A `reviewer` can capture, reply and delete their own open captures in Review mode. Their feedback goes to the agent with no owner approval step. Treat invite links as secrets and send each one only to the named guest.

Sharing uses the owner's Cloudflare custom hostname, and Cloudflare can read the traffic. Without a hostname and tunnel token, `start` fails at once and names the setup guide; do not work around it. Every `start` asks the owner to approve in the thread composer; `start` waits up to 5 minutes, and no answer means no. If you stop waiting, nothing opens. Never answer that confirm for the owner. `status` shows whether sharing is available and why not. If `start` times out before Ready, the share keeps checking; run `status` later to see when it is Ready.

`guest remove` ends that one guest's access at once, including their live stream, preview and unused link; other guests stay in. In Review mode it also renews the Pinpoint guest pass, so the removed guest's later Pinpoint calls are not stored. `status` shows whether each guest joined.

Shares made before 0.5.0 used an access code. 0.11.0 revokes them on load.

Set the existing `cloudflaredPath`, `viewerPort`, `customHostname` and secret `tunnelToken` in native Configuration. Session Share does not install cloudflared or change ingress. Never route a tunnel to the BB server.

View works without Pinpoint. Review is an explicit optional integration that requires Pinpoint 0.3.3 or newer and an existing live target in the selected thread. Do not install, enable or probe another plugin on startup. See the package README and the Setup guide page (linked from settings) for lifecycle, setup and storage limits.
