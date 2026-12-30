import { randomBytes } from "node:crypto";
import type { GuestMessage } from "./guest-server.js";

/**
 * One follower per shared thread. It wakes on a thread change, reads BB once,
 * and sends the result to every connected guest stream. So BB load does not
 * grow with the number of guests.
 */

/** The event types the follower reads. Everything else is skipped by BB. */
export const FOLLOWED_EVENT_TYPES = [
  "item/started",
  "item/agentMessage/delta",
  "item/completed",
  "turn/started",
  "turn/completed",
  "turn/input/accepted",
  "client/turn/requested",
  "system/manager/user_message",
  "system/thread/interrupted",
] as const;

export interface FollowedEvent {
  seq: number;
  type: string;
  data: unknown;
}

/** A conversation row. The source seq range lets a streaming draft hide a partial row. */
interface FollowedMessage extends GuestMessage {
  sourceSeqStart: number;
  sourceSeqEnd: number;
}

export interface FollowedConversation {
  messages: FollowedMessage[];
  maxSeq: number;
  status: string;
}

export interface FollowerChange {
  /** BB's `thread:changed` changes. Empty for a realtime connection change. */
  changes: readonly string[];
  /** The realtime connection state, on a connection change. */
  connected?: boolean;
  /** True after the realtime connection came back. Wake-ups may be lost. */
  reconnected?: boolean;
}

/**
 * Every BB read the follower makes goes through this. Tests count the calls.
 * Each read gets a signal. It aborts when the read passes its deadline or the
 * follower stops, so a hung read does not stay in flight.
 */
interface FollowerSource {
  subscribe(onChange: (change: FollowerChange) => void): () => void;
  /** Followed events after `afterSeq`, oldest first, one page of at most 100. */
  listEvents(afterSeq: number, signal: AbortSignal): Promise<FollowedEvent[]>;
  /** The newest followed events, oldest first, at most 100. */
  recentEvents(signal: AbortSignal): Promise<FollowedEvent[]>;
  loadConversation(signal: AbortSignal): Promise<FollowedConversation>;
  render(id: string, markdown: string): Promise<string> | string;
  /** The follower dropped its copy. Anything kept from the old copy goes too. */
  dropped?(): void;
  /** Reviewer chat messages, oldest first. They are not part of the BB thread. */
  chatMessages?(): GuestMessage[];
}

/**
 * Put chat messages between the BB messages by time. Both lists are oldest
 * first. At the same time the BB message comes first.
 */
export function mergeChat(messages: readonly GuestMessage[], chat: readonly GuestMessage[]): GuestMessage[] {
  if (chat.length === 0) return [...messages];
  const merged: GuestMessage[] = [];
  let next = 0;
  for (const message of messages) {
    while (next < chat.length && chat[next]!.createdAt < message.createdAt) merged.push(chat[next++]!);
    merged.push(message);
  }
  while (next < chat.length) merged.push(chat[next++]!);
  return merged;
}

interface StreamDraft {
  id: string;
  html: string;
}

interface StreamSnapshot {
  messages: GuestMessage[];
  drafts: StreamDraft[];
  status: string;
  maxSeq: number;
}

export type StreamEvent =
  | { id: string; type: "snapshot"; data: StreamSnapshot }
  | { id: string; type: "draft"; data: StreamDraft };

export interface FollowerListener {
  send(event: StreamEvent): void;
  /** The follower could not start. The guest page falls back to polling. */
  fail(): void;
}

export interface Follower {
  /** Adds a guest stream. Returns the function that removes it. */
  join(listener: FollowerListener, lastEventId: string | null): () => void;
  /**
   * The conversation for api/state. It is the follower's copy while realtime
   * is connected and the copy is fresh. Otherwise it is a direct BB read,
   * shared by every caller that asks at the same moment. A cold call starts
   * the follower and waits for its first load, so a page load costs no extra
   * BB reads. It never waits longer than the read deadline.
   */
  load(): Promise<FollowedConversation>;
  /** The current conversation, or null when the follower has not loaded. */
  conversation(): FollowedConversation | null;
  /** The chat messages changed. Open streams get a new snapshot from memory. */
  chatChanged(): void;
  listenerCount(): number;
  running(): boolean;
  /** Stops for good. Later calls never start the follower again. */
  stop(): void;
}

