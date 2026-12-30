# Changelog

## 0.3.3

- Reviewer guest feedback goes to the agent like the owner's. A guest capture follows the immediate-dispatch setting. A guest reply reopens the item and sends it, like an owner reply. Remove the Guest feedback view, the owner's guest edit and checkmark, and the `approveGuestFeedback` RPC. Rows held by 0.3.2 show as open; reply to one to send it.
- Remove the second confirm. Send, reply, approve, dismiss and delete from the preview page run at once, in the guest preview and in the owner's panel. Delete on a card runs at once too. Pass, page, permission, CSP, rate-limit and removal checks are unchanged. Viewer guests still cannot send feedback.
- The agent sees each guest capture and guest reply labelled `guest reviewer "<name>"`. The guest's text is one JSON string, so its newlines and quotes cannot fake a header, a new item or owner text. The short visible part of a guest dispatch shows only the element and the label, not the guest's text. Owner items do not change. Guest RPC inputs take an optional `participantName` (up to 80 characters); Session Share sends the guest's name.
- A guest may delete its own open feedback, also after the agent has it; the agent is told, as for an owner delete.
- Fix: the guest preview's toolbar now looks like the one in BB. The guest page's element resets sit in a CSS layer, so Tailwind's borders, colours and padding apply. Pinpoint's own icons are 24px, as BB draws them.
- Plain text replaces middle dots: guest tags read `Guest 3fa9c1`, an edited guest comment reads `(edited)`, and counts read `1 open, 2 review`.
- `guestPending` in guest rows is always `false`. It stays for Session Share 0.14.1 and older.

## 0.3.2

- Fix: guest previews with a path-style capability (Session Share) loaded with no CSS or JS. The CSP named `<proxyBase>` without a trailing slash, and a CSP path without `/` matches only that exact path. Resource sources now name `<proxyBase>/`. They cover every resource under the capability and nothing outside it. The owner panel's `?token=` capability keeps its one exact path. Sandbox flags, `base-uri`, `object-src` and BB origin refusal are unchanged.

## 0.3.1

- Each guest reply stores the guest's `participantRef` as `guestParticipantRef`, next to its `reviewRef`. The owner panel labels guest comments and replies with a short guest tag, such as `Guest · 3fa9c1`. Session Share shows the same tag in its guest list. Guest views never carry the reference. No RPC input changed.

## 0.3.0

- Breaking: every guest RPC needs a pass. Passless calls are refused; legacy mode is gone. Use Session Share 0.4.0 or later.
- Breaking: the guest page resource RPCs and the screenshot upload also need a pass: `prepareGuestProxy`, `prepareGuestPickerLibrary`, `publicReviewController`, `publicReviewStyles` and `uploadGuestScreenshot` take `threadId`, `reviewRef` and `pass`. A test walks every registered guest RPC and fails when one has no pass check.
- Breaking: remove `navigateLiveTarget`. Guests can no longer move the owner's Pinpoint panel. `setLiveTarget` ignores the old `observedShareId` and `observedRevision` fields.
- `issueGuestPass` also refuses loopback aliases of a loopback BB port, such as `localhost`, `127.0.0.2`, `0.0.0.0`, `[::1]`, `[::]` and BB Connect shares of that port.
- Host names are normalized once: lowercase, trailing dots removed. Trailing-dot copies of BB origins, hosts-file names (`localhost.localdomain`, `localhost6`, `ip6-localhost`, `ip6-loopback`) and SIIT (`::ffff:0:0:0/96`) forms are refused.
- NAT64 fails closed. Only the well-known `64:ff9b::/96` layout is decoded. Any other address in `64:ff9b::/32`, including local NAT64 `64:ff9b:1::/48` in every RFC 6052 prefix layout, counts as loopback.
- A preview on the same host as BB counts as BB on either scheme. With an app URL of `https://bb.example.test`, `http://bb.example.test` is refused.
- Check in the guest RPC input schemas at `contracts/pinpoint-guest-rpc.schema.json`. Tests fail when it is out of date; `npm run generate:contract` rewrites it.
- `issueGuestPass` resolves a preview host name on BB's port. It refuses the name when it resolves to a loopback or unspecified address, or when it does not resolve.
- `prepareGuestProxy` and `prepareGuestPickerLibrary` refuse a target that names the BB server or one of its loopback aliases.
- Breaking: `issueGuestPass` needs `deadline` (epoch ms). Pinpoint refuses the request after the deadline, also when it lands after a slow DNS check, and refuses a deadline more than 60 seconds ahead. So a pass for a stopped share lives at most until stop + deadline + one hour. A revoke before the first issue still blocks that issue.
- Every guest RPC input rule is now plain JSON Schema, so the checked-in contract enforces what Pinpoint enforces. `captureGuest` is an `anyOf`: a text edit may have a blank comment; every other capture needs a non-blank one (`pattern: "\\S"`). `captureGuest` refuses an unknown `kind` instead of turning it into `null`. `replyGuest` checks non-blank `text` by pattern and trims it in the handler. A test fails when a guest input uses a refine, transform, catch or trim.

