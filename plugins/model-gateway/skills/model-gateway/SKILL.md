---
name: model-gateway
description: Manage the Model Gateway, which routes Claude Code, Codex, omp, FX, nanocodex, Prime Agent and Pi (including Hempi and agent profiles) through pooled Claude and ChatGPT accounts and paid API keys (Anthropic, Kimi, GLM, OpenAI, OpenRouter), and fails a running thread over to the next upstream in its chain, translating between Messages and Responses when needed. Use whenever the user asks about gateway accounts, API keys, chains, the model map, fallback, the `bb gateway` CLI, Pi routing, or migrating off the core Account Pooler.
---

# Model Gateway

The gateway is one hub inside the BB server. Each thread gets its own hub
token. Each request goes to the first usable entry of the thread's harness
chain. When an upstream runs out, the next request goes to the next entry,
before any byte reaches the harness.

## Chains

A chain is an ordered list of entries per harness. An entry is `<kind>:*`
(every enabled account of that kind, by priority), `<kind>:<label>` (one API
key), or one account id. Kinds: `claude-oauth`, `claude-key`, `chatgpt-oauth`,
`anthropic-compatible-key`, `responses-compatible-key`.

Defaults:

- `claude-code`: `claude-oauth:*`, `claude-key:*`, `chatgpt-oauth:*`
- `codex`, the ACP harnesses and `pi`: `chatgpt-oauth:*`

Examples:

- `bb gateway chain set codex chatgpt-oauth:* anthropic-compatible-key:kimi`
- `bb gateway chain set claude-code claude-oauth:* anthropic-compatible-key:kimi`
- `bb gateway chain set acp-omp chatgpt-oauth:* responses-compatible-key:openrouter`

One thread can have its own chain. It replaces the harness chain for that
thread only, while the thread runs that harness:

- `bb gateway chain set --thread <id> claude-code claude-oauth:* anthropic-compatible-key:credits chatgpt-oauth:*`
- `bb gateway chain clear --thread <id>` goes back to the harness chain.

Sticky rules:

- A thread that fails over stays on the fallback while the primary is
  exhausted or held.
- Inside a tool loop it never moves back.
- It returns to entry 0 only at a new user turn, after the primary resets.

Responses SSE capacity failures before semantic output can fail over even with
HTTP 200. Text, reasoning and tool output commit immediately, so a committed
stream never replays. Capacity cooldowns cover a provider and mapped model
across accounts: 30s, 60s, 2m, 4m, capped at 5m, with jitter. A fallback tool
loop stays on its provider. After cooldown, the next new user turn tries the
primary with the real request; no background health probes run. `bb gateway
status [--json]` exposes capacity retry times. Cooldowns reset on plugin restart.
The separate subscription-only background inference path is unchanged.

When the client and the upstream speak different protocols the gateway
translates: Claude Code (Messages) on a ChatGPT or Responses-key entry, and
Codex, omp, FX, nanocodex, Prime Agent or Pi (Responses) on an Anthropic or
Anthropic-compatible key. Thinking or reasoning the gateway minted from the
other vendor is removed when the thread goes back. While a thread is on
ChatGPT or a compatible key, `count_tokens` is answered from a local estimate.
When an enabled Responses upstream is in the Claude Code chain, the gateway
sets Claude Code's auto-compact window to 160,000 tokens. That leaves room for
the gateway's conservative local estimate before the 272,000-token fallback
window. Existing sessions that already exceed that window need
`bb thread clear <id>` when compaction can no longer fit.

## API keys

API keys bill per token. Say so before suggesting one as a fallback.

- `claude-key`: an Anthropic API key (api.anthropic.com). No `--base-url`.
- `anthropic-compatible-key`: a Messages API at another vendor (Kimi, GLM).
  `--base-url` is what the vendor documents for `ANTHROPIC_BASE_URL`.
- `responses-compatible-key`: a Responses API (OpenAI API, OpenRouter).
  `--base-url` is what the vendor documents for `OPENAI_BASE_URL`, ending in `/v1`.

Add one with the key on stdin only; never put the key in arguments or chat:

```
printf '%s\n' "$KEY" | bb gateway key add anthropic-compatible-key --label kimi --base-url <url> --key-stdin
```

If the user has not given the key to the environment, use the `secrets`
skill to collect it into a dotenv file, then pipe it from there. The gateway
never prints, logs or returns the key.

A key that answers 402, or an error saying credit or balance is gone, sits out
for 30 minutes and the chain moves on. Other 429s are short holds.

## Model map

Pin one exact model to a named compatible key without changing harness chains:

```
bb gateway model-route set DeepSeek-V4.1-Flash-1017 responses-compatible-key:wafer
bb gateway model-route show
bb gateway model-route remove DeepSeek-V4.1-Flash-1017
```

