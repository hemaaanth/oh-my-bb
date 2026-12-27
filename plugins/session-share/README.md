# Session Share

Share temporary BB session viewers with named guests and one-time invite links through Cloudflare Tunnel.

## Package-local development

Requires BB 0.52.0 or newer and Node 22.15 or newer. Run from this package directory:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

This is not an npm workspace. No sibling plugin is needed to install, build, test, or share a View session. Dependencies stay in the installed package directory. Open Graph PNGs use the package-local WebAssembly renderer and bundled Inter font. They do not need native renderer binaries or an install script.

The renderer initializes on the first image request, not during plugin import. This keeps startup compatible with BB's CommonJS loader. Concurrent image requests share the same initialization.

## Configuration

Use BB's native Session Share Configuration form. Existing setting IDs are unchanged.

| Setting | Purpose |
| --- | --- |
| `tunnelToken` | Native secret for an existing named Cloudflare tunnel. |
| `customHostname` | Exact subdomain routed to that named tunnel, such as `share.example.com`. |
| `cloudflaredPath` | Existing executable name or path. Defaults to `cloudflared`. |
| `viewerPort` | Loopback port for tunnel traffic only. Defaults to `43127`. |

Install cloudflared yourself on the BB server machine. Session Share does not download it, install it, or change Cloudflare ingress. Sharing needs both the hostname and the token; without them it is not available. Route the configured hostname only to the viewer port. Never route it to BB's server port. The tunnel and the guest viewer stop when no share is live, and start again with the next share. A fresh install with no settings or stored shares starts no tunnel. cloudflared receives only `PATH`, `HOME` and `TUNNEL_TOKEN` from the BB environment.

The guest server has two loopback listeners. The tunnel listener on `viewerPort` answers a share only under that share's public hostname; other hosts get 421. The local listener uses a random port. It answers only its own `127.0.0.1` or `localhost` address. It serves the share's `localUrl` for loopback checks on the BB machine. The dialog's Open viewer link opens the public URL, through the tunnel. Do not set an HTTP Host Header override on the named tunnel route.

Known limit: the named tunnel routes to a TCP port, not a Unix socket. A local process can reach it and set `cf-connecting-ip`. That changes only per-address attempt budgets. The share-wide lock does not use that header.

**More** contains collapsed **Shared sessions** management and a link to the **Setup guide** page. The guide is a hidden plugin page at the standard 760px width. Each "not available" warning in the dialog links to it too. Section headings have no subtitles. Session Share is a single action in the same thread-menu group as Scripts, with no standalone header button or divider. It opens a compact sharing dialog. Revoke confirmation identifies the session and focuses Cancel first.

## Sharing and lifecycle

Open **Session Share** in a thread's **⋯ menu**. Choose Conversation or Pinpoint review and a duration, then **Start sharing**. The dialog defaults to three hours; the CLI retains its one-hour default. Every share uses your custom hostname. Without a hostname and token, the dialog and the CLI say sharing is not available and link to the setup guide. Active shares offer Open viewer, Copy link, Add guest and Revoke. Add each guest by name and role. Viewer can only look. Reviewer can also capture, reply and delete their own held captures in Review mode; a View share offers Viewer only. Each guest gets a personal link, shown once. Copy it then and send it only to that person. The secret is 32 random bytes in the URL `#invite=` fragment, so it never reaches a server log. Only its SHA-256 hash is stored. Opening the link spends nothing. The guest page removes the secret from the address bar and shows a Join button. One click sends one same-origin POST that redeems the link and signs the guest in, so a link scanner that runs the page cannot use it up. A second redeem of the same link fails. The guest page shows the guest's name. At most 100 guests per share. Shares made before 0.5.0 keep their access code and cannot add named guests.

Shares made before 0.5.0 keep their access code until 1.0.0. For them only, the dialog shows Rotate code. Rotate code makes a new code, shows it once, ends that share's guest sessions and clears a lockout. New shares use invites only.

### Remove a guest, watching now and the activity log

