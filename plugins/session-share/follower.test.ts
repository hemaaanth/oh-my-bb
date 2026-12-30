import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFollower,
  mergeChat,
  MAX_DRAFT_CHARS,
  MAX_DRAFTS,
  MAX_RETRIES,
  ReadTimeoutError,
  type FollowedConversation,
  type FollowedEvent,
  type FollowerChange,
  type FollowerListener,
  type StreamEvent,
} from "./follower.js";

/** A fake thread. It counts every BB read the follower makes. */
function fakeThread() {
  const events: FollowedEvent[] = [];
  let conversation: FollowedConversation = { messages: [], maxSeq: 0, status: "idle" };
  let notify: ((change: FollowerChange) => void) | null = null;
  const calls = { subscribe: 0, unsubscribe: 0, listEvents: 0, recentEvents: 0, loadConversation: 0 };
  let failLoads = 0;
  // While set, a read waits for it. The test then changes the thread under it.
  let hold: Promise<void> | null = null;
  const order: string[] = [];
  let afterRecent: (() => void) | null = null;
  let inFlight = 0;
  let maxInFlight = 0;
  // The signal of every timeline read, in order.
  const signals: AbortSignal[] = [];
  const source = {
    subscribe(onChange: (change: FollowerChange) => void) {
      calls.subscribe += 1;
      notify = onChange;
      return () => {
        calls.unsubscribe += 1;
        notify = null;
      };
    },
    async listEvents(afterSeq: number) {
      calls.listEvents += 1;
      return events.filter((event) => event.seq > afterSeq).slice(0, 100);
    },
    async recentEvents() {
      calls.recentEvents += 1;
      order.push("recentEvents");
      const recent = events.slice(-100);
      afterRecent?.();
      afterRecent = null;
      return recent;
    },
    async loadConversation(signal?: AbortSignal) {
      calls.loadConversation += 1;
      if (signal) signals.push(signal);
      order.push("loadConversation");
      if (failLoads > 0) {
        failLoads -= 1;
        throw new Error("BB is away");
      }
      const loaded = { ...conversation, messages: [...conversation.messages] };
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        // Like a BB request, a held read ends when its signal aborts.
        if (hold) {
          await Promise.race([hold, new Promise<never>((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          })]);
        }
      } finally {
        inFlight -= 1;
      }
      return loaded;
    },
    render: (_id: string, markdown: string) => `<p>${markdown}</p>`,
  };
  // Item events name their provider thread, like BB's.
  const append = (type: string, data: Record<string, unknown>) => {
    events.push({ seq: events.length + 1, type, data: type.startsWith("item/") ? { providerThreadId: "p1", ...data } : data });
    return events.length;
  };
  return {
    source,
    calls,
    append,
    /** BB says the thread changed. */
    wake: (changes: string[] = ["events-appended"]) => notify?.({ changes }),
    reconnect: () => notify?.({ changes: [], connected: true, reconnected: true }),
    disconnect: () => notify?.({ changes: [], connected: false, reconnected: false }),
    /** The most timeline reads that were waiting at the same time. */
    maxInFlight: () => maxInFlight,
    /** Timeline reads that have not ended yet. */
    inFlight: () => inFlight,
    signals,
    setConversation(next: Partial<FollowedConversation>) {
      conversation = { ...conversation, ...next };
    },
    failNextLoads(count: number) {
      failLoads = count;
    },
    subscribed: () => notify !== null,
    order,
    /** Reads of the timeline wait until the returned function runs. */
    holdLoads() {
      let release = () => {};
      hold = new Promise((resolve) => { release = resolve; });
      return () => { hold = null; release(); };
    },
    /** Runs once, right after the next tail read and before the timeline read. */
    afterRecentEvents(run: () => void) {
      afterRecent = run;
    },
  };
}

function guest() {
  const received: StreamEvent[] = [];
  const failed = vi.fn();
  const listener: FollowerListener = { send: (event) => received.push(event), fail: failed };
  return { listener, received, failed, last: () => received.at(-1) };
}

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

function row(id: string, role: "user" | "assistant", text: string, seqStart: number, seqEnd = seqStart) {
  return { id, role, text, html: `<p>${text}</p>`, createdAt: 1, sourceSeqStart: seqStart, sourceSeqEnd: seqEnd };
}

