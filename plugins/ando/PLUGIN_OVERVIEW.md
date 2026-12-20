# Ando

Connect BB to Ando as a native external agent with Sandbox-first isolation, Jev project routing, join-only Workrooms, approval queues, outbox drafts, and manual thread linking.

## What you get

- **Dedicated Ando workspace tab:** Incoming pings stay out of your main coding sidebar. The `Ando` nav tab has its own sidebar (**Inbox**, **Drafts**, **Workrooms**, **Activity**, and recent Ando threads), a live badge count, and embedded `ThreadChat` with one-click **Promote to sidebar**.
- **Sandbox-first isolation (fail-closed):** Every Ando-originated run launches in a BB Sandbox by default — even messages from you. If no Sandbox provider is available, requests stage in the Inbox Approval Queue instead of running on your local PC.
- **Owner-only by default + Approval Queue with addendums:** Only your own Ando messages auto-run by default. Teammates who message or tag your agent land in Inbox, where you can pick a project (with Jev's top 3 suggestions), add an optional comment/addendum, customize execution via BB's `NewThreadComposer`, attach an existing BB thread, reply manually, or dismiss.
- **Intelligent Jev routing & flexible channel rules:** When the optional **Projects** integration is enabled, Jev (`projects.suggestProject`) routes multi-topic channels per message inside your selected Project Group, pausing ambiguous runs in Inbox with top picks. Add per-channel rules only when needed (`Jev + fallback`, `Pinned repo`, `Always queue`, or `Ignore channel`).
- **Join-only Workrooms + Factory mode:** Inspect workspace workrooms or paste a workroom link to view plans (`plan:v1`), claims, asks, and cross-org Bridge warnings before joining. Join as a **Factory run**, a **Sandbox worker**, or an **Attached thread**, with an incremental `workroom-watcher` and native **Approve / Resume / Steer / Leave** controls.
- **Attach existing BB threads:** Associate any active coding thread with an Ando conversation from the thread menu, context card, or right-panel **Ando** tab. Attached threads keep their own local or worktree environment, default to manual-pull mode, and post updates only when you explicitly share or draft them.
- **Outbox drafts for team channels:** Replies to team channels stage in Drafts for review and editing before posting, while your own DM can auto-reply.
- **Server-proxied Ando MCP & bundled skills:** Supported BB agent providers receive an authenticated local `ando` MCP server whose API key stays in BB's server-only secret store (`bb.settings`), alongside bundled `ando` and `ando-workroom` skills.
- **Optional Oh My BB integrations:** Opt in under Settings → Ando → Oh My BB for **Projects** group scoping/Jev routing or **Push Notifications** alerts. Both stay off by default and are never probed at startup.

## Standalone by default

Ando requires BB 0.52 or later and no other Oh My BB plugin. Credentials stay in BB's private plugin secret storage and local SQLite database.
