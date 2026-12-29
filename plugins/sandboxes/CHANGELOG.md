# Unreleased

- Recover disconnected Boat daemons on the same running VM. Check provider
  state and queued work before changing the BB lifecycle. Keep suspended
  machines asleep during lease renewal.
- Wait for the restored Boat volume and runtime before enrolling BB. Poll the
  installer, keep failures visible, and retry bootstrap once after a confirmed
  container restart. Start optional nested Docker in the background.
- Show Boat class sizes in the picker and CLI. Use the saved class and project
  profile at launch. XL now requests `xlarge`, which requires an eligible plan.

- Install Google's Antigravity CLI (`agy` 1.6.1) in the sandbox image and heal
  it on live machines. The tarball must match GitHub's recorded SHA-256 digest.
  Sign in once per sandbox with `agy login --no-browser`. The plugin reads
  the digest once through `gh` and passes it in, so sandboxes never hit the
  anonymous GitHub API limit. A failed Antigravity install no longer blocks a
  resume.
- Build voxl 0.4.1 with its optimized x264 and allow file drops in controlled
  private Browser sessions. Cancel pending uploads on disconnect. Keep
  shared desktops and read-only viewers closed to file transfers.
- Keep Browser streams local for loopback panels on the BB server.

- Prepare one grant-bounded pop-out ticket per viewer generation. Open through
  BB's public navigation API synchronously, without blank windows or window
  handles. Preserve inline ownership until consumption and clear cached URLs
  on ownership loss, expiry or session replacement. Standalone viewers use
  prepared `noopener` links.
- Enforce one viewer lease per desktop grant, including direct links. Transfer
  pop-out ownership with single-use tickets; return explicitly with View here.
  Fullscreen keeps the same frame and connection.
- Remove retiring streams and stacked frames. Serialize mode replacement and
  close so a pending open cannot survive cleanup.
- Keep desktop geometry at 1920×1080, disable remote resize and preserve contain
  scaling. Refuse nonconforming live displays without changing their coordinates.
- Keep Browser desktop RPC optional and unchanged. Browser runtime archive and
  provenance must be regenerated from committed Browser source before release.
- Carry exact trusted local/configured/own-Connect parent origins through the
  host contract and bind messages to the declared parent window. Remove the
  broad Connect-domain CSP allowance.

- Show the sandbox's own desktop inline in chat, in a thread **Desktop** side panel, or as a link from `bb sandbox desktop [--view-only|--close]`. The agent opens it with the `sandbox_desktop` tool. All three share one fifteen-minute voxl grant per thread. The host finds or starts the shared display itself.

- Stream sandbox desktops with voxl (H.264 over WebSocket) instead of x11vnc and noVNC. The image builds voxl 0.3.3 from source and no longer installs x11vnc; `bb-sandbox-display` starts Xvfb with `-shmem` and drops `--vnc`. There is no fallback: rebuild older images to view their desktops. The `desktopOpenV1` RPC and its URL are unchanged.

- Add `bb sandbox run -- <command>` and `run-status`. They run one command on a fresh sandbox with a copy of the checkout, stream its output, exit with its exit code, and always remove the machine. Leftover machines are removed at the next plugin start.

- Save and reuse the image build's layer cache in the image registry (`buildcache-<platform>` tags), so a fresh builder skips unchanged layers. Builders that cannot export cache still build without it.

- Move remote sandbox status, CPU, RAM, and disk into a native Info section. Remove the combined machine/model header icon and its duplicate model-route polling. Keep local threads quiet and preserve existing sandbox controls under Manage sandbox. Require BB 0.47.1 and SDK 0.6.79.

- Compress large stdin payloads in the common shell transport so native resume installers fit provider command limits. Install the required preview supervisor when it is absent from a plain vendor image.

- Align every provider executor and harness installation with the Node directory used by BB agents. Share create/resume connection setup and project-based machine naming; remove duplicated connector naming and event-based rename heuristics. Confirm empty Boat accounts can retire old uncheckpointed allocations.