The Guests list has a Remove button for each guest. Remove ends that guest's session and preview token at once. Their next call gets 401. Their live stream closes at once, and their open page locks within 2 seconds. Their unused link stops working too. Other guests are not affected. In Review mode, Remove also renews the share's Pinpoint guest pass before it returns. Pinpoint checks the pass inside each write, so no capture, reply or delete from the removed guest is stored after that. Other guests' calls that were in flight get refused once and retry with the new pass. Rotate code does the same renewal. If Pinpoint cannot confirm the renewal, the guest is still out of Session Share and the owner sees a warning.

The Guests list shows which guests have the page open now, that is, seen in the last 10 seconds. Old password shares show a count of code guests watching now. This lives in memory only and is not stored.

### Live updates

In Conversation mode the guest page shows the agent's reply while the agent writes it. When the agent finishes, the final message replaces the draft. A draft follows the timeline's rules: a nested or hidden message gets no draft. At most 4 drafts show at once, and a draft stops at 100,000 characters; the final message still arrives.

Each shared thread has one follower in the plugin. It starts when the first guest opens the page or a live stream. It listens for BB's `thread:changed` signal, reads only the thread events after the last seq it saw, and sends the result to every guest of that share. Five guests cause the same BB reads as one. The follower runs one BB read at a time. A draft matches its message by provider thread and item id; a delta from a nested agent never streams. A reply that started before the follower's first read of the event tail has no draft. Its next delta reloads the timeline, at most once a second, so the guest sees the current partial text. A timeline row that a draft covers is hidden while the draft streams. When a draft first covers a row the guests already have, they get a new snapshot without that row, so the reply never shows twice.

`api/state` uses the follower's copy while BB's realtime connection is up and the copy is fresh, so page loads and polling add no BB reads. When realtime goes away, the follower drops its copy and closes its streams, and the pages poll. Then `api/state` reads BB directly, and guests who poll at the same moment share one read. A direct read that started before realtime came back, or before a history change, is not used; `api/state` takes the new copy or reads once more. Each `api/state` request starts its conversation read when it arrives, before the share's guest queue, so overlapping polls share one read. Every BB read has a 10 second deadline. A read that misses it is aborted through its signal and closes the streams. `api/state` never waits longer than one deadline from its arrival. A stop aborts every BB read still in flight. After 3 failed reads in a row the follower closes its streams too. The follower stops 10 seconds after its last guest leaves. It stops for good when the share stops and when the plugin stops; a request still queued then gets no new follower.

The stream is `GET api/stream`, a Server-Sent Events response. It needs the same session cookie as `api/state`. It refuses another Origin or a cross-site request. It carries only the messages `api/state` already sends, plus the reply being written. Each event has an id. A guest that reconnects sends its last id: if nothing changed it gets nothing, otherwise it gets one full snapshot, so no message is missed or repeated. When BB compacts or rewrites history, the follower drops its copy and its drafts at once, ignores any read that started before, reads everything again and sends a clean snapshot. It does the same when BB's realtime connection drops or comes back.

Remove, Revoke (stop) and Rotate code close the matching streams at once. Every stream also checks access each second, so expiry and a session removed elsewhere close it within 2 seconds. The page then asks `api/state`, which answers 401 or 404. A cut-off drops any data still queued for that guest.

Each guest may hold 3 streams; the server holds at most 2,000. An event over 4 MB closes the stream instead. A guest who stops reading for 15 seconds, or has 8 MB queued, is dropped, and their page falls back to polling.

Headers `cache-control: no-transform` and `x-accel-buffering: no`, plus a comment every 15 seconds, keep Cloudflare from buffering or closing the stream. If the stream fails, the page polls `api/state` every 2 seconds as before and tries the stream again with backoff: 2 seconds, doubling up to 30. Only a good event resets the backoff, not an open stream. After polling redraws the page, the page closes any stream that is still connecting and starts again from a full snapshot. Review mode keeps polling only.