/** One agent message, written in two parts, then completed. */
async function writeMessage(thread: ReturnType<typeof fakeThread>, itemId: string) {
  const started = thread.append("item/started", { item: { type: "agentMessage", id: itemId, text: "" } });
  thread.wake();
  await settle();
  thread.append("item/agentMessage/delta", { itemId, delta: "Hello " });
  thread.wake();
  await settle();
  thread.append("item/agentMessage/delta", { itemId, delta: "world" });
  thread.wake();
  await settle();
  const completed = thread.append("item/completed", { item: { type: "agentMessage", id: itemId, text: "Hello world" } });
  thread.setConversation({ messages: [row(`row-${itemId}`, "assistant", "Hello world", started, completed)], maxSeq: completed });
  thread.wake();
  await settle();
  return started;
}

describe("thread follower", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("makes the same BB reads for five guests as for one", async () => {
    const countFor = async (guests: number) => {
      const thread = fakeThread();
      const follower = createFollower(thread.source);
      const joined = Array.from({ length: guests }, () => guest());
      for (const one of joined) follower.join(one.listener, null);
      await settle();
      await writeMessage(thread, "m1");
      for (const one of joined) {
        expect(one.last()?.type).toBe("snapshot");
        expect((one.last()!.data as { messages: unknown[] }).messages).toHaveLength(1);
      }
      follower.stop();
      return thread.calls;
    };
    const one = await countFor(1);
    const five = await countFor(5);
    expect(five).toEqual(one);
    expect(one).toMatchObject({ subscribe: 1, recentEvents: 1, listEvents: 4 });
  });

  it("streams a draft while the agent writes, then replaces it with the final text", async () => {
    const thread = fakeThread();
    thread.append("client/turn/requested", {});
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    expect(viewer.received.map((event) => event.type)).toEqual(["snapshot"]);
    const started = await writeMessage(thread, "m1");
    // A draft's id is the seq of its message start. Item ids stay inside.
    const id = String(started);
    const drafts = viewer.received.filter((event) => event.type === "draft").map((event) => event.data);
    expect(drafts).toEqual([
      { id, html: "<p>Hello </p>" },
      { id, html: "<p>Hello world</p>" },
    ]);
    const final = viewer.last()!;
    expect(final.type).toBe("snapshot");
    expect(final.data).toMatchObject({
      drafts: [],
      messages: [{ id: "row-m1", role: "assistant", html: "<p>Hello world</p>" }],
    });
    // Guests get the same message fields as api/state. Seq ranges stay inside.
    expect(Object.keys((final.data as { messages: object[] }).messages[0]!).sort()).toEqual(["createdAt", "html", "id", "role", "text"]);
    follower.stop();
  });

  it("hides a partial timeline row while its draft streams", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    const started = thread.append("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: "Half" });
    // A status change reloads the conversation. BB already has a partial row.
    thread.setConversation({ messages: [row("partial", "assistant", "Half", started, started + 1)], status: "active" });
    thread.wake(["events-appended", "status-changed"]);
    await settle();
    expect(viewer.last()).toMatchObject({ type: "snapshot", data: { messages: [], drafts: [{ id: String(started), html: "<p>Half</p>" }], status: "active" } });
    follower.stop();
  });

  it("never starts a draft in the middle of a message", async () => {
    const thread = fakeThread();
    thread.append("item/agentMessage/delta", { itemId: "m0", delta: "tail of an old message" });
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    thread.append("item/agentMessage/delta", { itemId: "m0", delta: " more" });
    thread.wake();
    await settle();
    expect(viewer.received.filter((event) => event.type === "draft")).toEqual([]);
    expect(viewer.last()!.data).toMatchObject({ drafts: [] });
    follower.stop();
  });

  it("picks up a message that was already being written when the first guest joined", async () => {
    const thread = fakeThread();
    thread.append("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: "Already " });
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    expect(viewer.last()!.data).toMatchObject({ drafts: [{ id: "1", html: "<p>Already </p>" }] });
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: "here" });
    thread.wake();
    await settle();
    expect(viewer.last()).toMatchObject({ type: "draft", data: { id: "1", html: "<p>Already here</p>" } });
    follower.stop();
  });

  it("resumes a reconnect from the last event id with no repeats and no BB read", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const first = guest();
    const leave = follower.join(first.listener, null);
    await settle();
    thread.append("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: "One" });
    thread.wake();
    await settle();
    const seen = first.last()!.id;
    leave();
    const before = { ...thread.calls };

    // Same last event: nothing to send, so nothing is repeated.
    const back = guest();
    follower.join(back.listener, seen);
    expect(back.received).toEqual([]);

    // An event was missed: one snapshot from memory fills the gap.
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: " two" });
    thread.wake();
    await settle();
    const late = guest();
    follower.join(late.listener, seen);
    expect(late.received).toHaveLength(1);
    expect(late.received[0]).toMatchObject({ type: "snapshot", data: { drafts: [{ id: "1", html: "<p>One two</p>" }] } });
    // Event ids only grow, and each guest got each id at most once.
    const ids = back.received.map((event) => event.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(back.received).toHaveLength(1);
    expect(back.received[0]!.id).toBe(late.received[0]!.id);
    // Joining read nothing from BB. Only the wake did.
    expect(thread.calls.loadConversation).toBe(before.loadConversation);
    expect(thread.calls.recentEvents).toBe(before.recentEvents);
    follower.stop();
  });

  it.each(["history-compacted", "history-rewritten"])("reloads everything and drops drafts after %s", async (change) => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    thread.append("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: "Old" });
    thread.wake();
    await settle();
    expect(viewer.last()!.type).toBe("draft");
    const loadsBefore = thread.calls.recentEvents;
    // BB rewrote history: the old message and its events are gone.
    thread.setConversation({ messages: [row("summary", "assistant", "Summary", 1)] });
    thread.append("turn/completed", {});
    thread.wake([change]);
    await settle();
    expect(thread.calls.recentEvents).toBe(loadsBefore + 1);
    expect(viewer.last()).toMatchObject({ type: "snapshot", data: { drafts: [], messages: [{ id: "summary" }] } });
    follower.stop();
  });

  it("reloads everything after the realtime connection comes back", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    thread.setConversation({ messages: [row("missed", "user", "Missed while away", 1)] });
    thread.reconnect();
    await settle();
    expect(thread.calls.recentEvents).toBe(2);
    expect(viewer.last()).toMatchObject({ type: "snapshot", data: { messages: [{ id: "missed" }] } });
    follower.stop();
  });

  it("tells guests to fall back to polling when the first load fails", async () => {
    const thread = fakeThread();
    thread.failNextLoads(1);
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    expect(viewer.failed).toHaveBeenCalledOnce();
    expect(follower.running()).toBe(false);
    expect(thread.subscribed()).toBe(false);
  });

  it("retries a later failed read, then sends the whole state", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source, { retryMs: 10 });
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    thread.failNextLoads(1);
    thread.setConversation({ messages: [row("new", "user", "Hi", 1)] });
    thread.append("turn/started", {});
    thread.wake();
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await settle();
    expect(viewer.failed).not.toHaveBeenCalled();
    expect(viewer.last()).toMatchObject({ type: "snapshot", data: { messages: [{ id: "new" }] } });
    follower.stop();
  });

  it("stops following when the last guest leaves, after a short grace", async () => {
    vi.useFakeTimers();
    const thread = fakeThread();
    const follower = createFollower(thread.source, { idleMs: 1_000 });
    const leave = follower.join(guest().listener, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(follower.conversation()).not.toBeNull();
    leave();
    await vi.advanceTimersByTimeAsync(999);
    expect(follower.running()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(follower.running()).toBe(false);
    expect(thread.calls.unsubscribe).toBe(1);
    expect(follower.conversation()).toBeNull();
  });

  it("keeps its copy current while no guest is connected, so a returning guest misses nothing", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const first = guest();
    const leave = follower.join(first.listener, null);
    await settle();
    const seen = first.last()!.id;
    leave();
    // The agent answers while nobody is connected.
    const done = thread.append("item/completed", { item: { type: "agentMessage", id: "m1", text: "Done" } });
    thread.setConversation({ messages: [row("row-m1", "assistant", "Done", done)], maxSeq: done });
    thread.wake();
    await settle();
    expect(follower.conversation()!.messages.map((message) => message.id)).toEqual(["row-m1"]);
    const back = guest();
    follower.join(back.listener, seen);
    expect(back.received).toHaveLength(1);
    expect(back.received[0]).toMatchObject({ type: "snapshot", data: { messages: [{ id: "row-m1" }] } });
    follower.stop();
  });

  it("drops a read that lands after a stop", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    follower.stop();
    await settle();
    expect(viewer.received).toEqual([]);
    expect(follower.conversation()).toBeNull();
    expect(thread.calls.unsubscribe).toBe(1);
  });
  it("streams no draft for a nested or suppressed message, like the timeline", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    const loads = thread.calls.loadConversation;
    thread.append("item/started", { parentToolCallId: "call-1", item: { type: "agentMessage", id: "sub1", text: "" } });
    thread.append("item/started", { item: { type: "agentMessage", id: "sub2", text: "", parentToolCallId: "call-2" } });
    thread.append("item/started", { item: { type: "agentMessage", id: "hidden", text: "", presentation: { suppress: true } } });
    thread.append("item/agentMessage/delta", { itemId: "sub1", parentToolCallId: "call-1", delta: "secret" });
    thread.append("item/agentMessage/delta", { itemId: "sub2", parentToolCallId: "call-2", delta: "secret" });
    thread.append("item/completed", { parentToolCallId: "call-1", item: { type: "agentMessage", id: "sub1", text: "secret" } });
    thread.wake();
    await settle();
    // A nested message does not change the timeline, so nothing reloads.
    expect(thread.calls.loadConversation).toBe(loads);
    // A hidden message streams no draft. Its text waits for the timeline,
    // which hides it.
    thread.append("item/agentMessage/delta", { itemId: "hidden", delta: "secret" });
    thread.wake();
    await settle();
    expect(viewer.received.filter((event) => event.type === "draft")).toEqual([]);
    expect(JSON.stringify(viewer.received)).not.toContain("secret");
    follower.stop();
  });

  it("streams at most a few drafts, and stops a draft that grows too long", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    for (let index = 0; index < MAX_DRAFTS + 2; index += 1) {
      thread.append("item/started", { item: { type: "agentMessage", id: `m${index}`, text: "" } });
      thread.append("item/agentMessage/delta", { itemId: `m${index}`, delta: "x" });
    }
    thread.wake();
    await settle();
    // The messages past the cap reload the timeline, so one snapshot carries the drafts.
    const draftIds = () => (viewer.last()!.data as { drafts: { id: string }[] }).drafts.map((draft) => draft.id);
    expect(draftIds()).toHaveLength(MAX_DRAFTS);
    expect(draftIds()).toContain("1");
    const loads = thread.calls.loadConversation;
    thread.append("item/agentMessage/delta", { itemId: "m0", delta: "y".repeat(MAX_DRAFT_CHARS) });
    thread.wake();
    await settle();
    // The long draft is gone. The guest waits for the timeline.
    expect(thread.calls.loadConversation).toBe(loads + 1);
    expect(viewer.last()).toMatchObject({ type: "snapshot" });
    expect(draftIds()).not.toContain("1");
    expect(JSON.stringify(viewer.received)).not.toContain("yyyy");
    follower.stop();
  });

  it("drops its copy at once after a rewrite, and drops a read that started before", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    // A read starts and sees the old history. BB is slow to answer.
    const release = thread.holdLoads();
    thread.setConversation({ messages: [row("old", "assistant", "Removed text", 1)] });
    thread.wake(["status-changed"]);
    await settle();
    // BB rewrites history while that read waits.
    thread.setConversation({ messages: [row("summary", "assistant", "Summary", 1)] });
    thread.wake(["history-rewritten"]);
    expect(follower.conversation()).toBeNull();
    release();
    await settle();
    expect(JSON.stringify(viewer.received)).not.toContain("Removed text");
    expect(viewer.last()).toMatchObject({ type: "snapshot", data: { messages: [{ id: "summary" }] } });
    expect(follower.conversation()!.messages.map((message) => message.id)).toEqual(["summary"]);
    follower.stop();
  });

  it("reads the event tail before the timeline, so a message that ends between them is not missed", async () => {
    const thread = fakeThread();
    thread.append("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: "Almost" });
    // The message ends after the tail read and before the timeline read.
    thread.afterRecentEvents(() => {
      const done = thread.append("item/completed", { item: { type: "agentMessage", id: "m1", text: "Almost done" } });
      thread.setConversation({ messages: [row("row-m1", "assistant", "Almost done", 1, done)], maxSeq: done });
    });
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    expect(thread.order.slice(0, 2)).toEqual(["recentEvents", "loadConversation"]);
    // The completion is after the cursor, so the next read finds it.
    thread.wake();
    await settle();
    expect(viewer.last()).toMatchObject({ type: "snapshot", data: { drafts: [], messages: [{ id: "row-m1" }] } });
    follower.stop();
  });

  it("reads on in a new batch when the last page was full", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    thread.append("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    // More events than one batch reads (20 pages of 100).
    for (let index = 0; index < 2_100; index += 1) thread.append("item/agentMessage/delta", { itemId: "m1", delta: "a" });
    thread.wake();
    await settle();
    await settle();
    expect(viewer.last()).toMatchObject({ type: "draft", data: { id: "1", html: `<p>${"a".repeat(2_100)}</p>` } });
    follower.stop();
  });

  it("retries only from its timer, and closes the streams after a few failures", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source, { retryMs: 20 });
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    const loads = thread.calls.loadConversation;
    thread.failNextLoads(100);
    thread.wake(["status-changed"]);
    await settle();
    // One failed read, and no second read before the timer.
    expect(thread.calls.loadConversation).toBe(loads + 1);
    thread.wake(["status-changed"]);
    await settle();
    expect(thread.calls.loadConversation).toBe(loads + 1);
    await new Promise((resolve) => setTimeout(resolve, 20 * (MAX_RETRIES + 2)));
    await settle();
    // The first failure and two retries: 3 failed reads in a row close the streams.
    expect(thread.calls.loadConversation).toBe(loads + MAX_RETRIES);
    expect(viewer.failed).toHaveBeenCalledOnce();
    expect(follower.running()).toBe(false);
    expect(follower.listenerCount()).toBe(0);
  });

  it("shares its first load with every page load", async () => {
    const thread = fakeThread();
    thread.setConversation({ messages: [row("hello", "user", "Hello", 1)] });
    const follower = createFollower(thread.source);
    const loaded = await Promise.all(Array.from({ length: 5 }, () => follower.load()));
    for (const conversation of loaded) expect(conversation.messages.map((message) => message.id)).toEqual(["hello"]);
    expect(thread.calls).toMatchObject({ subscribe: 1, recentEvents: 1, loadConversation: 1 });
    await follower.load();
    expect(thread.calls).toMatchObject({ subscribe: 1, recentEvents: 1, loadConversation: 1 });
    follower.stop();
  });

  it("reads BB directly for api/state when the follower cannot load", async () => {
    const thread = fakeThread();
    thread.setConversation({ messages: [row("hello", "user", "Hello", 1)] });
    thread.failNextLoads(1);
    const follower = createFollower(thread.source);
    const loaded = await follower.load();
    expect(loaded.messages.map((message) => message.id)).toEqual(["hello"]);
    expect(thread.calls.loadConversation).toBe(2);
    expect(follower.running()).toBe(false);
  });

  it("streams no nested delta, and matches a delta by its provider thread and item id", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    thread.append("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    // A nested agent and another provider thread reuse the item id.
    thread.append("item/agentMessage/delta", { itemId: "m1", parentToolCallId: "call-1", delta: "nested secret" });
    thread.append("item/agentMessage/delta", { itemId: "m1", providerThreadId: "p2", delta: "other secret" });
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: "Shown" });
    thread.wake();
    await settle();
    expect(JSON.stringify(viewer.received)).not.toContain("secret");
    // The other thread's delta has no draft here, so the timeline reloads. Its snapshot carries the draft.
    expect(viewer.last()).toMatchObject({ type: "snapshot", data: { drafts: [{ id: "1", html: "<p>Shown</p>" }] } });
    follower.stop();
  });

  it("drops a read that started before a reconnect, and runs one read at a time", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    // A read starts and sees text from before the disconnect. BB is slow.
    const release = thread.holdLoads();
    thread.setConversation({ messages: [row("old", "assistant", "Text from before", 1)] });
    thread.wake(["status-changed"]);
    await settle();
    thread.setConversation({ messages: [row("new", "assistant", "Current", 1)] });
    thread.reconnect();
    expect(follower.conversation()).toBeNull();
    for (let index = 0; index < 4; index += 1) {
      thread.wake(["history-rewritten"]);
      await settle();
    }
    release();
    await settle();
    expect(thread.maxInFlight()).toBe(1);
    expect(JSON.stringify(viewer.received)).not.toContain("Text from before");
    expect(viewer.last()).toMatchObject({ type: "snapshot", data: { messages: [{ id: "new" }] } });
    follower.stop();
  });

  it("shows the current text of a reply that started before the event tail", async () => {
    const thread = fakeThread();
    const started = thread.append("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    let last = 0;
    for (let index = 0; index < 100; index += 1) last = thread.append("item/agentMessage/delta", { itemId: "m1", delta: "a" });
    thread.setConversation({ messages: [row("partial", "assistant", "a", started, last)], status: "active" });
    const follower = createFollower(thread.source, { lateReloadMs: 40 });
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    expect(viewer.last()).toMatchObject({ type: "snapshot", data: { messages: [{ id: "partial" }], drafts: [] } });
    const loads = thread.calls.loadConversation;
    // A delta with no start reloads the timeline, which has the partial text.
    last = thread.append("item/agentMessage/delta", { itemId: "m1", delta: "b" });
    thread.setConversation({ messages: [row("partial", "assistant", "ab", started, last)] });
    thread.wake();
    await settle();
    expect(thread.calls.loadConversation).toBe(loads + 1);
    expect(viewer.last()).toMatchObject({ type: "snapshot", data: { messages: [{ text: "ab" }], drafts: [] } });
    // The next delta waits for the throttle, then reloads once.
    last = thread.append("item/agentMessage/delta", { itemId: "m1", delta: "c" });
    thread.setConversation({ messages: [row("partial", "assistant", "abc", started, last)] });
    thread.wake();
    await settle();
    expect(thread.calls.loadConversation).toBe(loads + 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await settle();
    expect(thread.calls.loadConversation).toBe(loads + 2);
    expect(viewer.last()).toMatchObject({ type: "snapshot", data: { messages: [{ text: "abc" }] } });
    follower.stop();
  });

  it("never shows a timeline row and the draft that covers it together", async () => {
    const thread = fakeThread();
    const asked = thread.append("client/turn/requested", {});
    thread.setConversation({ messages: [row("question", "user", "Question", asked)] });
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    const started = thread.append("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    const first = thread.append("item/agentMessage/delta", { itemId: "m1", delta: "Part " });
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: "two" });
    // BB's partial row starts at a delta, after the message start.
    thread.setConversation({ messages: [row("question", "user", "Question", asked), row("partial", "assistant", "Part", first, first)], status: "active" });
    thread.wake(["events-appended", "status-changed"]);
    await settle();
    expect(started).toBeLessThan(first);
    expect(viewer.last()).toMatchObject({
      type: "snapshot",
      data: { messages: [{ id: "question" }], drafts: [{ id: String(started), html: "<p>Part two</p>" }] },
    });
    expect((viewer.last()!.data as { messages: unknown[] }).messages).toHaveLength(1);
    follower.stop();
  });

  it("answers api/state within the read deadline when BB hangs", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source, { readTimeoutMs: 250 });
    const viewer = guest();
    follower.join(viewer.listener, null);
    const release = thread.holdLoads();
    const began = Date.now();
    await expect(follower.load()).rejects.toBeInstanceOf(ReadTimeoutError);
    // One deadline, plus a little slack for a busy test machine.
    expect(Date.now() - began).toBeLessThan(2_000);
    // The hung read closed the streams. The pages poll.
    await settle();
    expect(viewer.failed).toHaveBeenCalledOnce();
    expect(follower.running()).toBe(false);
    release();
    thread.setConversation({ messages: [row("hello", "user", "Hello", 1)] });
    expect((await follower.load()).messages.map((message) => message.id)).toEqual(["hello"]);
    follower.stop();
  });

  it("stays stopped: nothing queued after a stop starts it again", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source);
    await follower.load();
    follower.stop();
    await expect(follower.load()).rejects.toThrow("stopped");
    const late = guest();
    follower.join(late.listener, null);
    expect(late.failed).toHaveBeenCalledOnce();
    expect(thread.calls).toMatchObject({ subscribe: 1, unsubscribe: 1 });
    expect(follower.running()).toBe(false);
  });

  it("drops its copy when realtime goes away, and api/state shares one direct read", async () => {
    const thread = fakeThread();
    thread.setConversation({ messages: [row("hello", "user", "Hello", 1)] });
    const follower = createFollower(thread.source, { idleMs: 100 });
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    expect(follower.conversation()).not.toBeNull();
    thread.disconnect();
    // Wake-ups are lost now. The copy goes, and the pages poll.
    expect(follower.conversation()).toBeNull();
    expect(viewer.failed).toHaveBeenCalledOnce();
    const again = guest();
    follower.join(again.listener, null);
    expect(again.failed).toHaveBeenCalledOnce();
    thread.setConversation({ messages: [row("missed", "user", "Missed", 2)] });
    const loads = thread.calls.loadConversation;
    const polled = await Promise.all([follower.load(), follower.load(), follower.load()]);
    for (const conversation of polled) expect(conversation.messages.map((message) => message.id)).toEqual(["missed"]);
    expect(thread.calls.loadConversation).toBe(loads + 1);
    // Realtime is back. The follower reads everything again.
    thread.reconnect();
    await settle();
    expect(follower.conversation()!.messages.map((message) => message.id)).toEqual(["missed"]);
    // With no guest and no poll, a follower cut off from realtime stops after the grace.
    thread.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(follower.running()).toBe(false);
    expect(thread.calls.unsubscribe).toBe(1);
    follower.stop();
  });

  it("drops a direct read that started before a reconnect, and never returns its old text", async () => {
    const thread = fakeThread();
    thread.setConversation({ messages: [row("old", "assistant", "Old", 1)] });
    const follower = createFollower(thread.source);
    await follower.load();
    thread.disconnect();
    // Realtime is away, so api/state reads BB directly. BB answers late.
    const release = thread.holdLoads();
    const polled = follower.load();
    await settle();
    // While BB answers, the history is rewritten and realtime comes back.
    thread.setConversation({ messages: [row("new", "assistant", "New", 1)] });
    thread.reconnect();
    release();
    expect((await polled).messages.map((message) => message.id)).toEqual(["new"]);
    follower.stop();
  });

  it("replaces a row the guests already have when a draft first covers it", async () => {
    const thread = fakeThread();
    const asked = thread.append("client/turn/requested", {});
    thread.setConversation({ messages: [row("question", "user", "Question", asked)] });
    const follower = createFollower(thread.source);
    const viewer = guest();
    follower.join(viewer.listener, null);
    await settle();
    const started = thread.append("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    // BB's partial row starts at the next delta. The draft has not reached it, so guests get the row.
    thread.setConversation({ messages: [row("question", "user", "Question", asked), row("partial", "assistant", "Part", started + 1)], status: "active" });
    thread.wake(["events-appended", "status-changed"]);
    await settle();
    expect((viewer.last()!.data as { messages: Array<{ id: string }> }).messages.map((message) => message.id)).toEqual(["question", "partial"]);
    // The delta reaches the row. No reload is due, so only a draft would go out.
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: "Part" });
    thread.wake();
    await settle();
    expect(viewer.last()).toMatchObject({
      type: "snapshot",
      data: { messages: [{ id: "question" }], drafts: [{ id: String(started), html: "<p>Part</p>" }] },
    });
    expect((viewer.last()!.data as { messages: unknown[] }).messages).toHaveLength(1);
    follower.stop();
  });

  it("aborts a BB read at its deadline and on stop, so hung reads never pile up", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source, { readTimeoutMs: 100 });
    await follower.load();
    thread.disconnect();
    thread.holdLoads();
    for (let poll = 0; poll < 3; poll += 1) {
      await expect(follower.load()).rejects.toBeInstanceOf(ReadTimeoutError);
      await settle();
      // The timed-out read ended with its signal. None stays in flight.
      expect(thread.signals.at(-1)!.aborted).toBe(true);
      expect(thread.inFlight()).toBe(0);
    }
    const pending = follower.load();
    void pending.catch(() => {});
    await settle();
    expect(thread.inFlight()).toBe(1);
    follower.stop();
    await settle();
    expect(thread.signals.at(-1)!.aborted).toBe(true);
    expect(thread.inFlight()).toBe(0);
    expect(thread.maxInFlight()).toBe(1);
  });

  it("checks a direct read again after its retry, and never returns text from before a second rewrite", async () => {
    // Each timeline read waits until the test answers it.
    const pending: Array<(conversation: FollowedConversation) => void> = [];
    let notify: (change: FollowerChange) => void = () => {};
    const follower = createFollower({
      subscribe(onChange) { notify = onChange; return () => {}; },
      listEvents: async () => [],
      recentEvents: async () => [],
      loadConversation: () => new Promise((resolve) => { pending.push(resolve); }),
      render: (_id, markdown) => markdown,
    });
    const answer = (index: number, id: string) => pending[index]!({ messages: [row(id, "assistant", id, 1)], maxSeq: 1, status: "idle" });
    const first = follower.load();
    await settle();
    answer(0, "start");
    await first;
    notify({ changes: [], connected: false });
    // Realtime is away. api/state reads BB directly.
    const polled = follower.load();
    await settle();
    // The history is rewritten while BB answers. The full load waits.
    notify({ changes: ["history-rewritten"] });
    await settle();
    const reads = pending.length;
    answer(1, "old");
    await settle();
    // The retry started. A second rewrite lands while it waits.
    expect(pending.length).toBe(reads + 1);
    notify({ changes: ["history-rewritten"] });
    await settle();
    answer(reads, "stale");
    await settle();
    // Every read still waiting, and any read started now, gets the new text.
    for (let round = 0; round < 3; round += 1) {
      for (let index = 0; index < pending.length; index += 1) answer(index, "fresh");
      await settle();
    }
    expect((await polled).messages.map((message) => message.id)).toEqual(["fresh"]);
    follower.stop();
  });

  it("starts no BB read for a cold load that waited across a stop", async () => {
    const thread = fakeThread();
    const follower = createFollower(thread.source, { readTimeoutMs: 1_000 });
    thread.holdLoads();
    // A cold load waits for the follower's first load.
    const cold = follower.load();
    await settle();
    const reads = thread.calls.loadConversation;
    follower.stop();
    await expect(cold).rejects.toThrow("stopped");
    await settle();
    expect(thread.calls.loadConversation).toBe(reads);
  });
});

