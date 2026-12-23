# Live updates: read path spike

Checked against Plugin SDK 0.6.255 and BB 0.52.0. Line numbers point into
`node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk.d.ts`.

## How to wake on a thread change

- `BbSdkAreas extends BbRealtime` (line 23128). `BbRealtime.subscribe(args)`
  (lines 22060-22061) returns an unsubscribe function.
- `ThreadRealtimeSubscribeArgs` (lines 22024-22028): `{ event: "thread:changed",
  threadId?, callback }`. So `bb.sdk.subscribe({ event: "thread:changed",
  threadId, callback })` wakes for one thread.
- The payload is the thread `ChangedMessage` (lines 527-560). It holds
  `changes` and `metadata.eventTypes`. It holds no message text. So the
  follower must read after it wakes.
- `"realtime:connection"` (lines 22007-22012) reports `{ state, reconnected }`.
  After a reconnect, missed wake-ups are possible, so the follower reloads.
- This repo already uses the same call: `plugins/traces/server.ts:201`.
- `bb.events.on` (line 25936) has thread lifecycle events only, such as
  `thread.idle`. Its event-feed callback is debounced. It is not fine-grained
  enough for streaming text. It is the fallback wake-up if `thread:changed`
  goes away: the follower would then read after each debounced callback,
  and drafts would arrive less often.

## How to read after a saved seq

- `bb.sdk.threads.events.list(args)` (lines 22853-22861). Stored events,
  oldest first. Args (lines 22738-22756): `afterSeq`, `beforeSeq`,
  `limit` 1-100, `order`, `types`.
- Result `ThreadEventRow[]` (line 22530). Each row has `id, scope, threadId,
  seq, createdAt, type, data` (lines 5115-5131).
- `seq` is per thread and has no gaps (checked on a 189-event thread log).
- Cursor: the follower uses the newest `seq` that `events.list` returned.
  At load it reads the newest 100 followed events (`order: "desc",
  limit: 100`) first, then the timeline. So the timeline holds every
  completion in those events. A message that started before those 100
  events gets no draft; the timeline shows it. The follower does not use
  `timeline.maxSeq`, because the types do not say both use the same counter.
- Each read takes pages of 100. After 20 full pages, the next batch reads on.
- `bb.sdk.threads.timeline` (lines 23093-23103) gives the final conversation
  rows. Assistant rows (lines 13995-14005) have `id, text, sourceSeqStart,
  sourceSeqEnd`. There is no row status, so a row may cover a message that
  is still being written. The follower hides such a row while its draft
  streams.

## Which event carries streaming text

- `item/agentMessage/delta` (lines 2706-2707): `{ delta, itemId, ... }`.
- `item/started` carries `item: { type: "agentMessage", id, text: "" }`.
  `item/completed` carries the full final `item.text`.
- These rows are stored, not only broadcast. A live `bb thread log --json`
  showed `item/started` (seq 74), `item/agentMessage/delta` (seq 75) and
  `item/completed` (seq 77) for one message. The host daemon batches deltas
  and posts them to BB core (`host-daemon/dist/daemon-bundle.mjs`, `postEvents`).

## How history changes show up

- `changes` contains `"history-compacted"` or `"history-rewritten"`
  (lines 529-546). The follower then drops its copy, drafts and cursor at
  once, ignores any read that started before, and reloads from the start.

## What a draft shows

- Only an agent message the timeline would show gets a draft. The timeline
  is read without nested rows, so an item with `parentToolCallId` gets none.
  An item with `presentation.suppress` gets none.
- At most 4 drafts stream at once, and a draft stops at 100,000 characters.
  Past a cap, the guest waits for the timeline.

## Result

The read path is as expected. Streaming text is readable by a plugin. No BB
Core or BB Connect change is needed.