**Activity log** on the share shows an append-only log for the thread: share started, start failed, stopped, stop failed, expired and code rotated; invite created, guest joined, invite refused and guest removed; and guest actions refused by role, wrong origin or lockout. Each row has the time, the share, the guest id and name when known, the event and a short reason. Rows never hold secrets, cookies, invite codes, access codes or IP addresses. Repeated refusals of the same kind are written at most once a minute. The plugin API has no way to edit or delete rows. Rows of shares that ended more than 30 days ago are dropped, and each share keeps at most 1,000 rows.

Errors and copy notices use a fixed-height message area, so controls do not move when feedback appears. Longer messages remain scrollable without being truncated.

Share URLs and paths stay the same across restarts. Stored shares restore automatically until expiry or revocation. Plugin disposal closes only its viewer and tunnel subprocesses. It does not stop unrelated tunnels. Tunnel tokens are passed in the child environment, not command arguments, and are redacted from logs and errors.

Old access codes are stored only as a salted scrypt hash. Version 0.3.0 removes plaintext codes from existing rows; those shares keep working with their stored hash. On the first start after that upgrade, the plugin vacuums the database and truncates its WAL so the old codes are not left in free pages. If another connection holds the database, the plugin tries again while it runs, after 1 s and then with doubling waits up to 5 minutes. Until that succeeds, settings shows a warning that old access codes are still on disk. Deleted rows are zeroed from then on. Copies made outside the plugin, such as backups or filesystem snapshots, are not reached. Guest cookies are HttpOnly, Secure and SameSite=Strict, with `Path=/s/<share-id>/`. The page loads as a plain shell and checks the session with a same-origin call, so a link opened from chat or email still works with a Strict cookie. Guest sessions are stored in the plugin database as a hash of the cookie token, so they survive a plugin restart. Invite sessions end after 30 days or at share expiry, whichever comes first. Old password sessions end after four hours or at share expiry. Each session belongs to one guest row; removing that row ends only that guest's session. Revocation does not wait in the owner queue. It ends guest access and saves the revoke at once, even while a start or a tunnel stop is still running. If the database cannot delete the row, access still closes and the tunnel still stops. The owner sees a warning. The plugin records the revoke in BB's key-value store, never restores that row, and retries the delete after 1 s and then with doubling waits up to 5 minutes. A restore that a revoke interrupts stops before it opens the viewer or tunnel. A later start waits for the old tunnel and viewer to stop before it reuses the viewer port. Revocation, stop, expiry and rotation remove guest sessions and preview capabilities. Revoked, stopped or expired shares stay dead after a restart. Requests already waiting on data are checked again before they answer or write. In Review mode each guest has its own preview position. A guest's navigation never moves the owner's Pinpoint panel or another guest. Every guest follows the owner's panel until that guest navigates on its own. Revoke, rotate, expiry and lockout clear every guest position. A navigation that waited across one of them is refused. A link set to Until revoked has no automatic share expiry.

Every guest POST, including redeem and unlock, needs an Origin header that matches the request's host. A missing Origin is refused. Guest write APIs also require JSON, a valid guest session, matching share scope and a CSRF header. `x-forwarded-*` headers are ignored. `cf-connecting-ip` is read only on the tunnel listener, where Cloudflare sets it. Each guest address has its own budget of 12 attempts per window. A wrong or spent invite counts against it. The unlock body is read before any check starts. It is capped at 1 KiB and must arrive within 10 seconds, so a slow sender holds no check slot. Checks still running count toward a burst limit, which refuses extra parallel guesses but never locks the share. Only codes checked and found wrong count toward the lock. After 30 wrong codes in ten minutes an old password share locks for 15 minutes; the owner sees a notice in the dialog and in settings, and Rotate code unlocks it. The lock stops guessing only. It never signs out guests who are already in. Invite shares have no share-wide lock, because their secrets cannot be guessed. Attempt counters and the lock are stored in the plugin database and survive a restart.

The guest page uses a hash-based Content Security Policy with no `'unsafe-inline'`. The link preview image and page title name no project or thread before the guest signs in. Guest sessions, attempt counters and screenshot receipts have size caps that evict the oldest entries. At most 100 shares can be live at once. The same limit applies when stored shares are restored; extra stored shares stay saved but do not start.

## Ways in

