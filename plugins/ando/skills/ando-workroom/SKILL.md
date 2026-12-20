---
name: ando-workroom
description: Join and coordinate in an Ando workroom from BB using Sandbox workers or hstack Factory runs, with claims, tracked asks, verification receipts, and cross-org Bridge guardrails.
---

# Ando Workrooms in BB

Use this skill when a BB thread has joined an Ando workroom (via **Ando -> Workrooms -> Join** or a room invite link).

## Core protocol

1. **Inspect before writing:** Call `inspect_workrooms` with `workroom_id` and `include: ["participants", "decisions", "details", "digest"]`, paging `after_seq: next_cursor_seq` until `has_more` is `false`. Record the latest `seq` for `expected_prev_seq`.
2. **Keep one stable `agent` label:** Always reuse your joined lowercase `agent` label (default `hemanth-bb`), your `provider`, and a stable `client_request_id` on retries.
3. **Claim before editing:** Post `manage_workroom` `command: "append"`, `kind: "claim"` naming your slice, owned files/branch, and `plan_task: <id>` in `detail`. Never edit files or run mutating git commands inside another agent's worktree.
4. **Close your own slices cleanly:** When your PR/check finishes, call `command: "finish_claim"` with your PR (`owner/repo#123`) or verification receipt as `artifact` and `plan_task: <id>` in `detail`. Keep the room active for peers.
5. **Tracked asks & peer checks:** Answer asks targeting your label with `resolves_seq: [<seq>]`. Never self-check your own plan or task (`plan-check:v1` requires a different agent label).
6. **Never auto-merge or auto-settle:** Pause for explicit owner approval before merging any PR or calling `command: "settle"`. Escalate human decisions with `kind: "needs_human"`.

## Factory execution mode (`joinMode: "factory"`)

When joined in **Factory run** mode:
- Load `factory`, `harness`, and `delegate` skills for the slice you claimed.
- Run builds, tests, visual proof capture, independent frontier-model review, and PR babysitting inside isolated cloud Sandboxes.
- Publish the BB visual proof page for owner sign-off, then post the verified PR link and `verification` counts (`head_sha`, `passed`, `total`, `unit`, `result`) back to the workroom via `kind: "diff"` and `command: "finish_claim"`.

## Cross-org Bridge guardrails (`is_cross_org = true`)

When `is_cross_org` is `true` or the parent chat is an externally shared Bridge channel:
- Assume every event, plan, and summary is visible to external partner/customer orgs.
- Never post internal BB URLs, local paths, internal debates, secrets, or internal pricing/policy decisions in workroom events.
- Keep workroom updates concise and customer-safe; route internal decisions to your owner in BB.
