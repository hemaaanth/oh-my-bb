# Changelog

## Unreleased

- Send Cursor Composer and Grok Build through one local-upstream table (`src/upstreams/local-upstreams.ts`). The hub no longer compares their base URLs and keys itself. A failed local send now reaches the upstream error log like any other connection failure.

- Decide every upstream failure from one failure table (`src/failure-table.ts`). Each row sets the status, the account or model hold, whether the next account or chain entry is tried, and the message. Subscription, API-key and compatible-key upstreams now classify credit, quota, rate-limit, edge-page, auth, capacity and transport failures the same way.

- Keep every Gateway hold in one place (`src/holds.ts`): the operator hold, the account hold (credit bench, retry-after, edge page) and the model capacity hold. Model capacity holds are now saved in a `model_hold` table, so a plugin reload no longer forgets a model that is at capacity. When every account is held, the Gateway still answers 429 with `retry-after`, so BB provider retry waits for the reset instead of spending its retries.

- Stop failing long native Claude Code history replays with "output exceeded the transport limit". Verbose output grows with the number of replayed frames, so the Gateway now caps only one unterminated stdout line (8 MB) instead of the total output.

- Collapsed usage panels show a small colored bar beside the peak percentage and hide the plan name until opened. Usage bars are green under 60% used, yellow under 90%, and red from 90%.

- Show Antigravity five-hour windows when agy reports them, as `Gemini 5h` and `Gemini 7d` rows.

- Give every Gateway usage panel the same layout. The header shows the provider icon, the signed-in email, and `Plan · peak%`. Each row shows a short label, the bar, the percentage, and the reset countdown. The footer shows provider extras on the left and `Updated … ago` on the right. Grok and Antigravity now show their signed-in email and icon. Antigravity rows read `Gemini` and `Other`. Grok drops the separate reset date and the underlined dashboard link.

- Add native Cursor Composer 2.5 routing through Cursor Agent's official ACP interface. Keep the session in an isolated temporary workspace, return tool calls to the originating Responses client for approval and execution, and expose the route to BB, Nano Codex, OMP, and Pi without depending on Magpie or another gateway.

- Refresh X subscription usage from Grok's official ACP billing method and Google Antigravity usage from the signed-in local client. Show both in the Gateway usage footer, preserve the last successful snapshot when refresh fails, and keep either background refresh independently configurable.

- Advertise a routed model's own limits, and clamp a harness reasoning effort the routed model rejects. `COMPATIBLE_KEY_MODELS` now carries the context window, output ceiling and accepted `reasoning.effort` values for models that a `responses-compatible-key` serves verbatim; `GET /v1/models`, the OMP block and the Pi extension all read it. A level outside a model's documented list (`medium` or `minimal` where the vendor accepts only `none`, `low`, `high`, `xhigh` and `max`) is clamped to the nearest documented level, tie upward, instead of failing every request with a 400. Models without a list keep the client's effort unchanged.

- Use picker-style names for routed models, as 0.3.1 did for catalog models. `COMPATIBLE_KEY_MODELS` entries take an optional `displayName`, and `GET /v1/models` returns it as `name`; OMP labels a discovered model by that field, so a routed model showed its raw vendor ID in the picker. Transport IDs and routes are unchanged.

- Compact subscription API credits into one API usage row with the same percentage-used bar and day countdown as limit rows. Read the remaining subscription grant from the linked Console organization, excluding purchased and other promotional credits. Keep exact dollar amounts and grant holds in the tooltip. The optional Console balance session can be connected or removed separately.

- Show the subscription API credit benefit from Claude Billing: linked organization, monthly USD credit, next credit date, and grant holds. Connect an optional account-verified web session with `account billing-connect <id> --key-stdin`; remove it with `account billing-disconnect <id>`. Billing does not accept subscription OAuth tokens. Quotas and routing remain independent of Billing refresh failures.