interface Draft {
  /** The id guests see. The seq of the message start is unique in the thread. */
  id: string;
  startedSeq: number;
  /** The seq of the newest delta. A timeline row in this range is partial. */
  lastSeq: number;
  text: string;
  html: string;
}

const PAGE_SIZE = 100;
const MAX_PAGES_PER_READ = 20;
/** At most this many messages stream at once. Others wait for the timeline. */
export const MAX_DRAFTS = 4;
/** A longer draft stops, and the guest waits for the timeline. */
export const MAX_DRAFT_CHARS = 100_000;
/** Failed reads in a row before the streams close and the pages poll. */
export const MAX_RETRIES = 3;
/** The longest any BB read may take. Then the streams close and the pages poll. */
const READ_TIMEOUT_MS = 10_000;

export class ReadTimeoutError extends Error {
  constructor(ms: number) {
    super(`BB did not answer within ${ms} ms`);
  }
}

/** Rejects when `promise` takes longer than `ms`. Then `onTimeout` runs. */
function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new ReadTimeoutError(ms));
    }, ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? value as Record<string, unknown> : null;
}

/** A message is known by its provider thread and its item id. */
function itemKey(data: Record<string, unknown>, itemId: unknown): string | null {
  if (typeof itemId !== "string") return null;
  const provider = typeof data.providerThreadId === "string" ? data.providerThreadId : "";
  return `${provider}\u0000${itemId}`;
}

