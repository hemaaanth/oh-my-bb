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
export interface FollowedMessage extends GuestMessage {
  sourceSeqStart: number;
  sourceSeqEnd: number;
}

export interface FollowedConversation {
  messages: FollowedMessage[];
  maxSeq: number;
  status: string;
}

export interface FollowerChange {
  /** BB's `thread:changed` changes. Empty after a realtime reconnect. */
  changes: readonly string[];
  /** True after the realtime connection came back. Wake-ups may be lost. */
  reconnected?: boolean;
}

/** Every BB read the follower makes goes through this. Tests count the calls. */
export interface FollowerSource {
  subscribe(onChange: (change: FollowerChange) => void): () => void;
  /** Followed events after `afterSeq`, oldest first, one page of at most 100. */
  listEvents(afterSeq: number): Promise<FollowedEvent[]>;
  /** The newest followed events, oldest first, at most 100. */
  recentEvents(): Promise<FollowedEvent[]>;
  loadConversation(): Promise<FollowedConversation>;
  render(id: string, markdown: string): Promise<string> | string;
}

export interface StreamDraft {
  id: string;
  html: string;
}

export interface StreamSnapshot {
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
   * Starts the follower if needed and waits for its first load, so a page
   * load costs no extra BB reads. Null when the follower cannot load.
   */
  load(): Promise<FollowedConversation | null>;
  /** The current conversation, or null when the follower has not loaded. */
  conversation(): FollowedConversation | null;
  listenerCount(): number;
  running(): boolean;
  stop(): void;
}

interface Draft {
  startedSeq: number;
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

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? value as Record<string, unknown> : null;
}

function agentItem(event: FollowedEvent): { id: string; type: string; nested: boolean } | null {
  const data = record(event.data);
  const item = record(data?.item);
  if (!item || typeof item.id !== "string" || typeof item.type !== "string") return null;
  return { id: item.id, type: item.type, nested: Boolean(data?.parentToolCallId || item.parentToolCallId) };
}

/**
 * The id of an agent message that api/state would show, or null. The
 * timeline is read without nested rows, and it hides suppressed items.
 */
