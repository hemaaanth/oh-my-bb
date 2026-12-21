# Sandboxes 2C contracts and migration manifest

## Native ownership and cleanup

BB owns machine allocation, durable checkpoints, enrollment, retirement and retries. Native provider IDs are unchanged. A failed provider delete or an unsupported allocation-key lookup returns `failed`, never `removed`. Cancellation stops the local operation without confirming removal. Boat, E2B cannot currently prove allocation-key cleanup. Their native pending resource stays retained.

For uncertain cleanup, retain the native resource and provider ID. Review the exact allocation in the provider's supported console or API under separate owner authorization. Verify removal there before reconciling BB's pending cleanup through supported native controls. Do not edit the core database or delete an unrelated machine. There is no package command that safely clears an unidentified orphan. If native controls cannot reconcile an old malformed resource, request native BB support with the retained resource evidence. Legacy checkpoints and BB hosts remain until provider removal succeeds.

## Existing behavior import and optional integrations

`integrations:v1` is Sandboxes-owned KV. Fresh installs have Credentials, Catalog, Agents and Projects call paths off. Owner-client-only `updateIntegrations({name,enabled})` changes exactly one named flag, serialized with imports against the latest stored row. Untouched fields and the import receipt are retained; absent fields are not materialized as explicit false. Old whole-map writes and unknown names are rejected, so stale clients cannot reverse another flag's opt-out. No presence-based auto-enable or startup sibling loop.

`importIntegrations` accepts `{schemaVersion:1, sourceGeneration, sourceSemanticDigest, values:{projectEnvironments,catalog,agents,projects}}`. It is an explicit owner-client-only one-generation import of an inventoried existing installation's effective call paths. This does not claim past consent, approve skills, expand credential scope, or enable a sibling plugin. Existing destination fields, including false, win. The same generation/digest/values is a no-op; a mismatch fails. Values and receipt are committed in one KV write. Back up the original row before import. Unresolved active legacy selections remain with their original owners and scope until 3C.

Legacy attachment assignment writes are blocked during 2C. The machine menu retains a read-only projection of the exact existing credential/tool/skill/agent IDs, including unresolved IDs. No records are deleted or broadened. Use each source owner's project settings for new runs. Native lifecycle, Always on, footer, and header controls remain until their accepted replacements.

Browser retains its own opt-in and verified `prepareSandboxV1` boundary. There is no duplicate Sandboxes Browser flag. Rejection or absence causes no empty-payload identity provisioning. Browser cleanup/release boundaries are unchanged.

Model Gateway is required for this package's managed model runtime. There is no local-login fallback. Native create/resume checks the required running dependency before allocating or waking. Gateway setup must succeed before the provider reports agent-ready. This metadata/setup check is not proof that an account can complete a model request. Standalone source/install/configuration/status work without siblings; managed-model runtime does not.

Resume ordering is required-dependency metadata check → provider resume → native bootstrap/connection → Gateway setup verification → Browser's opted-in provisioning → connected-host preview restoration. A setup failure after connection can leave compute awake; this adapter does not delete the machine, data or checkpoint. Reconcile the native lifecycle state before retrying setup/resume. No automatic sleep is claimed. C5 runs separately on native thread activity; it is not a prompt barrier or a strict next step in this sequence.

## C5 stage observation

`projectPreparationStatus({threadId})` reads a persisted Sandboxes observation for the exact native environment/project/host/workspace. It does not start preparation, wake a host, fetch credentials or call a sibling. Credentials owns the underlying job.

`project-preparation:v1:<target-digest>` KV records `state`, `jobId`, `reason`, `retryable` and optional `sourceVersion:1`. Read-only status exposes cached eligibility, never durable retry authority. Legacy failed/ready caches project unknown; legacy not-ready retains its label with retry disabled. They require explicit same-job reconciliation before versioned eligibility can be displayed. No error-text classification or legacy status fallback.

Credentials owns `preparationOutcomeV1({jobId})`. Sandboxes validates its strict version-1 union and exact job identity. Missing/old/malformed/unsupported methods or responses, RPC loss, unavailable jobs and unconfirmed completion fail closed. `retryProjectPreparation` requires owner-client authority and a cached versioned eligible observation, then re-reads that source immediately before one fresh start. Only fresh `retryable:true` permits replacement. Same-target concurrent retries share one operation; observation in progress blocks a new retry. Cached eligibility is consumed with an unknown checkpoint before start, so lost start responses cannot replay after reload.

`reconcileProjectPreparation` only re-observes the known job ID. Source reload/expiry never implies cancellation or retry permission. Catalog participation always remains unconfirmed under its legacy materialization contract, even when its old result says ready. Safe retry is unavailable then; refresh or another human action cannot manufacture stop proof. Running jobs resume local observation by the same ID. Disposal stops local polling only, not the remote process. This protocol does not provide source-global serialization or a prompt barrier.

