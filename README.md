# oh-my-bb

Independent plugins and agent adapters for [BB](https://getbb.app).

Every plugin in this repository owns its manifest, lockfile, tests, documentation,
and runtime dependencies. No repository-level package is required to build one.
Features that require another plugin name that runtime dependency below.

## Add the marketplace

```sh
bb marketplace add git:github.com/hemaaanth/oh-my-bb@main
```

Adding the marketplace only makes its plugins discoverable. BB installs nothing
until you choose a plugin.

## Install one plugin directly

```sh
bb plugin install git:https://github.com/hemaaanth/oh-my-bb.git@^0.1.0 \
  --plugin model-gateway \
  --tag-prefix model-gateway/
```

Each plugin has an entry in [`.bb/plugins.json`](.bb/plugins.json). Releases use
plugin-specific tags such as `model-gateway/v0.1.0`, so plugins can update on
independent schedules. Standalone agent packages use the same convention, such
as `fx-acp/v0.1.0`.

## Packages

- [`plugins/browser`](plugins/browser) automates Brave with isolated logins, live
  viewing and manual handoff.
- [`plugins/clasi`](plugins/clasi) retains scoped context, reusable lessons, and
  workflow feedback for BB agents. Records stay in the private BB database.
- [`plugins/dispatch`](plugins/dispatch) lets you drive BB by voice. A named agent
  answers in the app or over a phone call, and reads, starts, and steers threads.
- [`plugins/model-gateway`](plugins/model-gateway) routes supported BB harnesses
  through ordered provider accounts and optional API-key fallbacks.
- [`plugins/journal`](plugins/journal) records dated work history and agent time,
  and offers workspace catch-up and saved thread briefings. AI is optional; choose
  subscription-only Model Gateway inference or an explicitly configured OpenRouter key.
- [`plugins/pages`](plugins/pages) publishes versioned HTML and Markdown
  artifacts, organizes them in project folders, and optionally shares them.
- [`plugins/webhooks`](plugins/webhooks) receives signed webhooks, including Slack
  events and slash commands, on configured endpoints and turns approved fields into a
  thread message, a new thread, an Automations run, or a call to a plugin that accepts
  deliveries.
- [`plugins/status-sidebar`](plugins/status-sidebar) groups BB threads by working
  status with nested thread summaries and saved ordering. Agents, Projects, and
  Tasks are optional explicit integrations; the base sidebar runs alone.
- [`plugins/task-workspaces`](plugins/task-workspaces) syncs and manages Akiflow,
  Linear, and GitHub tasks with stable identifiers, linked sources, and attached BB chats.
- [`plugins/session-share`](plugins/session-share) shares temporary session viewers
  with named guests by one-time invite links through Cloudflare Tunnel. View runs alone; optional Pinpoint
  Review holds guest feedback for owner release.
- [`plugins/pinpoint`](plugins/pinpoint) turns live-page selections into reviewable
  agent feedback, with screenshots, text edits, and explicit approvals.
- [`plugins/projects`](plugins/projects) organizes native projects, groups and
  routing profiles. Explicit assignment handoffs preserve one source of truth.
- [`plugins/demo-mode`](plugins/demo-mode) hides names and conversation content
  for presentations while keeping sidebar structure, counts, and status visible.
- [`plugins/sandboxes`](plugins/sandboxes) supplies native runtime adapters for five
  providers. BB owns machine lifecycle; optional integrations keep their own authority.
- [`plugins/catalog`](plugins/catalog), displayed as Executor, signs agents in to
  Executor 2 connections and projects the skills their apps ship. The `catalog` identity stays stable.
- [`plugins/agent-profiles`](plugins/agent-profiles), displayed as Agents, provides
  portable saved personalities, permanent DMs, channels and delegated tasks.
- [`agents/fx-acp`](agents/fx-acp) is an optional standalone ACP adapter for FX.
- [`agents/nanocodex-acp`](agents/nanocodex-acp) is an optional standalone ACP
  adapter for nanocodex.
- [`agents/prime-agent-acp`](agents/prime-agent-acp) is an optional standalone ACP
  adapter for Prime Agent.

Journal runs without another BB plugin. Its optional subscription backend requires
Model Gateway, and its optional Dispatch call display is off by default. OpenRouter
is an alternative paid API backend. Opening a saved thread briefing never calls a model.

The agent adapters are not installed by Model Gateway. Model Gateway runs without
any adapter, and each adapter has its own package manifest and tests.

Dispatch runs without another BB plugin for in-app voice, which needs only an
OpenAI API key. Its phone calls work only when the Webhooks plugin is installed
separately; see [`plugins/dispatch/docs/phone-calls.md`](plugins/dispatch/docs/phone-calls.md).

Pages runs without another BB plugin. Its optional chart feature bundles
Highcharts; each user must obtain and manage the Highcharts license required
for their intended use.

Webhooks runs without another BB plugin. Its automation action works only when
the Automations plugin is installed separately, and it runs the saved prompt
without the webhook payload. Senders need a public HTTPS route to one deliver
path; see [`plugins/webhooks/docs/ingress.md`](plugins/webhooks/docs/ingress.md).

Project commands and services are part of [`plugins/projects`](plugins/projects).
They retain repository-owned declarations, native thread actions and approved agent
setup. The old Scripts plugin is retired; see the [migration guide](docs/migrations/scripts.md).

Tasks runs without another BB plugin and uses native BB threads for task chats.
Status Sidebar owns its separate Tasks attachment opt-in. Keys stay in native
Configuration. Preferences contains connections, source selections, and project
mappings. Setup help stays collapsed inline under More → Setup guide.

Pinpoint runs without a suite plugin. Optional Agents profiles, Provider Usage
checks and Clasi learning start off. Guest feedback waits for owner approval;
learning needs both the global opt-in and approval of the exact proposed text.

Browser runs without another plugin for local native and paired-profile relay use.
Managed sandbox viewing and routing require the separately installed Sandboxes
plugin and explicit opt-in. Home routing, login sharing and fast-model tasks are
off on fresh installations.

Projects' native organization works without sibling plugins. Catalog, Credentials,
Agents, Status Sidebar and Task Workspaces are optional sources. Existing assignment
state stays blocked rather than appearing empty before a verified import. See
[Projects migration](docs/migrations/projects.md) before moving an existing installation.

Sandboxes' managed-model runtime requires Model Gateway. Credentials, Catalog,
Agents and Projects call paths are off for fresh installs; Browser owns its own
Sandboxes opt-in. Existing image provenance and builder routes need explicit
preservation checks before cutover. See [Sandboxes migration](docs/migrations/sandboxes.md).

Executor 2 owns apps, accounts, tools, approval rules and skills on the Executor
server. This BB plugin keeps one OAuth grant per connection and the map from
projects, Agents profiles and plugins to connections. Optional Agents profile
scopes start off. The display name changes no plugin, tool, command, storage or
secret identity. See [Executor migration](docs/migrations/catalog.md).

Agents installs and builds independently. Managed turns require separately
configured Model Gateway and Pi on the execution host; native Pi authentication
is not a fallback. Project and environment choices are launch defaults, not
membership or capability grants. Tasks continues to use native BB threads.
Existing installations need the [Agents migration checks](docs/migrations/agent-profiles.md);
publication is not permission to move DMs, rewrite memory, or activate an unfinished transfer.

## Validate the repository

CI uses Node.js 22 and BB 0.52.0 with Plugin SDK 0.6.255. With that version
of `bb` on your PATH, set `BB_CLI` before npm runs so every package uses
the same builder. No running BB server is needed.

```sh
BB_CLI="$(command -v bb)" ./scripts/check.sh
```

The same package-local checks run in CI. `scripts/packages.txt` is the one list of
packages that `check.sh` and CI both read. To add a package, add its directory there.
`./scripts/check.sh plugins/pages` checks one package.

Application environments are part of [Projects](plugins/projects). The `project-environments` package preserves the old integration ID; it is not a separate Credentials product. See the [merge runbook](docs/migrations/project-environments.md).
