# Model Gateway

Model Gateway pools Claude and ChatGPT accounts, and optional paid API keys,
behind one hub in the BB server. Each
harness has a chain of upstreams. When one runs out, the next request of the
running thread goes to the next chain entry. When the client and the upstream
speak different protocols, the hub translates: Claude Code (Messages) behind a
ChatGPT or Responses-key entry, and Codex, omp, FX, nanocodex, Prime Agent or Pi
(Responses) behind an Anthropic-compatible key.

Operator guide (commands, chains, model map, legal rule, Pooler cutover):
`skills/model-gateway/SKILL.md`.

Automatic Claude Code failover maps Fable to `gpt-6-astra`, Opus to
`gpt-6-sol`, Sonnet to `gpt-5.6-terra`, and Haiku to `gpt-6-luna`.

## Surfaces

- HTTP, mounted at `/api/v1/plugins/model-gateway/http`:
  `POST /v1/messages`, `POST /v1/messages/count_tokens`, `POST /v1/responses`,
  `WS /v1/responses`, `GET /v1/models`, `HEAD /api/hello`.
- `bb gateway ...` CLI.
- Env for `claude-code`, `codex`, `acp-omp`, `acp-fx`, `acp-nanocodex`,
  `acp-prime-agent`, `pi`, `hempi`, and current `agent-<uuid>` providers, with
  a per-thread hub token. See "ACP harnesses and Pi" below.
- Health label `Gateway`, or `Gateway: on fallback` when a recently routed
  thread is past chain entry 0.
- RPC `thread.route({ threadId })` returns
  `{ harness, upstreamKind, accountLabel, model, chainIndex, chain, stickyUntil,
  autoModel, auto, fallbackCause } | null`; `chain` holds plain upstream names.
  The Sandboxes plugin reads it to show the route in its machine popover.
- RPC `threadRuntimeStatusV1({ threadId })` is a strict cached read for SDK clients
  and the authenticated `machine` plugin. It reads one saved thread route,
  returns bounded observed model/fallback state with explicit age and expiry,
  and does no host, account, secret, token, or remote work. Current routing is
  not evaluated. It grants no execution or consent authority. See the
  [V1 contract](docs/thread-runtime-status-v1.md) for its schema and limits.
- Realtime channel `model-gateway.route-changed`, payload `{ threadId }`, when
  a thread's binding changes.
- No thread header item of its own. The Sandboxes machine icon shows the
  route (model, upstream, chain, fallback cause) in its popover and marks a
  fallback with an amber dot.
- Settings section `gateway` (`app.tsx`): Configuration shows the hub status and
  Routes (switch, upstream chain, and Edit dialog with Auto (Jev)).
  Preferences holds the Claude OAuth cross-harness opt-in. Credentials manages
  upstream accounts and write-only API keys. Advanced contains the model map,
  Jev key and model, base URLs, limits, and machine tokens. More links to a
  dedicated setup page. It shares Settings' 760px frame and 728px content width.
  Settings groups use the standard outlined, recessed cards with 12px padding.
  Editors use a centered dialog on desktop and a drawer on mobile. Model mapping
  and Auto reference details stay in closed disclosures. API-key display names
  do not change stored labels, option values, or route identifiers.
  The chain "Add" list offers upstream kinds only; per-account entries come
  from `bb gateway chain set`. It calls the same functions as the CLI. Key
  values are write-only; no RPC returns a key, token or OAuth credential.
  RPC: `routing.get`, `key.add`, `chain.options`, `chain.set`,
  `modelMap.set`, `auto.set`, `live.get` (threads on a fallback or a Jev
  pick, and holds), `hold.clear`, plus the ported
  account methods. Claude OAuth outside `claude-code` requires the Preferences opt-in.
- The sidebar footer shows usage limits for authenticated subscription accounts.
  API-key accounts remain in Credentials and routes, without fabricated usage or balance data.
  The footer disclosure, settings, setup page, and navigation use one canonical
  SVG. Opening the disclosure reads cached account state; only Refresh fetches
  current provider usage. The host owns Hide and Customize footer actions.
  It opens from a short-lived cache and refreshes limits on demand. Codex
  accounts also show how many one-off reset credits they have.
  Claude accounts can show the subscription API credit benefit from Billing:
  one API row. Monthly grants overlap until the older one expires, so the row
  shows one pill per unexpired grant, side by side. The percentage is combined
  across grants, and the countdown is to the next grant expiry. Hover a pill
  for its balance and expiry date. Without the Console balance, the row shows
  a dash and a countdown to the next grant. Purchased credits and other
  promotions are excluded.