An exact model route overrides the harness chain and automatic model choice.
A route accepts additional named keys in fallback order, for example
`bb gateway model-route set my-model responses-compatible-key:primary responses-compatible-key:backup`.
Each key can map the model ID with `model-map`. Routes use only their listed keys;
if all fail, the request fails without using the harness subscription chain. Other models keep their existing chains. Run `bb gateway setup host`
on each execution host after adding a model route so Pi and OMP discover it.

A routed model's context window, output ceiling and reasoning efforts come
from `COMPATIBLE_KEY_MODELS` in `src/model-catalog.ts`, not the harness
catalog. Add an entry there when a route needs limits the generic fallback
would understate. `reasoningEfforts` lists the vendor's documented
`reasoning.effort` values; the gateway clamps any other level a harness sends
to the nearest listed one, tie upward, instead of forwarding a 400. A model
without the list passes the client's effort through unchanged.

`displayName` sets the picker label, since a routed model's vendor ID is too
long for the harness lists. It travels in `GET /v1/models` as `name`, so OMP
and Pi show the short label while the transport keeps the exact vendor ID.


HTML 401/403 error pages cause a temporary account hold of at least 60 seconds,
with `Retry-After`, rather than a permanent login error. Older saved HTML errors
are released on startup. JSON authentication failures keep credential recovery.
A pre-stream API-key 404 tries the next configured account.

The model map picks the upstream model for a translated request. Keys with the
explicit official `https://api.anthropic.com` base URL also inherit `claude-key`
mappings after any compatible-key mappings. Other vendors are unchanged. Defaults for
`chatgpt-oauth`:

| Claude model | ChatGPT model |
|---|---|
| `claude-fable-*` | `gpt-6-astra` |
| `claude-opus-*` | `gpt-6-sol` |
| `claude-sonnet-*` | `gpt-5.6-terra` |
| `claude-haiku-*` | `gpt-6-luna` |

A request with no matching pattern gets a 400 that names the command to add one.

Map keys are a kind or `<kind>:<label>` for one key; the label map wins. For
a key, an unmatched model passes through unchanged. Examples:

- `bb gateway model-map set anthropic-compatible-key:kimi 'claude-opus-*' kimi-k3` (Claude Code on Kimi)
- `bb gateway model-map set anthropic-compatible-key:kimi 'gpt-6-*' kimi-k3` (Codex on Kimi)
- `bb gateway model-map set responses-compatible-key:openrouter 'gpt-6-*' openai/<model>`

omp, FX, nanocodex, Prime Agent and Pi send ChatGPT model names already. omp sees them as
`gw-gpt-6-astra` and so on (omp would route a known id to its own provider);
the gateway strips `gw-`. nanocodex's `kimi-k3`, `@cf/zai-org/glm-5.3` and
`mimo-v2.6-pro` skip ChatGPT entries and need a key entry that serves them.

## omp, FX, nanocodex, Prime Agent and Pi

- omp: run `bb gateway setup omp` once. It adds only a `model-gateway`
  provider to `~/.omp/agent/models.yml` on the BB server machine and keeps a
  backup. Other hosts: `bb gateway setup omp --print --server-url <BB_SERVER_URL>`.
  Then pick a `gw-*` model in the acp-omp thread.
- FX (optional): `bb gateway setup fx` prints installation of the standalone
  `fx-acp` package and its custom agent entry. Model Gateway does not install
  or require it. The adapter pins FX to its Codex provider and hides Vercel AI
  Gateway and Grok. Routed FX uses native host-managed auth and a private loopback
  relay. No `fx login codex` or OAuth file is needed. Standalone FX is unchanged.
- nanocodex (optional): `bb gateway setup nanocodex` prints installation of the
  standalone `nanocodex-acp` package and the custom agent entry. Model Gateway
  does not install or require it. The command changes no BB settings.
- Prime Agent (optional): `bb gateway setup prime-agent` prints the custom agent
  entry using the bare `prime-agent-acp` command. The adapter requires gateway
  env, creates a private config and daemon socket per ACP launch, and shuts that
  daemon down at disconnect. It never falls back to a local login.
- Pi: run `bb gateway setup pi` once per host. It writes
  `~/.pi/agent/extensions/model-gateway.js`, a small extension that registers
  a `model-gateway` provider from the per-thread env. It never edits
  `models.json`, refuses to overwrite a file it did not write, and backs up a
  changed one. Other hosts and sandboxes: save `bb gateway setup pi --print`
  there; the file is the same everywhere. Then pick a `model-gateway` model in
  the Pi thread.
- Standalone Pi on the BB server machine: `bb gateway setup pi --standalone --machine <id-or-name>`
  writes a private local credentials file; restart Pi. BB must keep running.
  Managed sessions never fall back to those credentials. Standalone sessions share
  that saved route identity. Rerun setup after rotating its machine token.