While a local observer is polling, owner Refresh performs one bounded read of the same job instead of awaiting the polling lifetime. Concurrent Refresh requests share that read. A changed operation or job checkpoint discards its late result. Refresh never starts or retries preparation; cached eligibility still requires the separate fresh-source retry check.

The existing Credentials wire contract still exposes no binding/profile/token revision and no remote cancellation API. Automatic invalidation waits for that source-owned contract. Proposed dependency (not implemented): a bounded read `workspacePreparationRevisionV1({projectId,hostId,workspacePath}) → {revision,selectionRevision,profileRevision,tokenRevision}` with opaque revision strings and no secret material. Source owner must define atomicity and token-rotation semantics before a consumer uses it. `sourceVersion` identifies the outcome wire only, not a configuration revision.

## Image builder

The builder and runtime upgrades use one local Docker/Buildx pipeline. No source repository or GitHub workflow is required. `image-recipe:v1` stores the optional tool IDs and a revision. A stale recipe is refused before image configuration writes. Goldsky and HubSpot default off. Required runtime components remain fixed. Reads and saves never build, register, activate or heal anything.

Prepared contexts capture selected tool IDs, extra packages and verified Browser artifacts. The Docker ARG/ENV and `bb.image.tools` label name the selection; excluded harness labels are `disabled`. The same selection controls installer and smoke-test behavior. The old build-repository RPCs, CLI import and dispatcher are removed; historical KV is retained without runtime use.

## Browser artifact and image provenance

`docker/browser-runtime.tar` is a regular package-local file. `docker/browser-runtime.provenance.json` records exact source commit/tree, version, deterministic build recipe, per-file modes/hashes, input digest and archive hash. The source-controlled receipt is the reviewed trust root. Do not accept an arbitrary receipt from a runtime caller.

Offline verification: `node docker/verify-browser-runtime.mjs`. This checks the archive hash, exact file set, every input hash, input-manifest digest and package identity. Docker verifies before installation and rejects mismatching build arguments. Runtime context staging rejects sibling symlinks or missing/tampered receipts. The local builder passes the expected source/input/archive digests. Registration requires all three OCI labels on the immutable image digest, not just a Browser version label.

SQL migration history is immutable. 2C appends only `sandbox_image_provenance`. It links image ID to immutable image reference and verified source/input/archive digests. `browser-runtime.compatibility.json` independently lists reviewed artifact identities supported by `sandboxes-v1`; retain compatible historical entries when the current build artifact changes. Manual image reactivation and project-specific image pinning are removed from the UI, RPC, CLI and runtime manager. Historical image rows and immutable SQL remain for existing defaults and audit; no database history is deleted. Build-time artifact verification remains required for new image registration. The harness-heal script does not replace Browser runtime archives.

To reproduce the archive, export only `plugins/browser` at the receipt's exact public commit. Verify every source file against the accepted source manifest. Pack `package.json docker browser-extension THIRD-PARTY-NOTICES LICENSE` using GNU tar `--sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner`. Review changed inputs before updating the receipt, Docker pins and archive together. Never build from a live Browser root or an old private sibling.

## Settings migration and UI

`preferences:v1` stores nonsecret behavior values, revision and a native-settings import receipt. One-generation import preserves explicit destination false/empty values. The first registration still exposes the old native behavior fields; reload only this plugin once to finish hiding those declarations. The next registration reports `migrationPending:false`. Old native values and static secret identities are not deleted. Saving Preferences is revision-checked and does not run setup; no-op saves do not change the row. Before rolling old code back after preference edits, freeze writes and reverse-export the new values through supported same-plugin settings APIs.

Static provider credentials are declared in native Configuration under their existing secret key identities. The existing provider secret-file and absent-only dotenv readers remain; their files are not deleted, rotated or copied into nonsecret preferences. A newer explicit native value wins. Actual live identity/precedence equality remains an integration-owner cutover check.

Settings use a 760-pixel outer maximum, 16-pixel sides and 728-pixel content maximum. Native static plugin/provider SVG identity, footer and menus are retained rather than replaced. The compact native machine popover/drawer is the deliberate width exception; it is not a second full settings page. Preferences, provider/image controls and Oh My BB are boxed; More is collapsed. Capacity and operational upgrades require explicit actions. Error/loading states and drafts remain visible. No core styles or profile hacks are used.

## Remaining release limits

The unused legacy standalone snapshot publisher is retired from the public source and package. No replacement bootstrap or snapshot builder is supplied. Native Freestyle runtime, configured provider snapshot selection, settings and stored snapshot data are unchanged. No snapshot was built or published. Provider lifecycle, accounts, network and image acceptance require separate owner authorization. Offline synthetic fixtures do not certify paid infrastructure.

Standard startup enforces enabled agent harness versions from the shared image, or bundled Dockerfile pins before any image is registered. Existing vendor binaries are not accepted solely because they are present. Repair failure blocks preparation; an explicit custom Dockerfile retains its versions. Modal stdin closes through its WritableStream so EOF follows the bytes written, and stdout/stderr are forwarded during execution.