describe("guest chat in the follower", () => {
  const bb = (id: string, createdAt: number) => ({ id, role: "assistant" as const, text: id, html: `<p>${id}</p>`, createdAt });
  const chat = (id: string, createdAt: number) => ({ id, role: "guest" as const, text: id, html: "", createdAt, name: "Ada", tone: 0 });

  it("puts chat between BB messages by time, BB first on a tie", () => {
    const merged = mergeChat([bb("a", 1), bb("b", 5), bb("c", 9)], [chat("g0", 0), chat("g5", 5), chat("g7", 7), chat("g10", 10)]);
    expect(merged.map((message) => message.id)).toEqual(["g0", "a", "b", "g5", "g7", "c", "g10"]);
    expect(mergeChat([bb("a", 1)], []).map((message) => message.id)).toEqual(["a"]);
  });

  it("sends a new snapshot with the chat when a guest writes, with no BB read", async () => {
    const thread = fakeThread();
    const messages: ReturnType<typeof chat>[] = [];
    const follower = createFollower({ ...thread.source, chatMessages: () => messages });
    const one = guest();
    follower.join(one.listener, null);
    await settle();
    const before = { ...thread.calls };
    const sent = one.received.length;
    messages.push(chat("gm_1", 2));
    follower.chatChanged();
    expect(one.received.length).toBe(sent + 1);
    expect(one.last()!.type).toBe("snapshot");
    expect((one.last()!.data as { messages: Array<{ id: string }> }).messages.map((message) => message.id)).toContain("gm_1");
    expect(thread.calls).toEqual(before);
    follower.stop();
    // After a stop it sends nothing.
    follower.chatChanged();
    expect(one.received.length).toBe(sent + 1);
  });
});
