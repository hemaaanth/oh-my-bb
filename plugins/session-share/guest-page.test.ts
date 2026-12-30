// @ts-expect-error jsdom ships no types, and this test needs only its constructor.
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { renderGuestPage } from "./guest-page.js";

type Call = { url: string; method: string };

// `signedInAs` is a guest whose session this browser already holds.
function openPage(url: string, signedInAs: { name: string; role: string } | null = null, failStatesAfterRedeem = 0, eventSource?: unknown) {
  const calls: Call[] = [];
  let redeemed = false;
  const dom: { window: Window & typeof globalThis } = new JSDOM(renderGuestPage(false), {
    url,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(window: Window & typeof globalThis) {
      window.matchMedia = (() => ({ matches: false })) as never;
      window.scrollTo = vi.fn() as never;
      if (eventSource) window.EventSource = eventSource as never;
      window.fetch = (async (input: string, init?: { method?: string }) => {
        const method = init?.method ?? "GET";
        calls.push({ url: String(input), method });
        const json = (status: number, body: unknown) =>
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
        if (String(input).endsWith("api/redeem")) {
          redeemed = true;
          return json(200, { ok: true });
        }
        if (!redeemed && !signedInAs) return json(401, { access: "invite" });
        if (redeemed && failStatesAfterRedeem > 0) {
          failStatesAfterRedeem -= 1;
          return json(502, { error: "bad gateway" });
        }
        return json(200, {
          share: { title: "Shared", mode: "view", expiresAt: 0, threadId: "thr_x" },
          thread: { status: "idle" },
          guest: redeemed ? { name: "Pat", role: "reviewer", permissions: {} } : { ...signedInAs, permissions: {} },
          csrfToken: "c",
          messages: [{ id: "polled", role: "assistant", text: "From polling", html: "<p>From polling</p>", createdAt: 1 }],
          maxSeq: 1,
          expiresIn: "1h",
        });
      }) as never;
    },
  });
  return { dom, calls };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("guest page", () => {
  it("does not spend an invite until the guest clicks Join", async () => {
    const { dom, calls } = openPage("https://share.example.test/s/share_x/#invite=SECRET");
    try {
      await settle();
      const document = dom.window.document;
      // The secret leaves the address bar at once.
      expect(dom.window.location.hash).toBe("");
      // A link scanner that runs the page spends nothing.
      expect(calls.some((call) => call.method === "POST")).toBe(false);
      const join = document.getElementById("join")!;
      expect(join.classList.contains("hidden")).toBe(false);

      join.click();
      await settle();
      const posts = calls.filter((call) => call.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url).toBe("./api/redeem");
      expect(document.getElementById("guest-name")!.textContent).toBe("Pat");
    } finally {
      dom.window.close();
    }
  });

  it("offers Join for a new invite when this browser is already signed in", async () => {
    const { dom, calls } = openPage("https://share.example.test/s/share_x/#invite=SECRET", { name: "Sam", role: "viewer" });
    try {
      await settle();
      const document = dom.window.document;
      expect(dom.window.location.hash).toBe("");
      // The old session answers, but the new invite is not dropped or spent.
      expect(calls.some((call) => call.method === "POST")).toBe(false);
      expect(document.getElementById("login-text")!.textContent).toBe("You are signed in as Sam. Join with this new link?");
      const join = document.getElementById("join")!;
      expect(join.classList.contains("hidden")).toBe(false);
      expect(document.getElementById("shared-session")!.classList.contains("hidden")).toBe(true);
      // Polls keep the offer until the guest decides.
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      expect(join.classList.contains("hidden")).toBe(false);
      expect(calls.some((call) => call.method === "POST")).toBe(false);

      join.click();
      await settle();
      expect(calls.filter((call) => call.method === "POST").map((call) => call.url)).toEqual(["./api/redeem"]);
      expect(document.getElementById("guest-name")!.textContent).toBe("Pat");
      expect(document.getElementById("login")!.classList.contains("hidden")).toBe(true);
    } finally {
      dom.window.close();
    }
  });

  it("shows the session without Join when this browser is signed in and has no new invite", async () => {
    const { dom, calls } = openPage("https://share.example.test/s/share_x/", { name: "Sam", role: "viewer" });
    try {
      await settle();
      const document = dom.window.document;
      expect(document.getElementById("join")!.classList.contains("hidden")).toBe(true);
      expect(document.getElementById("guest-name")!.textContent).toBe("Sam");
      expect(calls.some((call) => call.method === "POST")).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it("never offers a spent invite again when the first load after Join fails", async () => {
    const { dom, calls } = openPage("https://share.example.test/s/share_x/#invite=SECRET", null, 1);
    try {
      await settle();
      const join = dom.window.document.getElementById("join")!;
      join.click();
      await settle();
      expect(join.classList.contains("hidden")).toBe(true);
      // The next poll loads the new session.
      await vi.waitFor(() => expect(dom.window.document.getElementById("guest-name")!.textContent).toBe("Pat"), { timeout: 3_000 });
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    } finally {
      dom.window.close();
    }
  });

  it("mounts Pinpoint with the new guest's permissions when an old poll lands during Join", async () => {
    const viewer = { name: "Sam", role: "viewer", permissions: { capture: false } };
    const reviewer = { name: "Pat", role: "reviewer", permissions: { capture: true } };
    let redeemed = false;
    let holdState: Promise<void> | null = null;
    let releaseRedeem = () => {};
    const stateCalls: Array<() => void> = [];
    // Pinpoint reads permissions only on its first mount, like the real controller.
    let livePermissions: unknown = null;
    const dom: { window: Window & typeof globalThis } = new JSDOM(renderGuestPage(false), {
      url: "https://share.example.test/s/share_x/#invite=SECRET",
      runScripts: "dangerously",
      pretendToBeVisual: true,
      beforeParse(window: Window & typeof globalThis) {
        window.matchMedia = (() => ({ matches: false })) as never;
        window.scrollTo = vi.fn() as never;
        Object.assign(window, {
          PinpointPublicReview: {
            mount: (config: { permissions: unknown }) => { livePermissions ??= config.permissions; },
            unmount: () => { livePermissions = null; },
            updateState: () => {},
          },
        });
        window.fetch = (async (input: string) => {
          const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
          if (String(input).endsWith("api/redeem")) {
            await new Promise<void>((resolve) => { releaseRedeem = resolve; });
            redeemed = true;
            return json({ ok: true });
          }
          // The browser sends the cookie it holds when the request starts.
          const guest = redeemed ? reviewer : viewer;
          if (holdState) {
            const hold = holdState;
            holdState = null;
            await new Promise<void>((resolve) => stateCalls.push(resolve));
            await hold;
          }
          return json({
            share: { title: "Shared", mode: "review", previewUrl: "http://preview.example.test/", expiresAt: 0, threadId: "thr_x" },
            thread: { status: "idle" },
            guest,
            csrfToken: guest.name,
            proxyToken: "p",
            messages: [],
            maxSeq: 0,
            expiresIn: "1h",
          });
        }) as never;
      },
    });
    try {
      await settle();
      const document = dom.window.document;
      expect(document.getElementById("login-text")!.textContent).toBe("You are signed in as Sam. Join with this new link?");
      // The next poll starts with the viewer cookie and is still in flight.
      holdState = Promise.resolve();
      await vi.waitFor(() => expect(stateCalls).toHaveLength(1), { timeout: 3_000 });
      document.getElementById("join")!.click();
      await settle();
      // The old poll lands while Join is still running.
      stateCalls[0]!();
      await settle();
      releaseRedeem();
      await settle();
      expect(document.getElementById("guest-name")!.textContent).toBe("Pat");
      expect(livePermissions).toEqual(reviewer.permissions);
      // Later polls keep the reviewer's panel.
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      expect(livePermissions).toEqual(reviewer.permissions);
    } finally {
      dom.window.close();
    }
  });

  it("shows no Join button without an invite", async () => {
    const { dom, calls } = openPage("https://share.example.test/s/share_x/");
    try {
      await settle();
      expect(dom.window.document.getElementById("join")!.classList.contains("hidden")).toBe(true);
      expect(calls.some((call) => call.method === "POST")).toBe(false);
    } finally {
      dom.window.close();
    }
  });
});

/** A stand-in for the browser's EventSource. The test drives it by hand. */
function fakeEventSource() {
  const opened: FakeStream[] = [];
  class FakeStream {
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    private listeners = new Map<string, ((event: { data: string; lastEventId: string }) => void)[]>();
    constructor(readonly url: string) {
      opened.push(this);
    }
    addEventListener(type: string, listener: (event: { data: string; lastEventId: string }) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    close() {
      this.closed = true;
    }
    emit(type: string, id: string, data: unknown) {
      for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data), lastEventId: id });
    }
  }
  return { FakeStream, opened };
}

describe("guest page live updates", () => {
  const stateCalls = (calls: Call[]) => calls.filter((call) => call.url.endsWith("api/state")).length;

  it("shows text while the agent writes it, then the final message", async () => {
    const { FakeStream, opened } = fakeEventSource();
    const { dom } = openPage("https://share.example.test/s/share_x/", { name: "Sam", role: "viewer" }, 0, FakeStream);
    try {
      await settle();
      const document = dom.window.document;
      expect(opened).toHaveLength(1);
      expect(opened[0]!.url).toBe("./api/stream");
      const live = opened[0]!;
      live.onopen!();
      live.emit("snapshot", "a.1", { messages: [], drafts: [], status: "active", maxSeq: 3 });
      expect(document.getElementById("working")!.classList.contains("on")).toBe(true);
      live.emit("draft", "a.2", { id: "m1", html: "<p>Hel</p>" });
      expect(document.getElementById("draft-m1")!.textContent).toContain("Hel");
      live.emit("draft", "a.3", { id: "m1", html: "<p>Hello there</p>" });
      expect(document.querySelectorAll("[id^=draft-]")).toHaveLength(1);
      expect(document.getElementById("draft-m1")!.textContent).toContain("Hello there");
      live.emit("snapshot", "a.4", {
        messages: [{ id: "row1", role: "assistant", text: "Hello there.", html: "<p>Hello there.</p>", createdAt: 2 }],
        drafts: [],
        status: "idle",
        maxSeq: 5,
      });
      expect(document.getElementById("draft-m1")).toBeNull();
      expect(document.getElementById("message-row1")!.textContent).toContain("Hello there.");
      expect(document.getElementById("working")!.classList.contains("on")).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it("stops the 2 s poll while streaming, and polls again when the stream fails", async () => {
    const { FakeStream, opened } = fakeEventSource();
    const { dom, calls } = openPage("https://share.example.test/s/share_x/", { name: "Sam", role: "viewer" }, 0, FakeStream);
    try {
      await settle();
      const document = dom.window.document;
      const live = opened[0]!;
      live.onopen!();
      live.emit("snapshot", "a.7", { messages: [], drafts: [{ id: "m1", html: "<p>Half</p>" }], status: "idle", maxSeq: 7 });
      expect(document.getElementById("draft-m1")).not.toBeNull();
      const before = stateCalls(calls);
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      expect(stateCalls(calls)).toBe(before);

      // The tunnel drops the stream. The page goes back to api/state.
      live.onerror!();
      expect(live.closed).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      expect(stateCalls(calls)).toBeGreaterThan(before);
      expect(document.getElementById("message-polled")!.textContent).toContain("From polling");
      // Polling drew the timeline without the draft.
      expect(document.getElementById("draft-m1")).toBeNull();
      // So the stream starts over with no resume id, and the server sends
      // the whole state, draft included.
      expect(opened.length).toBeGreaterThan(1);
      expect(opened.at(-1)!.url).toBe("./api/stream");
    } finally {
      dom.window.close();
    }
  }, 10_000);

  it("asks api/state why when the server ends the stream", async () => {
    const { FakeStream, opened } = fakeEventSource();
    const { dom, calls } = openPage("https://share.example.test/s/share_x/", { name: "Sam", role: "viewer" }, 0, FakeStream);
    try {
      await settle();
      const live = opened[0]!;
      live.onopen!();
      const before = stateCalls(calls);
      live.emit("ended", "", {});
      expect(live.closed).toBe(true);
      await settle();
      expect(stateCalls(calls)).toBe(before + 1);
    } finally {
      dom.window.close();
    }
  });

  it("opens a new stream with no resume id when a poll redraws during a reconnect", async () => {
    const { FakeStream, opened } = fakeEventSource();
    const { dom } = openPage("https://share.example.test/s/share_x/", { name: "Sam", role: "viewer" }, 0, FakeStream);
    try {
      await settle();
      const live = opened[0]!;
      live.onopen!();
      live.emit("snapshot", "a.7", { messages: [], drafts: [{ id: "m1", html: "<p>Half</p>" }], status: "active", maxSeq: 7 });
      // api/state is slow now. A poll answers after the stream reconnects.
      const fetchNow = dom.window.fetch;
      dom.window.fetch = (async (...args: Parameters<typeof fetch>) => {
        await new Promise((resolve) => setTimeout(resolve, 2_100));
        return fetchNow(...args);
      }) as never;
      live.onerror!();
      await vi.waitFor(() => expect(opened).toHaveLength(2), { timeout: 3_000, interval: 10 });
      // The reconnect sent its old id.
      const resuming = opened[1]!;
      expect(resuming.url).toBe("./api/stream?after=a.7");
      // The poll redraws the timeline without the draft. A stream that resumes
      // after the old id never resends the draft, so it goes.
      await vi.waitFor(() => expect(dom.window.document.getElementById("message-polled")).not.toBeNull(), { timeout: 5_000, interval: 10 });
      expect(dom.window.document.getElementById("draft-m1")).toBeNull();
      expect(resuming.closed).toBe(true);
      expect(opened.at(-1)!.url).toBe("./api/stream");
      expect(opened.at(-1)!.closed).toBe(false);
    } finally {
      dom.window.close();
    }
  }, 20_000);

  it("keeps backing off for a stream that opens but sends no event", async () => {
    const { FakeStream, opened } = fakeEventSource();
    const { dom } = openPage("https://share.example.test/s/share_x/", { name: "Sam", role: "viewer" }, 0, FakeStream);
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    try {
      await settle();
      opened[0]!.onopen!();
      opened[0]!.onerror!();
      // The first retry waits 2 s.
      await wait(2_500);
      let live = opened.at(-1)!;
      expect(opened.length).toBeGreaterThan(1);
      // It opens and fails again before any event. The wait doubles to 4 s.
      live.onopen!();
      live.onerror!();
      const count = opened.length;
      await wait(2_500);
      expect(opened.length).toBe(count);
      await wait(2_000);
      expect(opened.length).toBe(count + 1);
      // A good event starts the backoff over at 2 s.
      live = opened.at(-1)!;
      live.onopen!();
      live.emit("snapshot", "a.1", { messages: [], drafts: [], status: "idle", maxSeq: 1 });
      live.onerror!();
      await wait(2_500);
      expect(opened.length).toBe(count + 2);
    } finally {
      dom.window.close();
    }
  }, 20_000);

  it("polls api/state when the browser has no EventSource", async () => {
    const { dom, calls } = openPage("https://share.example.test/s/share_x/", { name: "Sam", role: "viewer" });
    try {
      await settle();
      const before = stateCalls(calls);
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      expect(stateCalls(calls)).toBeGreaterThan(before);
    } finally {
      dom.window.close();
    }
  }, 10_000);
});

function openWithState(state: Record<string, unknown>, review = false) {
  const mounts: Array<{ root: HTMLElement }> = [];
  const dom: { window: Window & typeof globalThis } = new JSDOM(renderGuestPage(review), {
    url: "https://share.example.test/s/share_x/",
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(window: Window & typeof globalThis) {
      window.matchMedia = (() => ({ matches: false })) as never;
      window.scrollTo = vi.fn() as never;
      Object.assign(window, {
        PinpointPublicReview: { mount: (config: { root: HTMLElement }) => mounts.push(config), unmount: () => {}, updateState: () => {} },
      });
      window.fetch = (async () => new Response(JSON.stringify({
        share: { title: "Shared", mode: "view", expiresAt: 0, threadId: "thr_x" },
        thread: { status: "active" },
        guest: { name: "Pat", role: "viewer", permissions: {} },
        csrfToken: "c",
        proxyToken: "p",
        messages: [],
        maxSeq: 1,
        expiresIn: "Shared until revoked",
        ...state,
      }), { status: 200, headers: { "content-type": "application/json" } })) as never;
    },
  });
  return { dom, mounts };
}

describe("guest page layout", () => {
  it("puts a guest pill and a time pill on the right of one top bar", async () => {
    const expiresAt = Date.now() + 59 * 60_000 - 1_000;
    const { dom } = openWithState({ share: { title: "Fix login", mode: "view", expiresAt, threadId: "thr_x" } });
    try {
      await settle();
      const document = dom.window.document;
      const bar = document.querySelector("header.topbar")!;
      expect(bar.querySelector("#title")!.textContent).toBe("Fix login");
      // No dot before the title. An active thread shows Working… below the last message.
      expect(document.getElementById("active-dot")).toBeNull();
      expect(bar.querySelector(".session-title")!.firstElementChild!.id).toBe("title");
      const working = document.getElementById("working")!;
      expect(working.classList.contains("on")).toBe(true);
      expect(working.textContent).toBe("Working…");
      expect(working.getAttribute("role")).toBe("status");
      expect(working.getAttribute("aria-live")).toBe("polite");
      expect(working.previousElementSibling!.id).toBe("timeline");
      expect(working.parentElement!.id).toBe("layout");
      const meta = bar.querySelector(".meta")!;
      const guestPill = meta.querySelector("#guest-pill")!;
      expect(guestPill.classList.contains("pill")).toBe(true);
      expect(guestPill.classList.contains("hidden")).toBe(false);
      expect(guestPill.querySelector("#guest-name")!.textContent).toBe("Pat");
      expect(guestPill.getAttribute("title")).toBe("You are viewing as Pat");
      const expiryPill = meta.querySelector("#expiry-pill")!;
      expect(expiryPill.classList.contains("pill")).toBe(true);
      // The time never shrinks. Only the name pill gives way on a narrow screen.
      expect(expiryPill.classList.contains("time-pill")).toBe(true);
      expect(document.querySelector("style")!.textContent).toContain(".time-pill{flex:none}");
      expect(expiryPill.querySelector("#expiry")!.textContent).toBe("59m left");
      expect(expiryPill.getAttribute("title")).toMatch(/^Ends /);
      // Each pill has a small icon that screen readers skip. No middle dot.
      for (const pill of [guestPill, expiryPill]) expect(pill.querySelector("svg[aria-hidden=true]")).not.toBeNull();
      expect(bar.textContent).not.toContain("\u00b7");
      expect(document.getElementById("meta-sep")).toBeNull();
      // The gutter is kept on both sides, so the column stays centred with a classic scrollbar.
      expect(document.querySelector("style")!.textContent).toContain("scrollbar-gutter:stable both-edges");
      // The old pill at the bottom left is gone.
      expect(document.querySelector("body > #guest-name, .guest-name:not(.meta *)")).toBeNull();
      // The guest page says nothing about secret removal. The owner's dialog does.
      expect(document.querySelector(".safety")).toBeNull();
      expect(document.body.textContent).not.toMatch(/guarantee|Secrets are removed/);
    } finally {
      dom.window.close();
    }
  });

  it("hides Working… while the thread is idle, without taking its line away", async () => {
    const { dom } = openWithState({ thread: { status: "idle" } });
    try {
      await settle();
      const document = dom.window.document;
      expect(document.getElementById("working")!.classList.contains("on")).toBe(false);
      const css = document.querySelector("style")!.textContent!;
      // Hidden by visibility, so showing or hiding it never moves the scroll position.
      expect(css).toContain(".working{width:max-content;margin:4px 0 0;color:var(--muted);font-size:13px;line-height:20px;visibility:hidden}");
      expect(css).toMatch(/prefers-reduced-motion:reduce\)\{[^@]*\.working\.on\{animation:none/);
    } finally {
      dom.window.close();
    }
  });

  it("says No end time for a share with no end", async () => {
    const { dom } = openWithState({});
    try {
      await settle();
      expect(dom.window.document.getElementById("expiry")!.textContent).toBe("No end time");
      expect(dom.window.document.getElementById("expiry-pill")!.getAttribute("title")).toBe("Shared until revoked");
    } finally {
      dom.window.close();
    }
  });

  it("hides the guest pill when the guest has no name", async () => {
    const { dom } = openWithState({ guest: null });
    try {
      await settle();
      const document = dom.window.document;
      expect(document.getElementById("guest-pill")!.classList.contains("hidden")).toBe(true);
      expect(document.getElementById("guest-pill")!.hasAttribute("title") && document.getElementById("guest-pill")!.getAttribute("title")).toBeFalsy();
      expect(document.getElementById("expiry-pill")!.classList.contains("hidden")).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it("shows Not shared cards and images that load through the share", async () => {
    const { dom } = openWithState({
      messages: [
        { id: "u1", role: "user", text: "Look", html: "<p>Look</p>", createdAt: 1, images: 2 },
        { id: "a1", role: "assistant", text: "Not shared", html: '<div class="not-shared">Not shared</div>', createdAt: 3 },
      ],
    });
    try {
      await settle();
      const document = dom.window.document;
      expect(document.querySelector("#message-a1 .not-shared")!.textContent).toBe("Not shared");
      const images = Array.from(document.querySelectorAll<HTMLImageElement>("#message-u1 .images img"));
      expect(images.map((img) => img.getAttribute("src"))).toEqual(["./api/image?m=u1&i=0", "./api/image?m=u1&i=1"]);
    } finally {
      dom.window.close();
    }
  });

  it("shows the conversation next to the preview on a review share, with one switch for narrow screens", async () => {
    const { dom, mounts } = openWithState({
      share: { title: "Review", mode: "review", previewUrl: "http://preview.example.test/", expiresAt: 0, threadId: "thr_x" },
      messages: [{ id: "a1", role: "assistant", text: "Ready", html: "<p>Ready</p>", createdAt: 1 }],
    }, true);
    try {
      await settle();
      const document = dom.window.document;
      expect(document.body.classList.contains("review")).toBe(true);
      expect(document.getElementById("shared-session")!.classList.contains("hidden")).toBe(false);
      expect(document.getElementById("pinpoint-stage")!.classList.contains("hidden")).toBe(false);
      expect(document.getElementById("message-a1")!.textContent).toContain("Ready");
      expect(mounts[0]!.root.id).toBe("pinpoint-root");
      // Both panes live in one grid. The switch picks one on narrow screens.
      expect(document.querySelector(".panes > .conversation-pane")).not.toBeNull();
      expect(document.querySelector(".panes > #pinpoint-stage")).not.toBeNull();
      expect(document.body.dataset.pane).toBe("preview");
      // The switch lives in the top bar, between the title and the pills. It has no row of its own.
      const bar = document.querySelector("header.topbar")!;
      const paneSwitch = bar.querySelector("nav.pane-switch")!;
      expect(paneSwitch).not.toBeNull();
      expect(paneSwitch.previousElementSibling!.classList.contains("session-title")).toBe(true);
      expect(paneSwitch.nextElementSibling!.classList.contains("meta")).toBe(true);
      expect(document.querySelector(".shell > .pane-switch")).toBeNull();
      expect(document.querySelectorAll(".pane-switch")).toHaveLength(1);
      // The accessible name is the visible label (label-in-name). CSS hides one span, so the
      // name is "Conversation" on wide screens and "Chat" on phones.
      const conversationButton = document.getElementById("show-conversation")!;
      expect(conversationButton.hasAttribute("aria-label")).toBe(false);
      expect(conversationButton.querySelector("[aria-hidden]")).toBeNull();
      expect(conversationButton.querySelector(".full")!.textContent).toBe("Conversation");
      expect(conversationButton.querySelector(".short")!.textContent).toBe("Chat");
      expect(document.getElementById("show-preview")!.textContent).toBe("Preview");
      expect(paneSwitch.textContent).not.toContain("\u00b7");
      const css = document.querySelector("style")!.textContent!;
      expect(css).toContain("@media(max-width:1023.98px){body.review .session-title{flex:1}body.review .pane-switch{display:inline-flex}");
      expect(css).not.toMatch(/\.pane-switch\{[^}]*border-bottom/);
      expect(css).toContain(".pane-switch .short{display:none}");
      expect(css).toContain(".pane-switch .full{display:none}.pane-switch .short{display:inline}");
      document.getElementById("show-conversation")!.click();
      expect(document.body.dataset.pane).toBe("conversation");
      expect(document.getElementById("show-conversation")!.getAttribute("aria-pressed")).toBe("true");
      expect(document.getElementById("show-preview")!.getAttribute("aria-pressed")).toBe("false");
    } finally {
      dom.window.close();
    }
  });

  it("keeps a conversation share on one pane", async () => {
    const { dom } = openWithState({});
    try {
      await settle();
      const document = dom.window.document;
      expect(document.body.classList.contains("review")).toBe(false);
      expect(document.getElementById("pinpoint-stage")!.classList.contains("hidden")).toBe(true);
    } finally {
      dom.window.close();
    }
  });

  it("floats a small Latest button over the conversation, outside the scroller", async () => {
    const { dom } = openWithState({});
    try {
      await settle();
      const document = dom.window.document;
      const button = document.getElementById("new-activity")!;
      expect(button.tagName).toBe("BUTTON");
      expect(button.getAttribute("aria-label")).toBe("Jump to latest");
      expect(button.textContent).toBe("Latest");
      expect(button.querySelector("svg[aria-hidden=true]")).not.toBeNull();
      expect(button.hasAttribute("style")).toBe(false);
      // A sibling of the scroller, so it never adds height to the conversation.
      // The composer sits below this wrapper, so the button floats above it.
      expect(button.parentElement!.classList.contains("conversation-body")).toBe(true);
      expect(button.parentElement!.parentElement!.classList.contains("conversation-pane")).toBe(true);
      expect(button.previousElementSibling!.id).toBe("conversation");
      expect(button.parentElement!.nextElementSibling!.id).toBe("composer");
      const css = document.querySelector("style")!.textContent!;
      expect(css).toContain(".conversation-body{position:relative;");
      expect(css).toMatch(/\.new-activity\{position:absolute;bottom:[^}]*left:50%;[^}]*translate:-50% 0;/);
      expect(css).not.toMatch(/\.new-activity\{[^}]*(flex:none|margin:)/);
      // Hidden until there is something new below.
      expect(button.classList.contains("hidden")).toBe(true);
      // Clicking still scrolls to the end and hides it.
      button.classList.remove("hidden");
      button.click();
      expect(button.classList.contains("hidden")).toBe(true);
    } finally {
      dom.window.close();
    }
  });
});

describe("guest page chat", () => {
  type Post = { headers: Record<string, string>; body: { text: string; clientId: string } };

  function openChat(canMessage: boolean, reply: (post: Post) => { status: number; body: unknown } = () => ({ status: 200, body: { message: {} } })) {
    const posts: Post[] = [];
    let stateCalls = 0;
    const messages: unknown[] = [
      { id: "m1", role: "user", text: "Hi", html: "<p>Hi</p>", createdAt: 1 },
      { id: "gm_a", role: "guest", name: "Ada", tone: 0, text: "<b>not html</b>\nline two", html: "", createdAt: 2 },
    ];
    const dom: { window: Window & typeof globalThis } = new JSDOM(renderGuestPage(true), {
      url: "https://share.example.test/s/share_x/",
      runScripts: "dangerously",
      pretendToBeVisual: true,
      beforeParse(window: Window & typeof globalThis) {
        window.matchMedia = (() => ({ matches: false })) as never;
        window.scrollTo = vi.fn() as never;
        Object.assign(window, { PinpointPublicReview: { mount: () => {}, unmount: () => {}, updateState: () => {} } });
        window.fetch = (async (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
          const json = (status: number, body: unknown) =>
            new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
          if (String(input).endsWith("api/message")) {
            const post = { headers: init!.headers!, body: JSON.parse(init!.body!) };
            posts.push(post);
            const result = reply(post);
            if (result.status === 200) {
              messages.push({ id: `gm_${posts.length}`, role: "guest", name: "Grace", tone: 1, text: post.body.text, html: "", createdAt: 10 + posts.length });
            }
            return json(result.status, result.body);
          }
          stateCalls += 1;
          return json(200, {
            share: { title: "Shared", mode: "review", expiresAt: 0, threadId: "thr_x" },
            thread: { status: "idle" },
            guest: { name: "Grace", role: canMessage ? "reviewer" : "viewer", permissions: {}, canMessage },
            csrfToken: "csrf-1",
            proxyToken: "p",
            messages: [...messages],
            maxSeq: 1,
            expiresIn: "1h",
          });
        }) as never;
      },
    });
    return { dom, posts, stateCalls: () => stateCalls };
  }

  it("shows a named plain-text bubble for each guest message", async () => {
    const { dom } = openChat(false);
    try {
      await settle();
      const document = dom.window.document;
      const card = document.getElementById("message-gm_a")!;
      expect(card.className).toBe("message guest t0");
      expect(card.querySelector(".name")!.textContent).toBe("Ada");
      const body = card.querySelector(".body")!;
      // Text, never markup.
      expect(body.querySelector("b")).toBeNull();
      expect(body.textContent).toBe("<b>not html</b>\nline two");
      expect(card.hasAttribute("style")).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it("shows no composer to a viewer", async () => {
    const { dom } = openChat(false);
    try {
      await settle();
      const composer = dom.window.document.getElementById("composer")!;
      expect(composer.classList.contains("hidden")).toBe(true);
    } finally {
      dom.window.close();
    }
  });

  it("sends on Enter, adds a line on Shift+Enter, and shows the new bubble", async () => {
    const { dom, posts } = openChat(true);
    try {
      await settle();
      const window = dom.window;
      const document = window.document;
      const composer = document.getElementById("composer")!;
      const text = document.getElementById("composer-text") as HTMLTextAreaElement;
      const send = document.getElementById("composer-send") as HTMLButtonElement;
      expect(composer.classList.contains("hidden")).toBe(false);
      expect(text.getAttribute("maxlength")).toBe("2000");
      expect(send.disabled).toBe(true);
      text.value = "Looks good";
      text.dispatchEvent(new window.Event("input", { bubbles: true }));
      expect(send.disabled).toBe(false);
      const shift = new window.KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
      text.dispatchEvent(shift);
      expect(shift.defaultPrevented).toBe(false);
      expect(posts).toHaveLength(0);
      const enter = new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      text.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(true);
      await settle();
      expect(posts).toHaveLength(1);
      expect(posts[0]!.headers["x-share-csrf"]).toBe("csrf-1");
      expect(posts[0]!.headers["content-type"]).toBe("application/json");
      // The page sends only text and an id. The server sets the name.
      expect(Object.keys(posts[0]!.body).sort()).toEqual(["clientId", "text"]);
      expect(posts[0]!.body.text).toBe("Looks good");
      expect(posts[0]!.body.clientId).toMatch(/^[0-9a-f]{24}$/);
      expect(text.value).toBe("");
      await settle();
      const mine = document.getElementById("message-gm_1")!;
      expect(mine.querySelector(".name")!.textContent).toBe("Grace");
      expect(mine.classList.contains("t1")).toBe(true);
      expect(document.querySelectorAll("[style]")).toHaveLength(0);
    } finally {
      dom.window.close();
    }
  });

  it("keeps the text and the same id after a failed send, and shows the error", async () => {
    let fail = true;
    const { dom, posts } = openChat(true, () => (fail ? { status: 429, body: { error: "Too many messages. Try again in a minute." } } : { status: 200, body: {} }));
    try {
      await settle();
      const window = dom.window;
      const document = window.document;
      const text = document.getElementById("composer-text") as HTMLTextAreaElement;
      const form = document.getElementById("composer") as HTMLFormElement;
      text.value = "Retry me";
      text.dispatchEvent(new window.Event("input", { bubbles: true }));
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await settle();
      const error = document.getElementById("composer-error")!;
      expect(error.classList.contains("hidden")).toBe(false);
      expect(error.textContent).toBe("Too many messages. Try again in a minute.");
      expect(text.value).toBe("Retry me");
      fail = false;
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await settle();
      expect(posts).toHaveLength(2);
      expect(posts[1]!.body.clientId).toBe(posts[0]!.body.clientId);
      expect(text.value).toBe("");
    } finally {
      dom.window.close();
    }
  });

  it("redraws when only a guest message is new", async () => {
    const { dom, posts } = openChat(true);
    try {
      await settle();
      const window = dom.window;
      const document = window.document;
      const text = document.getElementById("composer-text") as HTMLTextAreaElement;
      text.value = "First";
      text.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await settle();
      await settle();
      // maxSeq stayed 1, but the bubble still shows.
      expect(posts).toHaveLength(1);
      expect(document.getElementById("message-gm_1")).not.toBeNull();
    } finally {
      dom.window.close();
    }
  });
});