## 0.2.2 and earlier

- Accept guest RPCs only from Session Share. The app, CLI, agents and other plugins get `forbidden`; owner RPCs are unchanged.
- Add `issueGuestPass` and `revokeGuestPass`. A pass is random, stored hashed, lasts one hour and is bound to its thread, preview origin and review. Guest RPCs refuse a wrong, expired or revoked pass.
- Keep each review's guest rows, and its guest replies on owner rows, away from other reviews.
- Store guest reviews and passes in the Pinpoint database. A review stays bound to its thread and preview origin, and a revoked review cannot be renewed. Refuse BB origins, cap active passes at 256, and end screenshot receipts with the pass that issued them.
- Accept the guest page resource RPCs only from Session Share.

- Remove the sidebar rail page. Open the setup guide in a dialog from settings or the thread panel.

- Prepare an independent `plugins/pinpoint` package with its own lockfile, SDK pin, build, tests, skill, icon, and setup guide.
- Keep existing plugin ID, setting keys, stored feedback, screenshots, routing IDs, and learning choices.
- Add explicit, default-off Agents, Provider Usage, and Clasi integration controls under Settings → Pinpoint → Oh My BB. No startup cross-plugin probes.
- Bind learning approval to the exact text, topic, and logical key. Gate writes and retries on the global opt-in. Preserve newer item state across asynchronous writes.
- Retain legacy consent without silently authorizing a broader pending write. Block guest learning authorization in the standalone review client.
- Add named deletion confirmation with Cancel first and preserve the specialized browser review controls.
- Normalize source-map metadata so package builds do not distribute absolute machine paths.
- Isolate owner previews with an opaque iframe and CSP sandbox headers on a scoped, expiring GET resource capability. Never forward BB login cookies, Authorization, Set-Cookie, or off-origin redirects.
- Keep picking, screenshots, rendered text editing, links, SPA navigation, and panel history. Require BB-owned confirmation for requests sent from the reviewed document; a picker token is not user consent.
- Add a thread/page-bound screenshot RPC and stage screenshot pixels until the capture is confirmed.
- Version the guest preview contract and refuse legacy prepared-content callers and controller mounts. Older Session Share embedded previews need a separate consumer update; Session Share source is unchanged.
- Document authenticated-preview limitations and the required guest response headers, capability scope, and server-side consent boundaries.
- Hold guest captures and replies in a separate Guest feedback view for exact-batch owner approval. Exclude pending guest input from agent tools, CLI and delivery, including routing races; global auto-dispatch does not grant guest execution.
- Add scoped guest capture/read/reply/delete APIs, minimal nested projections, participant-owned deletion and 60-second write-once screenshot receipts. Remove raw legacy guest reads and HTTP library forwarding.
- Restrict the standalone controller to explicit capture/reply/delete permissions. Preserve owner approvals and exact-text learning consent inside BB.
- Commit the generated standalone runtime asset so managed Git installs build with production dependencies and lifecycle scripts disabled.
- Restore virtual preview URLs on app-driven Back and Forward after opaque-origin history fallback. Keep app object, primitive and null state intact in history.state and popstate.state; restore the base URL before app listeners.
- Add compact same-row Delete, Edit and checkmark controls for guest feedback. Keep owner edits local until approval, reject stale batches, and retain originals privately without exposing them to guests or agents.
- Return new guest comments on ready, approved or dismissed work to Guest feedback. Keep Agent feedback for finished agent work awaiting review only; completion approval cannot bypass pending guest input.
- Keep the finished-work checkmark beside the reply controls and shorten reply prompts. Bound guest editors and the eight-control toolbar at narrow widths.
- Order the toolbar as User feedback, Guest feedback, Agent feedback and Closed. Use matching Hugeicons person/group/bot/circled-check glyphs, consistent count badges and accessible view descriptions.