### Connect subscription API credits

Claude's Billing endpoint rejects OAuth tokens. This optional feature needs a
Claude web `sessionKey` for the same account. Gateway checks its account UUID
against the existing OAuth login before storing it in that account's private
secret file. It never reads browser stores or requires another package.

Pipe the session key from a signed-in Claude Billing request through stdin:

```sh
bb gateway account billing-connect <account-id> --key-stdin
```

For the remaining subscription grant, also pipe the linked Console's web
`sessionKey` into `bb gateway account billing-balance-connect <account-id> --key-stdin`.
This credential can only read the organization linked by Claude Billing; no
organization ID is accepted from the caller. Remove it with
`account billing-balance-disconnect <account-id>`. Removing the Billing session
also removes this Console session. Neither key is returned in account data.

Then use Refresh in Gateway usage to fetch the latest benefit and balance. Renew an expired
web session with the same command. Remove it with
`bb gateway account billing-disconnect <account-id>`. A failed Billing refresh
clears its displayed benefit and leaves subscription routing and usage intact.
The undocumented Billing endpoints may change. An unavailable balance shows a
dash rather than a fabricated percentage. The API row uses the same percentage
used convention and countdown as subscription limit rows.

## Failover rules

- Responses SSE holds only the non-semantic prelude (`response.created`,
  `response.in_progress`, comments). An explicit early terminal capacity error
  such as `serverOverloaded`, `server_overloaded`, or `model_at_capacity` fails
  over before any byte reaches the harness. The first output, reasoning, text,
  tool/arguments, or unknown event commits immediately; nothing after commit
  can replay. Healthy requests have one upstream call and no fixed delay.
- Prelude inspection is bounded to 64 KiB and a 10-second stall deadline.
  Reaching the byte bound commits; a stall/disconnect before commit tries the
  next eligible candidate. After commit, errors go to the harness.
- Capacity cooldowns cover the upstream provider (protocol and configured base
  URL) and mapped model, across its accounts. They grow from 30 seconds to 60
  seconds, 2 minutes, 4 minutes, then at most 5 minutes, with up to 10% added
  jitter under that cap. Account auth, quota and credit holds stay separate.
  `bb gateway status` and `status --json` expose capacity retry times
  (`capacityCooldowns`); a fallback route's `stickyUntil` records primary timing.
- A thread on fallback keeps that provider throughout its tool loop, even if
  cooldown expires or the fallback fails. After cooldown, the next new user
  turn tries entry 0 using its real request. Early overload extends cooldown;
  semantic output clears it and restores the primary. There are no background
  health probes. Circuits are in memory, capped at 1,024 provider/model pairs,
  and reset on plugin restart. The separate subscription-only background
  inference path keeps its existing deadlines and account-selection semantics.
- Exhaustion (S6): a 429 with ChatGPT `x-codex-*` over-limit headers or
  Anthropic `anthropic-ratelimit-unified-*-status: rejected`.
- A plain 429 waits once when `retry-after` is 20 seconds or less. If the
  same account still returns 429, an unpinned account moves to the next account;
  a pinned account moves to the next chain entry. Longer holds move on without
  the inline retry. The fallback cause records the limited account and HTTP 429.
- HTML 401/403 error pages trigger a temporary account hold (at least 60 seconds,
  or the upstream `Retry-After`) and fail over before output. They return a sanitized
  503 when no fallback succeeds. Real JSON auth failures retain credential-error
  handling. Older saved HTML errors are released on startup after a short hold.
- Keys configured with the official `https://api.anthropic.com` base URL inherit
  `claude-key` model mappings after their explicit compatible-key mappings.
  Other vendors keep their own mappings. Key 404 responses try the next configured
  account; no additional fallback accounts are enabled.
- API keys: a 402, or a 400/403/429 whose body says the credit or balance is
  gone, benches the key for 30 minutes and moves on. Any other 429 is a plain
  hold as above. Keys have no quota headers.