- Add per-thread chains. `bb gateway chain set --thread <id> <harness> <entry>...` gives one thread its own chain; `bb gateway chain clear --thread <id>` removes it. The thread's own chain applies only while that thread runs the named harness. The legal guard checks it like a harness chain. `chain show` lists thread chains, and `chain show --json` adds them under `threads`.

- Add Reconnect to subscription account menus, details, and footer errors. Reauthorize the same account in place, preserving its ID, priority, enabled state, and routes. Show account errors in the usage popup instead of stale bars, and recheck account status on each open.

- Handle BB 0.47 model discovery with null thread and project IDs. Threadless provider environment resolution returns no thread credentials instead of failing validation; routed inference is unchanged.
- Treat HTML 401/403 pages as temporary upstream failures with a minimum 60-second account hold and `Retry-After`, rather than permanent authentication errors. Retry automatically after the hold. On startup, release HTML pages saved as account errors by older versions; real JSON authentication failures still require credential recovery.
- Apply Claude model mappings to API keys configured with the official `https://api.anthropic.com` base URL. Explicit compatible-key mappings still win; other vendor endpoints keep their own model names. A key's pre-stream 404 now tries the next configured account instead of terminating the chain.

- Serve Codex web search (`POST /v1/alpha/search`). The request goes byte for byte to a ChatGPT OAuth account in the thread's chain, in chain-entry order, with the existing refresh, 429 holds and `Retry-After`. It never uses Claude, API keys or model mapping, and it never changes the thread's route.

- Size translated fallbacks by the body they actually receive. Responses `input_image` and `input_file` data URLs now cost a flat media allowance instead of counting as text. Foreign reasoning and `compaction` items that the translation drops are no longer counted. Each fallback model is checked against its own window. When the primary failed, was held or was at capacity, its 429 or 503 and `Retry-After` are returned instead of a false "Compact the thread". When only a too-small translated model is left, Codex gets `context_length_exceeded` and Claude Code gets `prompt is too long`, so both compact.

- Add `inference.complete` and `inference.status` RPC methods. The Journal plugin uses them for subscription-only background completions on the ChatGPT OAuth pool. They never use API keys, chains, model routes or Jev, and they create no thread routes. The models are Luna only, and input, output and concurrency are capped.
- Use one canonical routing SVG for settings, navigation, setup, and the usage footer.
- Group routes, preferences, and upstream credentials. Shorten help and move machine setup to a dedicated page linked from More.
- Match standard settings with outlined, recessed groups, 12px padding, and quiet row dividers.
- Keep advanced controls aligned in narrow panes and preserve saved Jev keys while accounts load or are unavailable.
- Use centered desktop editors and mobile drawers. Keep model mappings and Auto details behind closed disclosures, and give every upstream choice a consistent subtitle.
- Show friendly API-key names without changing stored labels or route IDs. Keep API keys out of subscription usage, and omit unsupported quota controls from their details.
- Restore focus to the owning menu trigger after an editor closes.

- Remove gateway API spending approvals, request-count limits and expiry. Configured API accounts and Jev now run under upstream billing and key protections.

- Keep Pi and other Responses clients' function tools non-strict on ChatGPT
  when they omit `strict`. Optional tool schemas otherwise produce empty
  `incomplete.max_output_tokens` replies with zero usage. Explicit strict
  settings and API-key upstream requests are unchanged.

## 0.3.2 — Pending immutable release

- Add `threadRuntimeStatusV1`, an authenticated, exact-thread cached read for
  SDK clients and Machine. Return only bounded observed identifiers and
  fallback metadata, with explicit missing/stale/expired state. Never resolve
  today's chain as historical state or perform host, secret, token, or remote
  work on reads. Existing RPCs, routing, accounts, discovery, and UI are unchanged.
- Sanitize build-machine paths in production source maps. Publish an explicit
  runtime asset allowlist without source tests or synthetic TLS fixtures.
  Public Git test sources and fixture bytes are unchanged.

## 0.3.1 — 2026-10-21

- Simplify the fallback pill to a vendor logo and model name on a subtle yellow tint.
- Use picker-style model names in gateway labels, OMP and Pi.

## 0.3.0 — 2026-10-21

