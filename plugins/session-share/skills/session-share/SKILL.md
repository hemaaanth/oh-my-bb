---
name: session-share
description: Create, inspect, and revoke Session Share links for BB threads, and add named guests by one-time invite link.
---

# Session Share

Use `bb session-share` only when the owner intentionally asks to share or revoke a session, or to add a guest. Creating a share starts a Cloudflare tunnel. Never use live public shares as a test fixture.

- `bb session-share start [<thread-id>] [--minutes N|0] [--mode view|review] [--tunnel quick|custom]`
- `bb session-share list`
- `bb session-share status [<thread-id>]`
- `bb session-share guest [<thread-id>] --name <name> [--role viewer|reviewer]`
- `bb session-share guest remove [<thread-id>] <guest-id-or-name>`
- `bb session-share audit [<thread-id>]`
- `bb session-share rotate [<thread-id>]`
- `bb session-share stop [<thread-id>]`

The thread defaults to the current thread. CLI defaults remain View, Quick and 60 minutes. Zero minutes means Until revoked. `start` prints the public URL but no secret. Run `guest` once per person. It prints that person's invite link once. The secret is after `#` and is stored only as a hash, so `list` and `status` cannot show it. The link works once. Opening it spends nothing; the guest clicks Join to use it. `guest` refuses shares made before 0.5.0, which keep their access code. Role defaults to `viewer`. A `reviewer` can capture, reply and delete their own held captures in Review mode. Treat invite links as secrets and send each one only to the named guest.

Ways in: `quick` and `custom` both use Cloudflare, which can read the traffic. Every `start` asks the owner to approve in the thread composer; `start` waits up to 5 minutes, and no answer means no. If you stop waiting, nothing opens. Never answer that confirm for the owner. `status` shows whether each way in is available and why not. When a quick share gets a new address after a restart, `status` says so; tell the owner to resend links.

`guest remove` ends that one guest's access at once, including their live stream, preview and unused link; other guests stay in. In Review mode it also renews the Pinpoint guest pass, so the removed guest's later Pinpoint calls are not stored. `status` marks guests watching now. `audit` prints the share activity log: starts, stops, expiry, rotation, invites, joins, removals and refused guest actions. It never contains secrets or IP addresses.

Shares made before 0.5.0 keep their access code until 1.0.0. For those shares only, `rotate` prints a new code once and signs out their guests. Invite shares refuse `rotate`.

Set the existing `cloudflaredPath`, `viewerPort`, `customHostname` and secret `tunnelToken` in native Configuration. Session Share does not install cloudflared or change ingress. Never route a tunnel to the BB server.

View works without Pinpoint. Review is an explicit optional integration that requires Pinpoint 0.3.0 or newer and an existing live target in the selected thread. Do not install, enable or probe another plugin on startup. See the package README and the Setup guide page (linked from settings) for lifecycle, setup and storage limits.