There is one way in: your named Cloudflare tunnel on your custom hostname. It is a public link, and Cloudflare can read the traffic. The tunnel listener opens when the first share starts and closes when the last one stops. 0.10.0 removed quick tunnels. Stored quick shares are revoked on load, with a log line.

**Ready.** Each guest listener makes a random ID when it starts. A share is Ready when an HTTPS request to `https://<hostname>/.session-share/health` gets this listener's own ID back. An old cloudflared elsewhere on the same tunnel answers with another ID, so it does not count. A DNS answer alone is not enough. The health path answers only for the tunnel hostname, with or without live shares. Each check has a 5 second timeout. A failed check retries with backoff, 1 second doubling up to 10, until the listener answers. A slow or failed check never stops or replaces the tunnel, and the share keeps its URL. Only a cloudflared exit restarts the tunnel, on the hostname the live shares use. The share stops being Ready the moment cloudflared exits. A changed hostname setting applies to new shares only. Recovery stops when the last share stops. While a share is Preparing, no owner response, log line, dialog, settings view or CLI output carries the link, and `guest` refuses to add guests.

**Public confirm.** Every start asks the owner to approve in the thread composer, through `bb.ui.requestInput`. The request expires after 5 minutes. No answer, Deny, or any other answer means no, and the share does not start. The dialog's `start` call does not wait for the answer, because BB Connect ends a call with no response after 30 seconds. It returns at once, and the dialog shows "Waiting for your OK" with Cancel. Approve opens the share only if that request is still the thread's current one: Cancel, a newer start, a stop, a revoke, or a plugin restart means nothing opens. Cancel also works after approval, while the listener or tunnel is still starting; anything already opened is closed. A cancelled start that would replace a live share leaves that share as it was. `bb session-share start` waits for the answer; if the caller gives up, nothing opens and the command exits non-zero. A pending confirm lives in memory only. Restoring a stored share after a restart asks no confirm; the owner approved it when it started.

**Availability.** Status says whether sharing is available, and why not. It is not available when cloudflared is missing, or when the hostname or token is missing. The dialog's warning links to the setup guide. `start` then fails at once with the same reason and the setup guide link.

**Changelog.** 0.10.0 removes quick tunnels and hides the link until the share is Ready. 0.9.0 adds live updates: guests see the agent's reply while it is written, through one follower per shared thread. 0.8.0 removes the Tailscale Funnel and Tailnet ways in; stored shares that used them stop on upgrade, and their guests lose access.

## Optional Pinpoint review

Opening the sharing dialog checks for an active Pinpoint preview in that thread and selects Pinpoint review when one is available. A manual Conversation selection is not overwritten by a late response. Missing or inactive Pinpoint defaults to Conversation. Pinpoint is not probed at plugin startup or while the dialog is closed. Restoring a previously selected Review share is also an authorized integration use. Session Share never installs or enables Pinpoint.

Review requires Pinpoint's versioned guest-preview isolation contract. Resource access is GET-only and bound to the selected app origin, share and guest-session expiry. The resource capability is not feedback authority. Every prepared response must carry the sandbox CSP and other safety headers. Incompatible legacy output fails closed. BB and guest cookies, Authorization headers and plugin tokens are never sent to reviewed apps. Cross-origin redirects, embedded URL credentials, known BB origins and the BB server port are rejected. Responses are bounded to 32 MiB and 15 seconds. Each Review share asks Pinpoint for its own guest pass and sends it on every guest call, including page resources and screenshot uploads. The pass stays on the BB server; guests never see it. A new share always starts a new Pinpoint review, so no older pass applies to it. Revoke, expiry and replacement revoke the pass after guest access is already cut, so a slow Pinpoint never delays the cut-off. A failed or timed-out revoke is saved and retried with backoff, also after a restart. Each revoke has its own retry time, so revokes that keep failing never hold up a healthy one. No revoke is dropped while a pass for its review could still be valid. Each pass request carries a 30-second deadline, and Pinpoint refuses it after that. No pass request starts after a stop. So the last pass expires by stop + 30 seconds + one hour, and a revoke is kept for that long plus one more hour. At most 8 revoke calls run at once; the rest wait their turn. A failed save to BB's key-value store and a failed read at startup are retried. Revoke waits at most 5 seconds in total, counted from before the stop. It waits for the revoke to be saved and for Pinpoint to confirm it, so no guest write is stored after Stop returns. Guest access is already cut before this wait. If the save does not finish in time, Stop and Revoke still succeed but warn that a restart before the save would leave the pass valid until it expires. If Pinpoint fails or does not confirm in time, they warn that Pinpoint may still accept a guest call that was already in flight. Every preview target on one of BB's own ports is refused: the loopback server port, and the port of the app URL when that URL is loopback or a BB Connect share. The same host as BB is refused on either scheme. The guest RPC payloads are checked in tests against `contracts/pinpoint-guest-rpc.schema.json`, a copy of Pinpoint's generated schema file. The host worker resolves the preview name itself and connects only to the addresses it checked, so a name that later resolves to loopback cannot reach BB. Review requires Pinpoint 0.3.0 or newer. Pinpoint 0.3.1 also stores the guest id on guest replies. Every guest call to Pinpoint carries that guest's own id and role permissions, so Pinpoint rows show which guest did each action.