- Pi Fast mode sends `service_tier: "priority"`. ChatGPT routes preserve it;
  Claude Opus 5.5, Opus 5, and Opus 4.8 routes translate it to `speed: "fast"`
  with the required beta header for preview models. Claude Fast mode uses paid
  usage credits, including on subscription accounts. Unsupported Claude models
  run at standard speed and the dropped priority setting is recorded.
  Claude's actual `usage.speed` becomes Responses `service_tier` in JSON and SSE.
  Claude Code Fast mode also becomes priority on a ChatGPT fallback.
  Codex subscription responses may say `default` even for native Fast mode;
  do not use that label alone to conclude the feature is off.
- Hempi and current `agent-<uuid>` provider declarations use Pi's chain and routing.
  The gateway discovers exact ids and rescans when provider registrations change.
- Pi and OMP list the current Claude and Codex catalog plus model-map additions. This
  includes `gpt-6.1-sol` with 500,000 context and 128,000 output tokens.
- `bb gateway setup host [--print] [--check]` reconciles both OMP and Pi files.
  `--print` returns a nonsecret manifest; `--check` reports missing/stale files
  without writes. Remote hosts use `host.setupFiles` with their own reachable BB
  URL and the standalone `scripts/apply-setup-files.mjs` applier.
- `bb gateway routing <acp-omp|acp-fx|acp-nanocodex|acp-prime-agent|pi> --off` stops routing one.

## Claude OAuth opt-in

Claude subscription OAuth is restricted to Claude Code by default. An operator
can accept the third-party harness risk with
`bb gateway config set allowClaudeOAuthAcrossHarnesses true`. Both chain validation
and request selection enforce this setting. Then add `claude-oauth:*` to the
needed harness chains. Turning it off requires removing those chain entries first.

OMP and Pi start with the requested model's subscription family when the chain
starts with subscriptions. They preserve the remaining fallback order. Explicit
API-key primary entries keep their configured priority. The observed route records
both the requested and served model so a native Claude role is not shown as fallback.

## API spending

Configured API accounts run automatically in chain order, including automatic
model choice through Jev. Model Gateway adds no spending approval, request-count
limit, or approval expiry. Billing limits, prepaid balances, auto-reload settings,
and key restrictions are enforced by the upstream provider.

## Background inference (Journal only)

`inference.complete` and `inference.status` are RPC methods for the Journal
plugin, called through `bb.sdk.plugins.callRpc`. Every other caller is refused.
They use only enabled ChatGPT OAuth accounts. API keys, chains, model routes,
Jev and Claude OAuth are never used, so there is no paid fallback. The models
are `gpt-6-luna` (the default) or `gpt-5.6-luna`. No thread or thread route is
created. If no account is ready, the call returns `rate_limited` with `retryAt`
and does not wait. At most two calls run at once. The README has the full
contract and its limits.

## Managed execution

Use `bb gateway setup host` for a complete host migration. It reconciles the OMP
provider, extension, roles and enabled providers, plus Pi extensions, defaults and
model scopes. It preserves model families and unrelated settings, backs up changed
files, and rejects unsupported managed overrides. Shared `agents`, Hempi and legacy
agent provider IDs all receive Pi gateway routing.

When routing is enabled, the gateway transport remains configured even with no usable upstream. The hub rejects the request. BB logs and drops failed env contributions, so throwing in an env resolver cannot enforce routing. Managed harnesses also stop if required gateway credentials are missing. Pi and OMP
managed sessions remove native model registrations before model selection; helper
roles resolve only gateway models. Saved native credentials are not deleted.
Sandboxes use the same setup manifest during create, heal and resume. Custom
`PI_CODING_AGENT_DIR` directories are included when they are home-relative.

## Visibility

- Health label: `Gateway`, or `Gateway: on fallback` while a thread routed in
  the last 30 minutes is bound past chain entry 0.
- No thread header item of its own. The Sandboxes plugin's machine icon shows
  the route (model, upstream, chain, fallback cause) in its popover and marks
  a fallback with an amber dot. It reads RPC `thread.route`.
- The composer shows a soft yellow pill with the vendor logo and model name only while a fallback
  route is active. Its hover text has the full model ID and account. The model selector keeps the user's configured choice.
- Settings > Model Gateway groups routes under Configuration, the Claude OAuth
  opt-in under Preferences, and upstream accounts and keys under Credentials.
  Route Edit opens a centered desktop dialog or a mobile drawer. It contains
  the chain, Auto (Jev), and closed mapping/details disclosures. Advanced holds the model
  map, Jev key and model, base URLs, limits, and machine tokens. More opens the
  dedicated setup guide. These controls edit the same state as the CLI and never
  show key values. Per-account chain entries use `bb gateway chain set`.