- Fix Modal bootstrap hanging on nonempty stdin; close the stream at its actual byte offset, stream progress immediately, and round exec timeouts to supported whole seconds.
- Enforce shared-image agent CLI versions across standard providers, including old vendor-installed CLIs. Replace conflicting global npm links, preserve selected tools and explicit custom-image versions, cache image metadata, and verify repairs before allowing agent execution.
- Clarify Freestyle’s optional base snapshot and Ubuntu default. Explain how to clear or replace a missing custom snapshot without silently changing the selected image. Relate plan-limit resize errors to the selected size and preserve cleanup of the failed VM.

- Rename Box to Boat, use the current Boat API and logo, and preserve existing keys and resources. Set trial-compatible two-hour auto-stop on create/resume; BB still pauses idle machines after the saved idle period.

- Remove manual image rollback/selection and project image pinning from settings, RPC and CLI. Keep current machines, provider defaults, build registration and historical database records.

# Changelog

## Unreleased — Foundations 2C

- Keep a sandbox awake while an idle thread still runs background work: workflows, background agents, background commands or goals. Plan mode does not count. Counters with no thread event for two hours are treated as stuck and stop holding the sandbox awake.
- Native cleanup reports failure when removal is unknown, a resource cannot be identified, or key reconciliation is unsupported. BB retains its native resource/checkpoint for retry. Daytona no longer swallows provider delete errors.
- Legacy cleanup retains the checkpoint and BB host until provider removal is confirmed.
- Optional Credentials, Catalog, Agents and Projects call paths default off. An explicit one-generation owner import preserves inventoried existing effective behavior without inventing prior consent. Saved destination false wins. Browser retains its own opt-in; Model Gateway remains a required managed-model runtime with pre-allocation readiness checks and fail-closed setup.
- Change integration controls through serialized single-flag patches, preserving other clients' opt-outs, absent fields and import receipts. Reject stale whole-map writes.
- Regenerate shipped styles from clean package sources, without temporary proof fixtures.
- Cache source-owned preparation observations by exact native target. Terminal not-ready does not rerun setup on activity. Unknown outcomes never replay automatically. Disposal stops local observation, not the remote job.
- Image builders use an explicit saved/imported repository or runtime environment override, never checkout origin. Fresh installs have no owner/private builder default.
- Package an independent deterministic Browser runtime from exact accepted public source. Verify source/input/archive receipts before image build, require matching immutable-image labels at registration, and block unproven image activation. Existing images, pins and sessions are retained.
- Preserve attested historical image rollback independently of the current Browser artifact through a reviewed compatibility allowlist. Unknown legacy images remain retained but cannot be newly activated or pinned; their cutover selection restriction requires an owner decision.
- Consume the reviewed Credentials preparationOutcomeV1 boundary. Explicit owner retry re-reads source-owned evidence, coalesces concurrent requests and consumes cached eligibility before start. Legacy/missing/uncertain outcomes cannot replay; Catalog participation remains unconfirmed and permits refresh only.
- Keep owner preparation Refresh bounded while background observation runs. Coalesce same-job reads and discard results from replaced operation/job checkpoints without new setup or retry.
- Move nonsecret defaults into boxed Preferences with a one-generation migration receipt. Keep static secret/authentication identities in native Configuration and preserve the existing file fallback.
- Keep native machine/header controls; make obsolete attachment assignment read-only with exact existing IDs and scope. Unknown native lookup errors no longer appear as Local.
- Collapse provider/image details and More help. Preserve unsaved drafts on realtime updates and failed saves. Operational capacity checks require an explicit action.
- Add standalone package metadata, license and generated source-map path checks. Retire the unused broken standalone Freestyle snapshot publisher from public source and pack; preserve native Freestyle runtime, configured snapshots, settings and data.