- A request the translator cannot represent gets a 400 and no failover.
- `count_tokens` on a ChatGPT entry or a compatible key is a local estimate
  and does not move the thread.

## API-key upstreams (P4)

The Gateway usage footer can poll live OpenAI organization credit grants using
a browser session key (`sess-...`) from `platform.openai.com` (the same web
session pattern used for Claude Billing, since OpenAI blocks standard API keys
from `/dashboard/billing/credit_grants`):

```sh
printf '%s\n' "$OPENAI_SESSION_KEY" | bb gateway account billing-connect <openai-api-account-id> --key-stdin [--org <org-id>] [--org-name <name>] [--owner <chatgpt-account-id>]
```

Set `--owner` to the signed-in ChatGPT Gateway account ID to show the API bar
in that account’s footer row. Footer refresh and periodic usage polling keep
the grants up to date. Remove the session with
`bb gateway account billing-disconnect <openai-api-account-id>`.

You can still save a manual dated snapshot without a web session key:

```sh
bb gateway account openai-credit-snapshot <account-id> '<snapshot-json>'
```

The snapshot JSON contains `organizationName`, `observedAt` (Unix
milliseconds), and `grants` (`grantedUsd`, `remainingUsd`, `expiresAt`). Set
`ownerAccountId` to the signed-in ChatGPT Gateway account ID to show the API
bar in that account’s footer row. Saving replaces that account’s previous
snapshot.

For a unified X Subscription, the footer can show one weekly usage row for
Grok and Cursor. Record the dashboard reading with
`bb gateway x-usage-snapshot '<snapshot-json>'`. The JSON contains `plan`,
`weeklyUtilization` (from 0 to 1), `resetDate` (YYYY-MM-DD as displayed),
`observedAt` (Unix milliseconds), `extraSpentUsd`, and `extraBalanceUsd`.
Run the command without JSON to read the saved snapshot.

`bb gateway x-usage-refresh` reads the same shared weekly allowance through
the signed-in local Grok CLI. Enable a five-minute refresh with
`bb gateway config set xUsageRefresh true`. This uses Grok's local ACP billing
method and does not make a model request. A failed refresh keeps the last
successful reading.

To offer Grok 4.7 Build Fast through the Gateway, sign in with Grok Build
on the Gateway server and run `bb gateway grok-build-connect` followed by
`bb gateway setup host`. This route uses the local Grok Build credential and
the Grok Build Responses backend. It does not add an API key or configure a
fallback. The native CLI owns the sign-in and token renewal. The backend is
CLI-specific, so the route may require updates when Grok Build changes.

To offer Composer 2.5 through the Gateway, sign in with Cursor Agent and run
`bb gateway cursor-composer-connect` followed by `bb gateway setup host`.
The Gateway launches the official Cursor ACP server with Composer pinned at
startup. Nano Codex tools are exposed through a package-owned MCP bridge. Tool
calls return to the harness for approval and execution. Cursor never executes
the harness tools itself. No Magpie package, service, or installation is used.

For Google Antigravity, `bb gateway antigravity-usage-refresh` reads the
signed-in local `agy` CLI and updates the weekly quota bars and reset times.
Enable a five-minute refresh on the Gateway server with
`bb gateway config set antigravityUsageRefresh true`. Turn it off with the
same command and `false`. This requires a signed-in `agy` on that server's
PATH. A failed refresh keeps the last successful reading.

You can also record results from the Models & Quota panel with
`bb gateway antigravity-usage-snapshot '<snapshot-json>'`. The JSON contains
`plan`, `observedAt` (Unix milliseconds), and `groups` with `name` and
`weeklyUtilization` (from 0 to 1) for each model group.

Boundless keys configured with the official API origin show the team credit
balance, key spend, and optional key limit under Credentials and in
`bb gateway account list`. Gateway reads Boundless's balance endpoint with the
existing key. A failed read preserves the last successful snapshot and its
timestamp for the current Gateway session.

API keys bill per token. Use them as fallbacks, not as the primary, unless
that is the point.

| Kind | Protocol | Base URL | Examples |
|---|---|---|---|
| `claude-key` | Messages | `anthropicUpstreamBaseUrl` (api.anthropic.com) | Anthropic API key |
| `anthropic-compatible-key` | Messages | required; what the vendor documents for `ANTHROPIC_BASE_URL` | Kimi, GLM |
| `responses-compatible-key` | Responses | required; what the vendor documents for `OPENAI_BASE_URL` (ends in `/v1`) | OpenAI API, OpenRouter |