function agentItem(event: FollowedEvent): { key: string; type: string; nested: boolean; suppressed: boolean } | null {
  const data = record(event.data);
  const item = record(data?.item);
  const key = data && item ? itemKey(data, item.id) : null;
  if (!key || typeof item!.type !== "string") return null;
  return {
    key,
    type: item!.type,
    nested: Boolean(data!.parentToolCallId || item!.parentToolCallId),
    suppressed: record(item!.presentation)?.suppress === true,
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

export function createFollower(
  source: FollowerSource,
  options: {
    /** Stop this long after the last guest stream closes. */
    idleMs?: number;
    /** Wait before retrying a failed read. */
    retryMs?: number;
    /** The longest a BB read may take. */
    readTimeoutMs?: number;
    /** At most one timeline reload this often for a message whose start was not read. */
    lateReloadMs?: number;
    log?: (message: string) => void;
  } = {},
): Follower {
  const idleMs = options.idleMs ?? 10_000;
  const retryMs = options.retryMs ?? 2_000;
  const readTimeoutMs = options.readTimeoutMs ?? READ_TIMEOUT_MS;
  const lateReloadMs = options.lateReloadMs ?? 1_000;
  const listeners = new Set<FollowerListener>();
  // A new instance id on every start, so an old event id never matches.
  let instance = "";
  let version = 0;
  // Bumped on start, stop, rewrite, compaction and realtime changes. The
  // result of a read that started before a bump is dropped.
  let generation = 0;
  let unsubscribe: (() => void) | null = null;
  // Set by stop(). Nothing starts the follower again.
  let closed = false;
  // Wake-ups are lost while realtime is away, so the copy is not used then.
  let connected = true;
  let snapshot: FollowedConversation | null = null;
  let cursor = 0;
  const drafts = new Map<string, Draft>();
  let wantFull = false;
  let wantConversation = false;
  let wantEvents = false;
  // One read at a time, so a stale read never runs beside a newer one.
  let reading = false;
  // A direct read for api/state that callers at the same moment share.
  let direct: Promise<FollowedConversation> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let lateTimer: ReturnType<typeof setTimeout> | null = null;
  let nextLateReload = 0;
  let failures = 0;
  // Settles when a load ends, or when the follower drops its copy.
  let ready = deferred();

  // The abort controllers of the BB reads in flight. Stop aborts them all.
  const inFlight = new Set<AbortController>();
  // Row ids the last broadcast snapshot showed. A draft that hides one needs a new snapshot.
  let shownIds = new Set<string>();

  const currentId = () => `${instance}.${version}`;

  /** One BB read. Its signal aborts at the deadline, so the SDK call ends too. */
  function read<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    inFlight.add(controller);
    let pending: Promise<T>;
    try {
      pending = start(controller.signal);
    } catch (error) {
      pending = Promise.reject(error);
    }
    return withDeadline(pending, readTimeoutMs, () => controller.abort(new ReadTimeoutError(readTimeoutMs)))
      .finally(() => inFlight.delete(controller));
  }

  function visibleMessages(): GuestMessage[] {
    if (!snapshot) return [];
    const streaming = [...drafts.values()];
    const messages = snapshot.messages
      // A row that overlaps a streaming message is partial. The draft shows it.
      .filter((message) => !streaming.some((draft) => draft.startedSeq <= message.sourceSeqEnd && draft.lastSeq >= message.sourceSeqStart))
      .map(({ sourceSeqStart: _start, sourceSeqEnd: _end, ...message }) => message);
    return mergeChat(messages, source.chatMessages?.() ?? []);
  }

  function snapshotEvent(): StreamEvent {
    return {
      id: currentId(),
      type: "snapshot",
      data: {
        messages: visibleMessages(),
        drafts: [...drafts.values()].map((draft) => ({ id: draft.id, html: draft.html })),
        status: snapshot?.status ?? "idle",
        maxSeq: snapshot?.maxSeq ?? 0,
      },
    };
  }

  function broadcast(event: StreamEvent) {
    if (event.type === "snapshot") shownIds = new Set(event.data.messages.map((message) => message.id));
    for (const listener of [...listeners]) {
      try {
        listener.send(event);
      } catch {
        listeners.delete(listener);
      }
    }
  }

  /** Closes every stream. The pages poll, and api/state reads BB directly. */
  function failAll() {
    for (const listener of [...listeners]) listener.fail();
    listeners.clear();
  }

  /**
   * Applies events to the drafts. Returns the keys of drafts that changed.
   * `late` means a shown message streams without a draft.
   */
  function apply(events: FollowedEvent[]): { changed: Set<string>; reload: boolean; late: boolean } {
    const changed = new Set<string>();
    let reload = false;
    let late = false;
    for (const event of events) {
      cursor = Math.max(cursor, event.seq);
      const data = record(event.data);
      if (event.type === "item/started") {
        // Only messages the timeline shows get a draft, and only a few at once.
        // The timeline is read without nested rows, and it hides suppressed items.
        const item = agentItem(event);
        if (item?.type === "agentMessage" && !item.nested && !item.suppressed && !drafts.has(item.key) && drafts.size < MAX_DRAFTS) {
          drafts.set(item.key, { id: String(event.seq), startedSeq: event.seq, lastSeq: event.seq, text: "", html: "" });
        }
      } else if (event.type === "item/agentMessage/delta") {
        // A nested message never streams.
        if (!data || data.parentToolCallId) continue;
        const key = itemKey(data, data.itemId);
        const delta = typeof data.delta === "string" ? data.delta : "";
        const draft = key ? drafts.get(key) : undefined;
        if (!draft) {
          // The start was not read, or the draft was dropped. A draft never
          // starts mid-message, so the timeline shows the partial text.
          late = true;
        } else if (draft.text.length + delta.length > MAX_DRAFT_CHARS) {
          // Too long to stream. Stop the draft; the timeline shows the text.
          drafts.delete(key!);
          changed.delete(key!);
          reload = true;
        } else if (delta) {
          draft.text += delta;
          draft.lastSeq = event.seq;
          changed.add(key!);
        }
      } else if (event.type === "item/completed") {
        const item = agentItem(event);
        if (item && drafts.delete(item.key)) changed.delete(item.key);
        if (item && !item.nested && (item.type === "agentMessage" || item.type === "userMessage")) reload = true;
      } else {
        // Turn changes and user messages change the conversation.
        if (event.type === "turn/completed" || event.type === "system/thread/interrupted") drafts.clear();
        reload = true;
      }
    }
    return { changed, reload, late };
  }

  async function renderDrafts(keys: Iterable<string>, gen: number) {
    for (const key of keys) {
      const draft = drafts.get(key);
      if (!draft) continue;
      const html = await source.render(`draft-${draft.id}`, draft.text);
      if (gen !== generation) return;
      if (drafts.get(key) === draft) draft.html = html;
    }
  }

  /** True when a late message may reload the timeline now. Else a timer reloads it soon. */
  function lateReloadDue(): boolean {
    if (Date.now() >= nextLateReload) return true;
    lateTimer ??= setTimeout(() => {
      lateTimer = null;
      wantConversation = true;
      schedule();
    }, nextLateReload - Date.now());
    return false;
  }

  async function fullLoad(gen: number) {
    // Events first, then the timeline. So the timeline has every completion
    // in these events, and the cursor never skips one. A message that started
    // before these events gets no draft; the timeline shows it.
    const recent = await read((signal) => source.recentEvents(signal));
    if (gen !== generation) return;
    const conversation = await read((signal) => source.loadConversation(signal));
    if (gen !== generation) return;
    drafts.clear();
    cursor = 0;
    const { changed } = apply(recent);
    snapshot = conversation;
    await renderDrafts(changed, gen);
  }

  async function readEvents(gen: number): Promise<{ changed: Set<string>; reload: boolean; late: boolean }> {
    const changed = new Set<string>();
    let reload = false;
    let late = false;
    let more = true;
    for (let page = 0; more && page < MAX_PAGES_PER_READ; page += 1) {
      const events = await read((signal) => source.listEvents(cursor, signal));
      if (gen !== generation) break;
      const result = apply(events);
      for (const key of result.changed) changed.add(key);
      reload ||= result.reload;
      late ||= result.late;
      more = events.length >= PAGE_SIZE;
    }
    // The last page was full. Read the rest in the next batch.
    if (more) wantEvents = true;
    for (const key of [...changed]) if (!drafts.has(key)) changed.delete(key);
    return { changed, reload, late };
  }

  async function drain(gen: number) {
    while (gen === generation && (wantFull || wantConversation || wantEvents)) {
      if (wantFull) {
        wantFull = wantConversation = wantEvents = false;
        await fullLoad(gen);
        if (gen !== generation) return;
        ready.resolve();
        version += 1;
        broadcast(snapshotEvent());
        continue;
      }
      const reloadAsked = wantConversation;
      wantConversation = wantEvents = false;
      const { changed, reload, late } = await readEvents(gen);
      if (gen !== generation) return;
      if (reload || reloadAsked || (late && lateReloadDue())) {
        nextLateReload = Date.now() + lateReloadMs;
        const conversation = await read((signal) => source.loadConversation(signal));
        if (gen !== generation) return;
        snapshot = conversation;
        await renderDrafts(changed, gen);
        if (gen !== generation) return;
        // One snapshot carries the final text and the remaining drafts, so
        // the final text replaces its draft in one step.
        version += 1;
        broadcast(snapshotEvent());
      } else {
        await renderDrafts(changed, gen);
        if (gen !== generation) return;
        // A draft now covers a row the guests already have. A draft event
        // alone would show the reply twice, so a snapshot replaces the row.
        const visible = new Set(visibleMessages().map((message) => message.id));
        if ([...shownIds].some((id) => !visible.has(id))) {
          version += 1;
          broadcast(snapshotEvent());
          continue;
        }
        for (const key of changed) {
          const draft = drafts.get(key);
          if (!draft) continue;
          version += 1;
          broadcast({ id: currentId(), type: "draft", data: { id: draft.id, html: draft.html } });
        }
      }
    }
  }

  function schedule() {
    // While a retry waits, only its timer reads again.
    if (reading || retryTimer || !unsubscribe || !connected) return;
    if (!wantFull && !wantConversation && !wantEvents) return;
    const gen = generation;
    reading = true;
    drain(gen)
      .then(() => {
        if (gen === generation) failures = 0;
      }, (error: unknown) => {
        if (gen !== generation) return;
        options.log?.(`live updates read failed: ${String(error)}`);
        // Read everything again after a failure.
        wantFull = true;
        failures += 1;
        if (error instanceof ReadTimeoutError || !snapshot || failures >= MAX_RETRIES) {
          // Close the streams. The pages poll, and api/state reads BB directly.
          failAll();
          halt();
          return;
        }
        retryTimer = setTimeout(() => {
          retryTimer = null;
          schedule();
        }, retryMs);
      })
      .finally(() => {
        // Only the read itself clears this, so reads never overlap.
        reading = false;
        schedule();
      });
  }

  /** Drops the copy and the drafts at once. A read that started before is dropped too. */
  function dropCopy() {
    generation += 1;
    snapshot = null;
    source.dropped?.();
    cursor = 0;
    drafts.clear();
    failures = 0;
    direct = null;
    shownIds = new Set();
    if (retryTimer) clearTimeout(retryTimer);
    if (lateTimer) clearTimeout(lateTimer);
    retryTimer = lateTimer = null;
    wantFull = wantConversation = wantEvents = false;
    ready.resolve();
    ready = deferred();
  }

  /** Drops the copy and reads everything again. */
  function reset() {
    dropCopy();
    wantFull = true;
  }

  function halt() {
    dropCopy();
    unsubscribe?.();
    unsubscribe = null;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  }

  function armIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (listeners.size === 0) halt();
    }, idleMs);
  }

  function onChange(change: FollowerChange) {
    if (change.connected === false) {
      // Wake-ups are lost from now on. The copy is stale, so it goes now.
      if (connected) {
        connected = false;
        reset();
        failAll();
        // Polling pages keep it alive. Else it stops after the grace.
        armIdle();
      }
      return;
    }
    // Realtime is back, or BB says so with a thread change. Wake-ups may have
    // been lost, so the copy goes and everything is read again.
    if (!connected || change.reconnected) {
      connected = true;
      reset();
    }
    for (const kind of change.changes) {
      // Removed text must not reach a guest, so the old copy goes now.
      if (kind === "history-compacted" || kind === "history-rewritten") reset();
      else if (kind === "events-appended") wantEvents = true;
      else if (kind === "status-changed" || kind === "title-changed") wantConversation = true;
    }
    // Keep reading in the idle grace too. A guest who comes back uses this copy.
    schedule();
  }

  /** Starts the follower if it is not running. False when it cannot start. */
  function ensureStarted(): boolean {
    if (unsubscribe) return true;
    if (closed) return false;
    try {
      instance = randomBytes(6).toString("base64url");
      version = 0;
      reset();
      unsubscribe = source.subscribe(onChange);
      schedule();
      return true;
    } catch (error) {
      options.log?.(`live updates could not start: ${String(error)}`);
      halt();
      return false;
    }
  }

  function copy(): FollowedConversation | null {
    return snapshot ? { ...snapshot, messages: [...snapshot.messages] } : null;
  }

  function directRead(): Promise<FollowedConversation> {
    if (direct) return direct;
    const shared = (async () => {
      let gen = generation;
      let result = await read((signal) => source.loadConversation(signal));
      // Realtime came back or the history changed while BB answered, so this
      // text may be old. Use the new copy, or read once more. A read again
      // gets the same check, a few times at most.
      for (let tries = 1; gen !== generation; tries += 1) {
        if (closed) throw new Error("Live updates for this share have stopped.");
        const fresh = copy();
        if (fresh) return fresh;
        if (tries >= MAX_RETRIES) throw new Error("The thread history kept changing during the read.");
        gen = generation;
        result = await read((signal) => source.loadConversation(signal));
      }
      return result;
    })();
    direct = shared;
    void shared.catch(() => {}).finally(() => {
      if (direct === shared) direct = null;
    });
    return shared;
  }

  return {
    join(listener, lastEventId) {
      if (!ensureStarted() || !connected) {
        if (unsubscribe && listeners.size === 0) armIdle();
        listener.fail();
        return () => {};
      }
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
      listeners.add(listener);
      // A guest that saw the newest event gets nothing. Any other guest
      // gets the whole current state from memory, without a BB read.
      if (snapshot && lastEventId !== currentId()) listener.send(snapshotEvent());
      return () => {
        if (listeners.delete(listener) && listeners.size === 0 && unsubscribe) armIdle();
      };
    },
    load() {
      if (closed) return Promise.reject(new Error("Live updates for this share have stopped."));
      if (!ensureStarted()) return withDeadline(directRead(), readTimeoutMs);
      // A polling page keeps the follower alive. It stops when pages stop asking.
      if (listeners.size === 0) armIdle();
      return withDeadline((async () => {
        // A cold start: wait for the first load, so pages share it.
        if (connected && !snapshot && failures === 0) await ready.promise;
        // A stop during the wait ends this request. It reads nothing.
        if (closed) throw new Error("Live updates for this share have stopped.");
        const fresh = connected && failures === 0 ? copy() : null;
        return fresh ?? directRead();
      })(), readTimeoutMs);
    },
    conversation: copy,
    chatChanged() {
      if (closed || !snapshot || !connected || listeners.size === 0) return;
      version += 1;
      broadcast(snapshotEvent());
    },
    listenerCount: () => listeners.size,
    running: () => unsubscribe !== null,
    stop() {
      closed = true;
      listeners.clear();
      halt();
      for (const controller of inFlight) controller.abort(new Error("Live updates for this share have stopped."));
      inFlight.clear();
    },
  };
}