- The sidebar footer shows usage limits per subscription account. API keys remain
  in Credentials and routes, not the usage-only footer. Refresh the footer
  to fetch current limits from the providers. Codex accounts also show their
  one-off reset credits ("3 resets available"); `bb gateway account list`
  has the same count in its `Resets` column. Claude does not report these.
  Claude's subscription API credit benefit is optional: connect a Claude web
  session with `bb gateway account billing-connect <id> --key-stdin`. Billing
  rejects OAuth tokens. Gateway verifies the web session's account UUID against
  the account's OAuth profile, then stores it in the account's private secret
  file. The footer shows one API row with a countdown to the next grant.
  Connect the linked Console session using
  `account billing-balance-connect <id> --key-stdin` to read the unexpired
  subscription grants. Purchased credits and other promotions are excluded.
  Monthly grants overlap until the older one expires. The row then shows one
  pill per grant, a combined percentage, and a countdown to the next expiry.
  Hover a pill for its balance and expiry. Unknown balances show a dash. `account billing-balance-disconnect <id>` removes the Console session. Refresh clears unavailable Billing data without affecting routing.
  Renew with the same command or remove with `account billing-disconnect <id>`.
  OpenAI API accounts (`https://api.openai.com/v1`) support the same live
  Billing session flow: pipe a `platform.openai.com` session key (`sess-...`)
  into `bb gateway account billing-connect <openai-api-id> --key-stdin [--org <org-id>] [--org-name <name>] [--owner <chatgpt-id>]`
  to poll `/dashboard/billing/credit_grants` on refresh, or remove it with
  `account billing-disconnect <openai-api-id>`.
- `bb gateway status --thread <id>` shows the upstream, model, chain entry,
  sticky time, and the Jev pick with its reason.

## Automatic model choice (Jev)

- `bb gateway auto <harness> --key <label>` turns it on; `--off` turns it off;
  `bb gateway auto` shows the settings. The key is a `responses-compatible-key`
  holding an OpenRouter key.
- Jev picks at each new user turn and the pick holds through the tool loop.
  Any failure keeps the client's model.
- Jev sees only the truncated last user message and the candidate model
  names. Tell the user this before turning it on.

## Moving off the Account Pooler

The gateway and the core Account Pooler (`account-pool`) cannot both route a
provider. While `account-pool` is installed and enabled, the gateway
contributes no env for `claude-code` or `codex`, and its health label reads
`Gateway: blocked by Account Pooler routing`.

1. `bb gateway import-pool` copies the Pooler's accounts and secret files. No
   re-login. It never prints secret values.
2. Ask the user to disable the `account-pool` plugin.
3. `bb gateway doctor` confirms the state.

## BB upgrade caveat

BB core 0.46.1 accepts only `name`, `value`, and `reason` on a contributed
env entry. An extra field such as `secret` makes BB reject every env
contribution, and threads are no longer routed.

## CLI

```
bb gateway status [--json]
bb gateway status --thread <id> [--json]
bb gateway chain show [--json]
bb gateway chain set [--thread <id>] <harness> <entry>...
bb gateway chain clear --thread <id>
bb gateway model-map show [--json]
bb gateway model-map set <kind>[:<label>] <pattern> <model>
bb gateway auto [<harness> [--key <label>] [--model <id>] [--off]]
printf '%s\n' "$KEY" | bb gateway key add <claude-key|anthropic-compatible-key|responses-compatible-key> --label <label> [--base-url <url>] [--priority <n>] --key-stdin
bb gateway account add --provider <claude|codex> --login
bb gateway account add --provider <claude|codex> --import [--label <text>] [--priority <n>]
bb gateway account add --provider claude --api-key-stdin [--label <text>] [--priority <n>]
bb gateway account login-poll --session <id>
printf '%s\n' "$CLAUDE_AUTH_CODE" | bb gateway account login-complete --session <id> --code-stdin
bb gateway account list [--json]
bb gateway account remove|enable|disable <id>
bb gateway account priority <id> <n>
bb gateway account reorder <claude|codex> <id>...
bb gateway account hold <id> --until <+1h|ISO time> | --clear   (test hook: treat as exhausted)
bb gateway routing <claude|codex|acp-omp|acp-fx|acp-nanocodex|acp-prime-agent|pi> [--off]
bb gateway config
bb gateway config set <anthropicUpstreamBaseUrl|codexUpstreamBaseUrl|switchThreshold> <value>
bb gateway token rotate --machine <id-or-name>
bb gateway bypass <thread-id> [--off]
bb gateway doctor
bb gateway import-pool
bb gateway setup omp [--print] [--server-url <url>]
bb gateway setup fx
bb gateway setup nanocodex
bb gateway setup prime-agent
bb gateway setup pi [--print] [--standalone --machine <id-or-name>]
bb gateway setup host [--print] [--check]
```