Why these three: the hub only needs to know the wire protocol and where to
send it. Vendors differ only in base URL and model names, and the model map
covers names. `claude-key` stays separate because it predates P4, uses the
Anthropic adapter's rate-limit headers, and pools several keys like the Pooler.

```
printf '%s\n' "$KIMI_KEY" | bb gateway key add anthropic-compatible-key --label kimi --base-url <url> --key-stdin
printf '%s\n' "$OR_KEY" | bb gateway key add responses-compatible-key --label openrouter --base-url https://openrouter.ai/api/v1 --key-stdin
bb gateway chain set codex chatgpt-oauth:* anthropic-compatible-key:kimi
bb gateway chain set claude-code claude-oauth:* anthropic-compatible-key:kimi
bb gateway chain set --thread <id> claude-code claude-oauth:* anthropic-compatible-key:kimi
bb gateway model-map set anthropic-compatible-key:kimi 'claude-opus-*' kimi-k3
bb gateway model-map set anthropic-compatible-key:kimi 'gpt-6-*' kimi-k3
```

- `chain set --thread <id>` gives one thread its own chain. It replaces the
  harness chain for that thread only, while the thread runs that harness.
  `bb gateway chain clear --thread <id>` removes it.
- The key is read from stdin only (the bb CLI turns `--key-stdin` into one
  line). It is stored like the account secrets (`0600` file) and never
  printed, logged or returned by the CLI or RPC.
- Labels are unique per kind. Chain entries name one key as `<kind>:<label>`
  or every key of a kind as `<kind>:*`. Each compatible key is tried on its own.
- Model map keys are `<kind>` or `<kind>:<label>`; the label map wins. With no
  match, a key gets the client's model unchanged (nanocodex `kimi-k3` on a
  Kimi key), after omp's `gw-` prefix is stripped.
- Same protocol: passthrough with the mapped model. The ChatGPT-only field
  stripping does not apply to keys, so `max_output_tokens`, `temperature` and
  `top_p` reach the key.
- Responses client behind a Messages key (`src/translate/responses-to-anthropic.ts`):
  tool-call ids are mapped to ids Anthropic accepts, `custom` tools become a
  one-string-field tool, Codex `namespace` tools are flattened and restored,
  nanocodex's `additional_tools` input item becomes Messages tools. Reasoning
  effort becomes a thinking budget (adaptive thinking for Claude models that
  require it). ChatGPT encrypted reasoning is dropped. Anthropic thinking comes
  back as a `reasoning` item with an `mgwa1:` envelope; it is replayed only to
  the same upstream model and dropped before any Responses upstream. This works
  over the HTTP and WebSocket routes.
- Replay rule: a thinking or reasoning block goes back only to the upstream
  that made it. Anthropic accounts (Max, `claude-key`) count as one upstream,
  ChatGPT accounts as another, and each compatible key as its own
  (`<kind>:<label>`). A compatible key's own signatures, `redacted_thinking`
  data and `encrypted_content` reach the client inside an `mgwk1:` envelope and
  are unwrapped only for that key. Everything else is dropped before sending, so
  failback from Kimi to Max, or from OpenRouter to ChatGPT, never sends a
  foreign signature. Genuine Max thinking still goes to Max unchanged.
- Hosted Responses tools (for example `web_search`) and input items with no
  Messages form (for example ChatGPT `compaction`) are left out on a Messages
  key. The gateway logs this once per thread and kind, with no body content.
  Losing a `compaction` item loses the history it summarized.

## Automatic model choice (Jev, P5)

`bb gateway auto <harness> --key <label>` lets TypeSafe Jev pick the model at
each new user turn. The key is a `responses-compatible-key` holding an
OpenRouter key (`--base-url https://openrouter.ai/api/v1`). `--model <id>`
sets Jev's OpenRouter model id (default `typesafe/jev-1.13`).

- Candidates, cheapest first: `claude-sonnet-5`, `claude-opus-5-5` for Claude
  Code; the ChatGPT models of the model map (`gpt-6-luna`, `gpt-6-sol`,
  `gpt-6-astra`) for the Responses harnesses. A candidate is offered only when
  a legal, unheld, unexhausted account in the chain can serve it. One
  candidate is used without asking.