Known exception: the reviewed page runs with Pinpoint's preview CSP, which allows `'unsafe-inline'` so the reviewed app and Pinpoint's picker can run. It is contained by the CSP `sandbox` directive (`allow-scripts allow-forms allow-popups`), which never includes `allow-same-origin`. The preview therefore runs in an opaque origin and cannot read the guest page, its cookies or its storage. Responses with any other sandbox are refused.

Guest Review supports captures, replies and deletion of the participant's own still-held captures. Captures and replies stay held for owner review. They cannot dispatch agent messages, run integrations or enter agent tool output until the owner explicitly releases them in Pinpoint. Guests cannot approve, dismiss, redispatch, reopen, send or submit learning. Owner-adopted captures cannot be deleted by guests.

Review and participant identifiers are separate server-owned pseudonyms, not access codes or URL tokens. Guest rows exclude private routing, actor and learning fields. Screenshot receipts stay server-side, bind one capture, participant and page, expire within 60 seconds and allow each screenshot kind once. Expired receipts and resource capabilities are invalidated when observed; a clock change or later heartbeat cannot revive them.

Review deliberately uses the full browser viewport so the reviewed page retains its usable canvas. View uses a wider, at-most-1180px conversation frame for scrollable tables, while text paragraphs stay narrow. Native settings remain in the host's 760px outer frame, with 16px sides and 728px content at full width.

## CLI

```sh
bb session-share start [<thread-id>] [--minutes N|0] [--mode view|review]
bb session-share list
bb session-share status [<thread-id>]
bb session-share guest [<thread-id>] --name <name> [--role viewer|reviewer]
bb session-share guest remove [<thread-id>] <guest-id-or-name>
bb session-share audit [<thread-id>]
bb session-share rotate [<thread-id>]
bb session-share stop [<thread-id>]
```

The thread defaults to the caller's current thread. Zero minutes means Until revoked. `start` waits until the share is Ready, then prints the public URL and no secret. If the link does not answer within 90 seconds, `start` exits non-zero without a link; the share keeps checking, and `status` shows the link once it is Ready. `guest` prints one invite link once; the role defaults to `viewer`. `start` waits for the owner to approve in the composer. `guest remove` ends one guest's access; the name match ignores case. `status` lists guests, whether each joined and who is watching now. `audit` prints the activity log, newest first. `rotate` works only for old password shares and prints the new code once. `list` and `status` never show a secret. Do not paste `guest` or `rotate` output into public logs or tickets. Starting a share creates an external tunnel and must be an intentional owner action. Known limit: an agent with CLI or plugin RPC access can answer or skip the composer confirm; closing that needs BB Core.

## Assets and licensing

Package code is MIT licensed. The bundled Inter font is covered by `assets/inter-LICENSE.txt`. The canonical static identity is `assets/share.svg`. Third-party runtime dependencies retain their own licenses in `node_modules`.