## Exclusive desktop viewer

`desktopOpenV1` / `desktopCloseV1` remain optional plugin-only RPCs. Their return
shape is unchanged. Browser and Sandboxes have no cross-package runtime imports.
Each fifteen-minute desktop grant owns one viewer lease and one pending upgrade
or live socket pair. Token-only streams, duplicate same-lease sockets and revoked
leases are rejected before voxl. Transfers cancel pending upgrades and close both
socket halves; late callbacks cannot restore the old generation.

The root URL is a controlled wrapper. The fragment bearer authorizes bounded,
same-origin JSON POSTs to `/viewer-lease` for acquire, status, transfer and release.
`/view`, `/stats` and `/ws` require both bearer and current lease in
`token=<grant>.<lease>`. The gateway strips viewer credentials before forwarding.
Watch mode remains server-enforced. Status never discloses the owner's secret.

Only Browser can request `loopback` for the BB server's own host. Browser
compares the panel origin with the server's loopback origin. Remote panels
and other machines still use a Connect tunnel.

Only an interactive grant from Browser for a private TigerVNC display can
enable uploads. Browser creates an owner-only directory beside the verified
socket with suffix `.drops` and deletes it on display teardown. The host
requires voxl 0.4.x from 0.4.1 onward. The active socket lease and same-origin
checks cover `POST /files/drop/start`, batch-bound `PUT /files/upload` into
`Drops` and `POST /files/drop`. Revoking the socket aborts pending uploads.
voxl limits individual files to 100 MiB. Listing, downloads, general uploads
and subdirectories stay blocked.

The producer reads its own BB server's `bb connect status --json` only during
explicit viewer opening. Optional `appOrigins` carries the exact loopback,
configured app and own connected public origins through the host contract and
parser. The sandbox port tunnel is not a parent-app origin. `appOrigin` remains
an optional single-origin input for older producers. New UI/host code must be
deployed together to use the complete list.

Embedded frames declare `parentOrigin` in their fragment. It must belong to the
server-supplied allowlist. Message handling also requires the exact parent
window and declared origin; replies target that origin, never `*`. The first
message cannot establish trust. CSP lists the same exact origins, not all
`*.getbb.app` sites.

BB Desktop Viewer v1 requests use `protocol: "bb-desktop-v1"` and a request `id`.
The wrapper checks the declared parent against the server's origin allowlist.
A Browser panel adds `panel=1` to the fragment. In that mode the wrapper hides
voxl's floating toolbar and skips preparing a pop-out ticket. It reports
`frame` to the exact parent only after the stream has displayable content.
The parent checks both frame source and origin. The `keyboard` action opens
the child's mobile keyboard. Fullscreen belongs to the surrounding panel.
If the embed does not load, Browser must close the grant before using its
own page transport.

Other desktop viewers retain the transfer protocol.
`transfer` returns `url` and absolute `expires`. The same unconsumed ticket is
reused for the current generation until the outer fifteen-minute grant expires.
`accept` consumes a placement ticket; `takeover` explicitly returns ownership;
`release` ends it. `viewing` and `elsewhere` notifications clear client readiness.
A `ready` notification carries the prepared URL and expiry only to the exact
trusted declared parent. Components retain it only in memory and clear it on
expiry, ownership loss or session replacement. The user's click synchronously
calls public SDK `useBbNavigate().openUrl(url)`, respecting browser preference
without requiring a `WindowProxy`. The standalone wrapper uses a prepared
`target="_blank" rel="noopener noreferrer"` link. Never reserve `about:blank`
or await a transfer before opening. SDK acceptance alone is not delivery proof.
Issuance does not revoke the current viewer. Destination consumption does.

The wrapper removes revoked frames and their workers. It never automatically
reacquires after revocation or poll failure. **View here** explicitly returns
ownership even if pop-out unload delivery was lost. Fullscreen preserves the
same wrapper, lease, child frame and socket. Inline/panel placement uses tickets,
not a visibility-timer takeover; another app tab or direct link still follows
the server lease. Mode replacement closes the old grant before opening the next,
and close drains pending opens. No retiring streams or stacked frames remain.

Browser records cleanup ownership before it calls the open RPC. A lost
response requires a confirmed close before page fallback or resume.
An unconfirmed close retains both consumer cleanup and the Sandboxes hold.

Private and shared displays require fixed 1920×1080 geometry. TigerVNC rejects
remote size changes; voxl resize is disabled. Contain scaling includes upscaling
and letterboxing without changing input coordinates. Nonconforming live displays
fail with a drain/restart requirement, never a silent resize. A Sandbox-wide
shared display is still shared by its sandbox user; separate thread grants do
not make that shared desktop private. Browser's thread-private display is a
separate logical session.

Sandboxes' embedded Browser runtime archive/provenance is a release step from committed
source. Source, plugin builds and local fixtures do not update old deployed
images or prove provider, network or production BB-shell readiness.