- The pick replaces the client's model. The chain then routes it as usual:
  legal guard, holds, model map and failover do not change.
- The pick holds for the thread until the next user turn; it never changes
  inside a tool loop. Only requests with client tools ask again, so Claude
  Code's title and WebSearch side calls do not. Side calls on other models
  (Haiku, FX's title model, nanocodex `kimi-k3`) keep their model.
- Fail open: an error, a confidence below 0.6, an unreadable answer, or no
  answer within 2 seconds keeps the client's model and the chain's normal order.
- Shown in `bb gateway status --thread <id>` (`Auto: auto → gpt-6-sol (jev
  0.82)`) and in the Sandboxes machine popover (`Jev: jev 0.82`).
- Privacy: each Jev call sends OpenRouter only the last user message
  (truncated to 4,000 characters) and the candidate model names. No system
  prompt, history, tool output or file content. Prompts are never logged.
- Known limit: a Claude Code subagent's first request looks like a new user
  turn, so it asks Jev again (the same rule the failback uses).

## ACP harnesses and Pi

OMP, FX, Prime Agent, and Pi speak OpenAI Responses. Nano Codex uses Responses
for its Codex harness and Messages for its Claude harness. These integrations
default to `chatgpt-oauth:*`. Claude OAuth requires the opt-in below.

| Harness | Env | Hub token | Setup |
|---|---|---|---|
| `acp-omp` | `MODEL_GATEWAY_TOKEN` | `Authorization: Bearer` | `bb gateway setup omp` writes a `model-gateway` provider into `~/.omp/agent/models.yml` (omp cannot read `baseUrl` from env) |
| `acp-fx` | `FX_E2E_OPENAI_CODEX_RESPONSES_URL`, `FX_E2E_OPENAI_CODEX_MODELS_URL` | query `?gateway_token=` | Optional `fx-acp` adapter; its host-managed auth and loopback relay need no FX login |
| `acp-nanocodex` | `NANOCODEX_API_BASE_URL`, `MODEL_GATEWAY_TOKEN` | `Authorization: Bearer`, over `WS /v1/responses` or `POST /v1/messages` | Optional: `bb gateway setup nanocodex` prints standalone `nanocodex-acp` setup |
| `acp-prime-agent` | `MODEL_GATEWAY_BASE_URL`, `MODEL_GATEWAY_TOKEN` | `Authorization: Bearer` | Optional `prime-agent-acp` adapter and Prime Agent 0.10.0; no Prime login |
| `pi` | `MODEL_GATEWAY_BASE_URL`, `MODEL_GATEWAY_TOKEN` | `Authorization: Bearer` | `bb gateway setup pi` writes `~/.pi/agent/extensions/model-gateway.js` (or under `PI_CODING_AGENT_DIR`) |

- FX's token rides in the query because core matches plugin routes by exact
  path. The adapter uses FX's native host-managed auth and private loopback
  endpoints, then relays to the contributed host-reachable URLs. The hub drops
  the query token before the upstream call. No FX OAuth file is needed.
- FX and Prime Agent read the managed catalog from `bb gateway setup host`
  to show exact routes in their BB model pickers before a thread exists.
- Codex sends its token as `x-bb-account-pool-token` (core's pool config); the
  hub also accepts `x-bb-model-gateway-token` and a bearer.
- omp sees ChatGPT models as `gw-<model>` (omp routes known ids to its
  built-in provider). `GET /v1/models` for an omp token lists them.
- Nano Codex selects only the matching subscription pool for GPT and Claude
  models, unless an explicit model route overrides the chain. Put both pools in
  the chain to use both harnesses.
- `bb gateway setup host` exports exact model routes to the Nano Codex picker.
  For models outside Nano Codex's Codex catalog, the adapter sends Messages
  and the gateway translates to the selected upstream. Refresh host setup
  after changing routes. The exported catalog contains no credentials.
- Pi and OMP discovery include the current Claude and Codex catalog, not only
  model-map targets. This includes `gpt-6.1-sol` (500,000 context, 128,000 output)
  and Spark (128,000 context/output, text only). Other current models use
  272,000 context and 128,000 output. Custom model-map targets extend this list.
  `src/model-catalog.ts` is the shared snapshot; refresh host setup files after
  changing it. Unknown custom targets use conservative 200,000/64,000 defaults.
- Bodies from these harnesses are fitted to the ChatGPT Codex backend on a
  ChatGPT entry: the model is mapped, and `max_output_tokens`, `temperature`,
  `top_p`, `stop` and `user` are dropped. Function tools that omit `strict` get
  `strict: false` so optional parameters stay optional. Explicit strict settings
  are preserved. Everything else, including nanocodex's `additional_tools` input
  item, passes through. API-key entries keep the client's request unchanged.
- nanocodex `kimi-k3`, `@cf/zai-org/glm-5.3` and `mimo-v2.6-pro` skip ChatGPT
  entries. With no key entry to serve them they get a 400 naming
  `bb gateway key add`.
- Pi (spike, Pi 0.87.1): Pi ignores `ANTHROPIC_BASE_URL`/`OPENAI_BASE_URL`,
  and `models.json` does not expand env in `baseUrl` (only in `apiKey`). So the
  gateway ships a small Pi extension that registers a `model-gateway` provider
  (`openai-responses`) from the two env values. The file is the same on every
  host and never touches `models.json`. It always registers, so BB's Pi model
  catalog (spawned without thread env) lists the models; outside a routed
  thread they cannot connect. `setup pi` refuses to overwrite a file it did not
  write and backs up a changed one.
- Hempi and family `agents` declarations named `agent-<uuid>` share Pi's chain
  and routing switch. The shared `agents` id and exact ids come from the provider catalog. The gateway
  rescans on `provider-registrations-changed`; removed ids contribute no env.
- Prime's adapter builds a private per-launch config and daemon socket. Its
  config stores only the `MODEL_GATEWAY_TOKEN` env reference. Concurrent ACP
  clients do not share worker credentials. The adapter shuts down its private
  daemon at disconnect. `bb gateway setup prime-agent` prints registration.
- `bb gateway routing <acp-omp|acp-fx|acp-nanocodex|acp-prime-agent|pi> --off` stops the env.
  These harnesses get env only while their chain names an enabled account they
  may use.

### Reconcile host setup files

`bb gateway setup host` applies the same OMP and Pi files used on sandboxes.
`--print` returns the nonsecret JSON file manifest. `--check` writes nothing and
reports `current`, `missing`, or `stale`; it exits 1 if any file needs an update.
The local command uses `BB_SERVER_URL`, or the BB server's loopback URL.

RPC `host.setupFiles({ hostId, serverBaseUrl, piAgentDirs? })` returns
`{ revision, files }`. Pass the URL the target host uses to reach BB, not the
server's loopback address. Pi dirs are home-relative; the default is `.pi/agent`.
The revision covers file content digests and the model map. No token is returned.

Standalone Pi on the BB server machine can opt in with
`bb gateway setup pi --standalone --machine <id-or-name>` (for example `hemarchy`).
This writes `~/.pi/agent/model-gateway-standalone.json` with mode 0600, without
printing its bearer token. Restart Pi after setup. BB must remain running.
BB-managed sessions always require their own contributed credentials and never
use the standalone file. Standalone launches share the saved route identity;
rerunning setup creates a new one. Rerun setup after rotating the machine token.
Remote standalone setup is not supported by this command.

Pi Fast mode sends `service_tier: "priority"` through the Responses provider.
The gateway preserves this on ChatGPT routes and translates it to `speed: "fast"`
for Claude Opus 5.5, Opus 5, and Opus 4.8. Preview models receive the required
`fast-mode-2026-02-01` beta header. Claude Fast mode uses paid usage credits,
including on subscription accounts. Unsupported Claude models run at standard
speed and the route records the dropped priority setting. Claude's returned
`usage.speed` is preserved as the Responses `service_tier` in JSON and streams.
Claude Code Fast mode also becomes priority service on a ChatGPT fallback.
The upstream chooses the served tier. Codex subscription responses can report
`default` even with native Fast mode, so that label alone does not establish
whether acceleration occurred.

`scripts/apply-setup-files.mjs` is the standalone Node applier for remote hosts.
Copy that one file and pass `{ home?, files, check? }` as JSON on stdin.
Its stdout is `{ files: [{ path, status, changed, backup }] }`.
It validates all files before writing, rejects traversal and symlinks, preserves
unrelated config, refuses unmanaged conflicts, and backs up changed files.
Run it as the host user. A check creates no directories or backups.

## Claude OAuth opt-in

Claude subscription OAuth is restricted to Claude Code by default. An operator
can accept the third-party harness risk with
`bb gateway config set allowClaudeOAuthAcrossHarnesses true`. Both chain validation
and request selection enforce this setting. Then add `claude-oauth:*` to the
needed harness chains. Turning it off requires removing those chain entries first.

For a selected Claude OAuth account on an opted-in Responses harness, Gateway
starts an isolated Claude Code CLI process to construct the native Messages
request. Install `claude` on the Gateway host. The process receives no account
credentials and can only send one request to a private loopback capture endpoint;
Gateway sends the captured request using the selected account. History, signed
thinking blocks, declared tools, native CLI headers and response streaming are
preserved. Gateway maps native MCP tool names back to the caller's tool names.
It checks that Claude Code registered every declared tool before sending the
request; missing tools fail over instead of silently becoming text-only turns.
The inert MCP subprocess runs from the private request directory, including
when BB's executable is Electron. The worker stops before Gateway contacts
Anthropic. At most four workers run and sixteen wait. This opt-in is unavailable on
Windows because process-group cleanup cannot be guaranteed there. If CLI
construction fails, the normal chain fallback applies; no subscription request
is sent from that worker.

OMP and Pi start with the requested model's subscription family when the chain
starts with subscriptions. They preserve the remaining fallback order. Explicit
API-key primary entries keep their configured priority. The observed route records
both the requested and served model so a native Claude role is not shown as fallback.

## API spending

Configured API accounts run automatically in chain order, including automatic
model choice through Jev. Model Gateway adds no spending approval, request-count
limit, or approval expiry. Billing limits, prepaid balances, auto-reload settings,
and key restrictions are enforced by the upstream provider.

## Background inference for Journal

Two RPC methods give the Journal plugin short completions on the ChatGPT
subscription pool. Agent threads are not involved. Only `bb.sdk.plugins.callRpc` from plugin id
`journal` may call them. Any other caller gets `forbidden` or `available: false`.

- `inference.status` (input `null`) returns `{ available, models, usableAccounts,
  inFlight, maxConcurrent, retryAt, reason }`. It makes no model call.
- `inference.complete` takes `{ system (1–16,000 chars), input (1–64,000 chars),
  model?: "gpt-6-luna" | "gpt-5.6-luna", schema?: { name, schema } (≤16 KiB JSON),
  timeoutMs?: 1,000–60,000 (default 30,000) }`. The three text fields together
  must fit in 128 KiB of JSON. It returns `{ ok: true, text, model, billing:
  "subscription", usage }` or `{ ok: false, code, message, retryAt }`. The code is
  one of `forbidden`, `unavailable`, `rate_limited`, `busy`, `timeout`,
  `stopped`, `upstream_error` or `invalid_output`. A bad input shape is an RPC
  `invalid_input` error. `text` is the raw model text. When you pass a `schema`,
  the text is JSON under `text.format` `json_schema` with `strict: true`. The
  caller still validates it.

Only enabled ChatGPT OAuth accounts serve these calls. The usual account loop
handles priority, token refresh, quota headers and 429 holds. API keys,
compatible keys, Claude OAuth, chains, the model map, model routes, Jev and
thread routes are never used. There is no paid fallback. A held or exhausted
pool returns `rate_limited` with `retryAt` and does not wait. At most two calls
run at once; a third gets `busy`. Gateway shutdown aborts calls in flight with
`stopped`.

Limits: the ChatGPT backend rejects `max_output_tokens`, so the gateway does
not take an output-token limit. Output is capped at 64,000 characters of text
and 4 MiB of stream instead. Only the two Luna models are accepted. Usage is
`null` when the backend sends no token counts.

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

## BB upgrade caveat

BB core 0.46.1 checks contributed env entries with a strict schema. An entry
may carry only `name`, `value`, and `reason`. The gateway's token entries in
`src/server.ts` must not add a `secret` field, or BB rejects every
contribution. Check the bundled `bb-app` types again before adding fields
after a BB upgrade.

## Coexistence with the Account Pooler

Only one of `account-pool` or `model-gateway` should drive a given provider's
environment at a time. The gateway checks `bb.sdk.plugins.list()` for
`account-pool` before contributing env for `claude-code`/`codex`; while the
Pooler is installed and enabled, the gateway contributes nothing for those
providers and reports
`Gateway: blocked by Account Pooler routing` as its health label.
`bb gateway doctor` reports the coexistence state, including the Pooler's own
`Proxied` health label where visible.

BB core resolves a provider's health label from the *first* loaded plugin
that has any env resolver registered for it (`resolveProviderEnvHealth` in
`plugin-service.ts`), independent of which plugin's env entries actually won
name collisions. That means the Pooler's `Proxied` label is only guaranteed
visible through `providerStates` when the Pooler happens to load before the
gateway — it is not a reliable *absence* signal. `bb.sdk.plugins.list()` is
the load-order-independent signal and is what gates env contribution; the
`providerStates` check is a secondary, confirming diagnostic used only inside
`doctor`.

## Migrating from the Account Pooler

`bb gateway import-pool` copies the Pooler's account metadata and secret files
into the gateway's own store, preserving file mode, without re-authenticating
and without ever printing secret values. The Pooler's account list lives in
the shared host `bb.db` (table `plugin_kv`, row `plugin_id='account-pool',
key='accounts:v1'`), not in the Pooler's own per-plugin `data.db` — a plugin
cannot call another plugin's `bb.storage.kv` live, so `import-pool` reads that
row directly from `bb.db`. Secrets live at
`<dataDir>/plugins/account-pool/secrets/accounts/account-<uuid>.json` (mode
`0600`) and are copied byte-for-byte.

After importing, disable the `account-pool` plugin. Until then the gateway
routes nothing for `claude-code` and `codex`.

## Building and packaging

Use `npm run build` for release artifacts. The package-local build wrapper runs
`bb plugin build`, then makes absolute source-map paths package/dependency-relative.
It preserves mappings, names, and source content. Direct `bb plugin build`
does not perform this release sanitation.

The npm `files` allowlist includes the server bundle, map and metadata; app JS,
CSS and metadata; the ESM package marker; the gateway icon; the operator skill;
the standalone `scripts/apply-setup-files.mjs` helper; licenses; README,
changelog and the V1 contract. The server bundles its setup helper import.
The standalone copy remains available for its documented portable use.
Npm packages load the prebuilt artifacts. Git/path builds keep their source
files. Tests, synthetic TLS fixtures, development source, and local state are
not in the runtime tar. Tests and fixtures remain unchanged in public Git.

The current registry range is `^0.3.0` with tag prefix `model-gateway/`.
Version 0.3.2 is intended for the new immutable `model-gateway/v0.3.2` tag.
The lead owns the fresh conflict check, tag and publication. No existing release
tag should move. Building or packing does not install or reload the plugin.

## Third-party code

See `THIRD_PARTY.md`. The upstream ports (`src/upstreams/`, `src/hub.ts`,
`src/contracts.ts`, `src/rpc.ts`, `src/operations.ts`, `src/realtime.ts`,
`src/cli.ts`, `src/server.ts`) are forked from the core Account Pooler
(MIT, Michael Yong 2026). `src/translate/` is adapted from opencodex (MIT);
`src/translate/tool-call-id.ts` is vendored from it.
`components/ui/` and `lib/portal-scope.ts` come from BB shared UI and the BB
shadcn registry, as in the other plugins in this repo; `THIRD_PARTY.md` lists
the files.

### Reconnect a subscription account

Use **Reconnect** in an account's menu or details to sign in to the same Claude
or ChatGPT account again. The existing account ID, priority, enabled state, and
route entries stay in place. Signing in to a different provider account is
rejected before saved credentials change.

The corner usage popup shows account errors with a **Reconnect** button instead
of stale usage bars. Its timestamp identifies the last successful update. The
popup displays cached data immediately and checks account status on each open.

### Exact model fallback routes

`bb gateway model-route set MODEL responses-compatible-key:primary responses-compatible-key:backup`
routes one model through the listed keys in order. Existing single-key routes remain valid.
Use `model-map` per key when providers use different model IDs. Pre-output upstream
failures advance to the next key; committed output is never replayed. If every key
fails, the request fails without using the harness subscription chain.