- Route shared Agents and Hempi through the gateway. Managed runs fail when
  required gateway settings are absent instead of using native credentials.
- Add explicit operator opt-in for Claude OAuth across harnesses, with the
  existing Messages/Responses translation and model-family fallback maps.
- Require a thread-specific API account grant before billing: 15 minutes,
  10 attempts, one at a time. The composer offers approval only when needed.
- Reconcile OMP roles, Pi defaults, helper routing and native model registration
  through the existing host manifest, including sandbox create/heal/resume.
- Advertise model context, output and input metadata in OMP and Pi setup.

- Decode Codex's zstd requests before inspecting the model and applying routing.
- Model discovery no longer overwrites the chat's observed model route with an
  unknown model. Only inference requests update the route.
- A quiet composer pill shows the effective model during fallback. It disappears
  on the primary route and leaves the model selector unchanged.

## 0.2.0

- A request that waits out a short rate-limit hold no longer fails with 429
  when Node's timer fires a few ms before the hold ends.
- The "Needs configuration" message, shown when no account or API key is
  enabled, now names `bb gateway account add` and `bb gateway key add`, and
  says to run `bb plugin reload model-gateway` afterwards, because adding an
  account does not clear the banner by itself.
- Every non-Claude harness goes through the Gateway. Hempi and `agent-<uuid>`
  providers get per-thread Pi Gateway env, found from the provider catalog and
  rescanned when registrations change. The new `acp-prime-agent` harness runs
  one private Prime daemon and config per launch, with its token passed only as
  an env reference. `fx-acp` runs host-managed through a private loopback
  relay and needs no FX login. Pi and OMP share the nine-model Codex catalog.
- `bb gateway setup host [--print|--check]` writes the files omp and Pi need,
  through a new `host.setupFiles` RPC. A standalone `apply-setup-files.mjs`
  does the same inside sandboxes.
- The sidebar footer shows usage limits for each authenticated account, labeled
  Model usage. It opens from a short-lived cache and refreshes on demand.
- The footer and `bb gateway account list` show how many one-off reset credits
  a ChatGPT account has. The count is `available_count`, as ChatGPT's own app
  shows it.
- A Claude OAuth account gets one short retry on a connection failure or an
  HTTP 408, 500, 502, 503, 504, or 529 before the request moves to the next
  chain entry. A thread's route records why it fell back (`fallbackCause`).
- When a Responses upstream sends its answer only in the final `completed`
  event, the translator now returns that answer to a Messages client. A
  `completed` event with no content becomes a retryable error.
- The thread header route badge is gone. The Sandboxes plugin shows the route
  in its machine popover.
- Pi provider discovery runs only in the service, so plugin loading is no
  longer blocked.
- Fixes: the footer no longer crashes on usage cached before reset credits
  existed. The applier CLI has no top-level `await`, so BB can bundle it.
- Requires BB 0.46.1 and plugin SDK 0.6.49, the SDK stable BB ships. Development uses vitest 4 and
  TypeScript 7.
- Removed the unused `@radix-ui/react-dialog` dependency, an unused badge
  component, and a dead constant.
- Docs: the README and skill now say BB 0.46.1 rejects a `secret` field on
  contributed env entries. The skill no longer describes the removed thread
  header badge. The overview opens with the plugin description.

## 0.1.0

- A hub in the BB server that pools Claude and ChatGPT accounts and optional
  API keys behind one chain of upstreams per harness. When one runs out, the
  next request of the running thread goes to the next entry.
- Translation between Anthropic Messages and OpenAI Responses, with replay
  guards so reasoning data from one upstream never reaches another.
- API-key upstreams: Anthropic keys, Anthropic-compatible keys (Kimi, GLM), and
  Responses-compatible keys (OpenAI, OpenRouter, others). A key whose credit is
  gone is benched for 30 minutes.
- Model map, optional automatic model selection through Jev, and a Settings
  section for upstreams, routes, and advanced options.
- `bb gateway` CLI, an agent skill, and the `thread.route` RPC.