function shownAgentMessage(event: FollowedEvent): string | null {
  const item = agentItem(event);
  if (item?.type !== "agentMessage" || item.nested) return null;
  const presentation = record(record(record(event.data)?.item)?.presentation);
  return presentation?.suppress === true ? null : item.id;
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
    log?: (message: string) => void;
  } = {},
): Follower {
  const idleMs = options.idleMs ?? 10_000;
  const retryMs = options.retryMs ?? 2_000;
  const listeners = new Set<FollowerListener>();
  // A new instance id on every start, so an old event id never matches.
  let instance = "";
  let version = 0;
  let generation = 0;
  let unsubscribe: (() => void) | null = null;
  let snapshot: FollowedConversation | null = null;
  let cursor = 0;
  const drafts = new Map<string, Draft>();
  let wantFull = false;
  let wantConversation = false;
  let wantEvents = false;
  let reading: Promise<void> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  // Settles when a load ends, or when the follower stops or drops its copy.
  let ready = deferred();

  const currentId = () => `${instance}.${version}`;

  function visibleMessages(): GuestMessage[] {
    if (!snapshot) return [];
    const started = [...drafts.values()].map((draft) => draft.startedSeq);
    return snapshot.messages
      // A row that covers a streaming message is partial. The draft shows it.
      .filter((message) => !started.some((seq) => seq >= message.sourceSeqStart && seq <= message.sourceSeqEnd))
      .map(({ sourceSeqStart: _start, sourceSeqEnd: _end, ...message }) => message);
  }

  function snapshotEvent(): StreamEvent {
    return {
      id: currentId(),
      type: "snapshot",
      data: {
        messages: visibleMessages(),
        drafts: [...drafts].map(([id, draft]) => ({ id, html: draft.html })),
        status: snapshot?.status ?? "idle",
        maxSeq: snapshot?.maxSeq ?? 0,
      },
    };
  }

  function broadcast(event: StreamEvent) {
    for (const listener of [...listeners]) {
      try {
        listener.send(event);
      } catch {
        listeners.delete(listener);
      }
    }
  }

  /** Applies events to the drafts. Returns the ids of drafts that changed. */
  function apply(events: FollowedEvent[]): { changed: Set<string>; reload: boolean } {
    const changed = new Set<string>();
    let reload = false;
    for (const event of events) {
      cursor = Math.max(cursor, event.seq);
      if (event.type === "item/started") {
        // Only messages the timeline shows get a draft, and only a few at once.
        const id = shownAgentMessage(event);
        if (id && !drafts.has(id) && drafts.size < MAX_DRAFTS) {
          drafts.set(id, { startedSeq: event.seq, text: "", html: "" });
        }
      } else if (event.type === "item/agentMessage/delta") {
        const data = record(event.data);
        const itemId = typeof data?.itemId === "string" ? data.itemId : "";
        const delta = typeof data?.delta === "string" ? data.delta : "";
        // Only a message whose start was read gets a draft, so a draft never
        // starts in the middle of a message.
        const draft = drafts.get(itemId);
        if (draft && delta) {
          if (draft.text.length + delta.length > MAX_DRAFT_CHARS) {
            // Too long to stream. Stop the draft; the timeline shows the text.
            drafts.delete(itemId);
            changed.delete(itemId);
            reload = true;
          } else {
            draft.text += delta;
            changed.add(itemId);
          }
        }
      } else if (event.type === "item/completed") {
        const item = agentItem(event);
        if (item && drafts.delete(item.id)) changed.delete(item.id);
        if (item && !item.nested && (item.type === "agentMessage" || item.type === "userMessage")) reload = true;
      } else {
        // Turn changes and user messages change the conversation.
        if (event.type === "turn/completed" || event.type === "system/thread/interrupted") drafts.clear();
        reload = true;
      }
    }
    return { changed, reload };
  }

  async function renderDrafts(ids: Iterable<string>, gen: number) {
    for (const id of ids) {
      const draft = drafts.get(id);
      if (!draft) continue;
      const html = await source.render(`draft-${id}`, draft.text);
      if (gen !== generation) return;
      if (drafts.get(id) === draft) draft.html = html;
    }
  }

  async function fullLoad(gen: number) {
    // Events first, then the timeline. So the timeline has every completion
    // in these events, and the cursor never skips one. A message that started
    // before these events gets no draft; the timeline shows it.
    const recent = await source.recentEvents();
    if (gen !== generation) return;
    const conversation = await source.loadConversation();
    if (gen !== generation) return;
    drafts.clear();
    cursor = 0;
    const { changed } = apply(recent);
    snapshot = conversation;
    await renderDrafts(changed, gen);
  }

  async function readEvents(gen: number): Promise<{ changed: Set<string>; reload: boolean }> {
    const changed = new Set<string>();
    let reload = false;
    let more = true;
    for (let page = 0; more && page < MAX_PAGES_PER_READ; page += 1) {
      const events = await source.listEvents(cursor);
      if (gen !== generation) return { changed, reload: false };
      const result = apply(events);
      for (const id of result.changed) changed.add(id);
      reload ||= result.reload;
      more = events.length >= PAGE_SIZE;
    }
    // The last page was full. Read the rest in the next batch.
    if (more) wantEvents = true;
    for (const id of [...changed]) if (!drafts.has(id)) changed.delete(id);
    return { changed, reload };
  }

  async function drain() {
    const gen = generation;
    while (gen === generation && (wantFull || wantConversation || wantEvents)) {
      if (wantFull) {
        wantFull = false;
        wantConversation = false;
        wantEvents = false;
        await fullLoad(gen);
        if (gen !== generation) return;
        ready.resolve();
        version += 1;
        broadcast(snapshotEvent());
        continue;
      }
      const reloadAsked = wantConversation;
      wantConversation = false;
      wantEvents = false;
      const { changed, reload } = await readEvents(gen);
      if (gen !== generation) return;
      if (reload || reloadAsked) {
        const conversation = await source.loadConversation();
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
        for (const id of changed) {
          const draft = drafts.get(id);
          if (!draft) continue;
          version += 1;
          broadcast({ id: currentId(), type: "draft", data: { id, html: draft.html } });
        }
      }
    }
  }

  function schedule() {
    // While a retry waits, only its timer reads again.
    if (reading || retryTimer || !unsubscribe) return;
    const gen = generation;
    reading = drain()
      .then(() => {
        if (gen === generation) failures = 0;
      }, (error: unknown) => {
        if (gen !== generation) return;
        options.log?.(`live updates read failed: ${String(error)}`);
        // Read everything again after a failure.
        wantFull = true;
        failures += 1;
        if (!snapshot || failures > MAX_RETRIES) {
          // Close the streams. The pages fall back to polling.
          for (const listener of [...listeners]) listener.fail();
          listeners.clear();
          stop();
          return;
        }
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (gen === generation) schedule();
        }, retryMs);
      })
      .finally(() => {
        if (gen !== generation) return;
        reading = null;
        if (wantFull || wantConversation || wantEvents) schedule();
      });
  }

  /** Drops the copy at once. A read that started before is dropped too. */
  function reset() {
    generation += 1;
    snapshot = null;
    cursor = 0;
    drafts.clear();
    reading = null;
    failures = 0;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    wantFull = true;
    wantConversation = wantEvents = false;
    ready.resolve();
    ready = deferred();
  }

  function copy(): FollowedConversation | null {
    return snapshot ? { ...snapshot, messages: [...snapshot.messages] } : null;
  }

  function armIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (listeners.size === 0) stop();
    }, idleMs);
  }

  function onChange(change: FollowerChange) {
    if (change.reconnected) wantFull = true;
    for (const kind of change.changes) {
      // Removed text must not reach a guest, so the old copy goes now.
      if (kind === "history-compacted" || kind === "history-rewritten") reset();
      else if (kind === "events-appended") wantEvents = true;
      else if (kind === "status-changed" || kind === "title-changed") wantConversation = true;
    }
    // Keep reading in the idle grace too. api/state and a guest who comes
    // back both use this copy, so it must not go stale.
    schedule();
  }

  function start() {
    instance = randomBytes(6).toString("base64url");
    version = 0;
    reset();
    unsubscribe = source.subscribe(onChange);
    schedule();
  }

  function stop() {
    generation += 1;
    unsubscribe?.();
    unsubscribe = null;
    snapshot = null;
    drafts.clear();
    reading = null;
    wantFull = wantConversation = wantEvents = false;
    if (idleTimer) clearTimeout(idleTimer);
    if (retryTimer) clearTimeout(retryTimer);
    idleTimer = retryTimer = null;
    ready.resolve();
  }

  return {
    join(listener, lastEventId) {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      listeners.add(listener);
      if (!unsubscribe) {
        try {
          start();
        } catch (error) {
          options.log?.(`live updates could not start: ${String(error)}`);
          listeners.delete(listener);
          stop();
          listener.fail();
          return () => {};
        }
      } else if (snapshot && lastEventId !== currentId()) {
        // A guest that saw the newest event gets nothing. Any other guest
        // gets the whole current state from memory, without a BB read.
        listener.send(snapshotEvent());
      }
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0 || !unsubscribe) return;
        armIdle();
      };
    },
    async load() {
      if (!unsubscribe) {
        try {
          start();
        } catch (error) {
          options.log?.(`live updates could not start: ${String(error)}`);
          stop();
          return null;
        }
      }
      // A polling page keeps the follower alive. It stops when pages stop asking.
      if (listeners.size === 0) armIdle();
      while (!snapshot && unsubscribe) await ready.promise;
      return copy();
    },
    conversation: copy,
    listenerCount: () => listeners.size,
    running: () => unsubscribe !== null,
    stop() {
      listeners.clear();
      stop();
    },
  };
}
