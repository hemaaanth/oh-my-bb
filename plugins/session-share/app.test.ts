// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { createElement } from "react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { CapturedPluginApp, RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShareStatus } from "./contract";
import { rpcContract } from "./contract";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function makeShare(overrides: Partial<ShareStatus> = {}): ShareStatus {
  return {
    id: "share-1", threadId: "thread-1", title: "Shared review", mode: "view", tunnelMode: "custom",
    publicUrl: "https://share.example.test/session", localUrl: "http://127.0.0.1:3000",
    previewUrl: null, ready: true, startedAt: Date.now(), expiresAt: null, ...overrides,
  };
}
const configuration = { share: null, unavailableReason: null, pinpointTargetUrl: null };
async function advance(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
async function openSharing(app: CapturedPluginApp, threadId = "thread-1") {
  const action = app.threadActions.find(({ id }) => id === "session-share")!;
  const item = action.item({ thread: { id: threadId } } as Parameters<typeof action.item>[0])!;
  await act(async () => { await item.run({ requestRename: () => {} }); await vi.advanceTimersByTimeAsync(0); });
}
async function mount(rpc: RenderSlotOptions["rpc"], extra: Omit<RenderSlotOptions, "rpc"> = {}) {
  const app = await loadPluginApp(() => import("./app"));
  const slot = renderSlot(app.appOverlays[0]!, {}, { ...extra, rpc });
  return { app, slot };
}

// The SDK installs its test runtime before evaluating each deferred plugin entry.
describe("Session Share modal", () => {
  it("does not read share data or probe Pinpoint while closed", async () => {
    const { slot } = await mount({});
    await advance(300_000);
    expect(slot.inspection.rpcCalls).toEqual([]);
    expect(slot.queryByRole("dialog")).toBeNull();
  });

  it("waits for settings and defaults to the active thread's Pinpoint review", async () => {
    const settings = Promise.withResolvers<typeof configuration>();
    let share: ShareStatus | null = null;
    let pending: { expiresAt: number; error: string | null } | null = null;
    // A public start returns at once: the owner's OK comes later, in the composer.
    const start = vi.fn(() => ({ share: null, pending: pending = { expiresAt: Date.now() + 300_000, error: null } }));
    const cancelStart = vi.fn(() => { pending = null; return { cancelled: true }; });
    const status = () => share || pending ? { ...configuration, share, pending } : settings.promise;
    const { app, slot } = await mount({ status, reviewTarget: () => ({ url: "https://app.example.test/" }), start, cancelStart, guests: () => ({ guests: [] }) });
    await openSharing(app);
    expect(slot.queryByRole("button", { name: "Start sharing" })).toBeNull();
    settings.resolve(configuration);
    await advance();
    expect(slot.getByRole("button", { name: "Pinpoint review" }).getAttribute("aria-pressed")).toBe("true");
    expect(slot.getByText(/You approve the share in the thread composer/)).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Start sharing" }));
    await advance();
    expect(start.mock.calls).toHaveLength(1);
    expect(slot.inspection.rpcCalls.find(call => call.method === "start")?.input).toMatchObject({ threadId: "thread-1", mode: "review" });
    // The confirm is in the composer, which the dialog covers, so the dialog steps aside.
    expect(slot.queryByRole("dialog")).toBeNull();

    // Opened again, the dialog shows the wait, with Cancel.
    await openSharing(app);
    expect(slot.getByText("Waiting for your OK")).toBeTruthy();
    expect(slot.getByText(/Nothing opens until you do/)).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
    await advance();
    expect(cancelStart).toHaveBeenCalledTimes(1);
    expect(slot.queryByText("Waiting for your OK")).toBeNull();
    expect(slot.getByRole("button", { name: "Start sharing" })).toBeTruthy();

    // After an approve, the share is there.
    fireEvent.keyDown(slot.getByRole("dialog"), { key: "Escape" });
    await advance();
    expect(slot.queryByRole("dialog")).toBeNull();
    share = makeShare({ mode: "review" });
    await openSharing(app);
    expect(slot.getByRole("textbox", { name: "Guest name" })).toBeTruthy();
  });

  it("keeps conversation sharing usable without Pinpoint", async () => {
    let share: ShareStatus | null = null;
    const { app, slot } = await mount({
      status: () => ({ ...configuration, share }),
      reviewTarget: () => { throw new Error("Plugin not installed"); },
      start: () => ({ share: share = makeShare() }),
      guests: () => ({ guests: [] }),
    });
    await openSharing(app);
    expect(slot.getByRole("button", { name: "Conversation" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(slot.getByRole("button", { name: "Start sharing" }));
    await advance();
    expect(slot.inspection.rpcCalls.find(call => call.method === "start")?.input).toMatchObject({ mode: "view" });
    expect(slot.getByRole("textbox", { name: "Guest name" })).toBeTruthy();
  });

  it("offers no detail level, notes that secret removal is not a guarantee, and shows no level in the status", async () => {
    let share: ShareStatus | null = null;
    const { app, slot } = await mount({
      status: () => ({ ...configuration, share }),
      reviewTarget: () => ({ url: null }),
      start: (input) => {
        rpcContract.start.input.parse(input);
        return { share: share = makeShare() };
      },
      guests: () => ({ guests: [] }),
    });
    await openSharing(app);
    for (const name of ["Messages", "Tools", "Changes"]) expect(slot.queryByRole("button", { name })).toBeNull();
    expect(slot.queryByText("Detail")).toBeNull();
    expect(slot.getByText("Guests see messages only. Secrets are removed automatically, but this is not a guarantee.")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Start sharing" }));
    await advance();
    const input = slot.inspection.rpcCalls.find(call => call.method === "start")?.input as Record<string, unknown>;
    expect(input).toMatchObject({ mode: "view" });
    expect(input).not.toHaveProperty("detailLevel");
    const status = slot.getByText(/^View · /);
    expect(status.textContent).not.toMatch(/Messages|Tools|Changes/);
    expect(status.textContent!.split(" · ")).toHaveLength(2);
  });

  it("blocks sharing and links the setup guide when the custom hostname or token is missing", async () => {
    const unavailableReason = "Sharing needs a custom tunnel hostname and a Cloudflare tunnel token.";
    const { app, slot } = await mount({ status: () => ({ ...configuration, unavailableReason }), reviewTarget: () => ({ url: null }) });
    await openSharing(app);
    expect(slot.getByRole("button", { name: "Start sharing" }).hasAttribute("disabled")).toBe(true);
    expect(slot.getByText(/Sharing is not available\. Sharing needs a custom tunnel hostname and a Cloudflare tunnel token/)).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Open setup guide" }));
    expect(slot.inspection.navigateCalls).toContainEqual(expect.objectContaining({ method: "toPluginPanel", path: "setup" }));
    expect(slot.inspection.rpcCalls.some(call => call.method === "start")).toBe(false);
  });

  it("preserves an explicit conversation choice while Pinpoint finishes loading", async () => {
    const target = Promise.withResolvers<{ url: string | null }>();
    let share: ShareStatus | null = null;
    const { app, slot } = await mount({ status: () => ({ ...configuration, share }), reviewTarget: () => target.promise, start: () => ({ share: share = makeShare() }), guests: () => ({ guests: [] }) });
    await openSharing(app);
    fireEvent.click(slot.getByRole("button", { name: "Conversation" }));
    expect(slot.getByRole("button", { name: "Start sharing" }).hasAttribute("disabled")).toBe(false);
    fireEvent.click(slot.getByRole("button", { name: "Start sharing" }));
    await advance();
    target.resolve({ url: "https://app.example.test/" });
    await advance();
    expect(slot.getByRole("textbox", { name: "Guest name" })).toBeTruthy();
    expect(slot.inspection.rpcCalls.find(call => call.method === "start")?.input).toMatchObject({ mode: "view" });
  });

  it("shows only the chosen thread's share", async () => {
    const share = makeShare({ mode: "view" });
    const { app, slot } = await mount({ status: input => ({ ...configuration, share: rpcContract.status.input.parse(input).threadId === "thread-1" ? share : makeShare({ mode: "review" }) }) }, { context: { threadId: "thread-2" } });
    await openSharing(app);
    expect(slot.queryByText(/^Review · /)).toBeNull();
    expect(slot.getByText(/^View · /)).toBeTruthy();
    expect(slot.getByRole("textbox", { name: "Guest name" })).toBeTruthy();
    expect(slot.inspection.rpcCalls.some(call => call.method === "reviewTarget")).toBe(false);
  });

  it("never shows the bare share link; offers invites only once ready", async () => {
    let share = makeShare({ ready: false });
    const { app, slot } = await mount({ status: () => ({ ...configuration, share }), guests: () => ({ guests: [] }) });
    await openSharing(app);
    expect(slot.queryByText(share.publicUrl)).toBeNull();
    expect(slot.queryByRole("button", { name: /copy/i })).toBeNull();
    expect(slot.queryByRole("textbox", { name: "Guest name" })).toBeNull();
    expect(slot.getByText(/Checking that the link answers/)).toBeTruthy();
    share = makeShare({ ready: true });
    await slot.behavior.emitRealtime("session-share", { threadId: "thread-1" });
    await advance();
    expect(slot.getByRole("textbox", { name: "Guest name" })).toBeTruthy();
    expect(slot.queryByText(share.publicUrl)).toBeNull();
    expect(slot.queryByText("Public link")).toBeNull();
    expect(slot.queryByRole("button", { name: "Open viewer" })).toBeNull();
    expect(slot.queryByRole("button", { name: /copy/i })).toBeNull();
  });

  it("retains a newly started share when an earlier status request returns stale data", async () => {
    const stale = Promise.withResolvers<typeof configuration>();
    const started = Promise.withResolvers<{ share: ShareStatus }>();
    let reads = 0;
    const { app, slot } = await mount({ status: () => ++reads === 1 ? configuration : stale.promise, reviewTarget: () => ({ url: null }), start: () => started.promise, guests: () => ({ guests: [] }) });
    await openSharing(app);
    await slot.behavior.emitRealtime("session-share", { threadId: "thread-1" });
    const button = slot.getByRole("button", { name: "Start sharing" });
    fireEvent.click(button);
    fireEvent.click(button);
    started.resolve({ share: makeShare() });
    await advance();
    stale.resolve(configuration);
    await advance();
    expect(slot.getByRole("textbox", { name: "Guest name" })).toBeTruthy();
    expect(slot.queryByRole("button", { name: "Start sharing" })).toBeNull();
    expect(slot.inspection.rpcCalls.filter(call => call.method === "start")).toHaveLength(1);
  });

  it("confirms and revokes the captured share, never its replacement", async () => {
    let share = makeShare({ title: "Original session" });
    const revoke = vi.fn(() => ({ stopped: true }));
    const { app, slot } = await mount({ status: () => ({ ...configuration, share }), revoke });
    await openSharing(app);
    fireEvent.click(slot.getByRole("button", { name: "Revoke" }));
    await advance();
    expect(document.activeElement?.textContent).toBe("Cancel");
    share = makeShare({ id: "replacement", title: "Replacement session", mode: "review" });
    await slot.behavior.emitRealtime("session-share", { threadId: "thread-1" });
    await advance();
    expect(slot.getByRole("alertdialog").textContent).toContain("Original session");
    expect(slot.getByRole("alertdialog").textContent).not.toContain("Replacement session");
    fireEvent.click(slot.getByRole("alertdialog").querySelectorAll("button")[1]!);
    await advance();
    expect(revoke).toHaveBeenCalledWith({ shareId: "share-1" });
    expect(slot.getByText(/^Review · /)).toBeTruthy();
  });

  it("adds a named guest and shows the guest's link once", async () => {
    let guests: Array<{ id: string; name: string; role: "viewer" | "reviewer"; createdAt: number; redeemedAt: number | null }> = [];
    const addGuest = vi.fn((input: unknown) => {
      const { name, role } = rpcContract.addGuest.input.parse(input);
      const guest = { id: "guest-1", name, role, createdAt: 1, redeemedAt: null };
      guests = [guest];
      return { guest, link: "https://share.example.test/session#invite=SECRET-LINK" };
    });
    const { app, slot } = await mount({
      status: () => ({ ...configuration, share: makeShare({ mode: "review" }) }),
      guests: () => ({ guests }),
      addGuest,
    });
    await openSharing(app);
    fireEvent.change(slot.getByRole("textbox", { name: "Guest name" }), { target: { value: "  Sam  " } });
    fireEvent.click(slot.getByRole("button", { name: "Reviewer" }));
    fireEvent.click(slot.getByRole("button", { name: "Add" }));
    await advance();
    expect(addGuest).toHaveBeenCalledWith({ shareId: "share-1", name: "Sam", role: "reviewer" });
    expect(slot.getByText("https://share.example.test/session#invite=SECRET-LINK")).toBeTruthy();
    expect(slot.getByText(/shown once and works for one person once/)).toBeTruthy();
    expect(slot.getByText("Sam")).toBeTruthy();
    expect(slot.getByText(/Link not used/)).toBeTruthy();
  });

  it("removes one guest", async () => {
    let guests = [
      { id: "guest-aaaaaa11", name: "Sam", role: "reviewer" as const, createdAt: 1, redeemedAt: 2 },
      { id: "guest-bbbbbb22", name: "Ana", role: "viewer" as const, createdAt: 1, redeemedAt: 2 },
    ];
    const removeGuest = vi.fn((input: unknown) => {
      const { guestId } = rpcContract.removeGuest.input.parse(input);
      guests = guests.filter(guest => guest.id !== guestId);
      return { removed: true };
    });
    const { app, slot } = await mount({
      status: () => ({ ...configuration, share: makeShare({ mode: "review" }) }),
      guests: () => ({ guests }),
      removeGuest,
    });
    await openSharing(app);
    fireEvent.click(slot.getByRole("button", { name: "Remove Sam" }));
    await advance();
    expect(removeGuest).toHaveBeenCalledWith({ shareId: "share-1", guestId: "guest-aaaaaa11" });
    expect(slot.queryByText("Sam")).toBeNull();
    expect(slot.getByText("Ana")).toBeTruthy();
  });

  it("keeps a guest's link that was added while another guest's removal ran", async () => {
    let guests: Array<{ id: string; name: string; role: "viewer"; createdAt: number; redeemedAt: number | null }> = [];
    const addGuest = vi.fn((input: unknown) => {
      const { name } = rpcContract.addGuest.input.parse(input);
      const guest = { id: `guest-${name}`, name, role: "viewer" as const, createdAt: 1, redeemedAt: null };
      guests = [...guests, guest];
      return { guest, link: `https://share.example.test/session#invite=${name}-LINK` };
    });
    const removal = Promise.withResolvers<void>();
    const removeGuest = vi.fn(async (input: unknown) => {
      const { guestId } = rpcContract.removeGuest.input.parse(input);
      await removal.promise;
      guests = guests.filter(guest => guest.id !== guestId);
      return { removed: true };
    });
    const { app, slot } = await mount({
      status: () => ({ ...configuration, share: makeShare() }),
      guests: () => ({ guests }),
      addGuest,
      removeGuest,
    });
    await openSharing(app);
    const addNamed = async (name: string) => {
      fireEvent.change(slot.getByRole("textbox", { name: "Guest name" }), { target: { value: name } });
      fireEvent.click(slot.getByRole("button", { name: "Add" }));
      await advance();
    };
    await addNamed("Ana");
    fireEvent.click(slot.getByRole("button", { name: "Remove Ana" }));
    await advance();
    await addNamed("Ben");
    expect(slot.getByText("https://share.example.test/session#invite=Ben-LINK")).toBeTruthy();
    removal.resolve();
    await advance();
    expect(removeGuest).toHaveBeenCalledWith({ shareId: "share-1", guestId: "guest-Ana" });
    expect(slot.getByText("https://share.example.test/session#invite=Ben-LINK")).toBeTruthy();
  });

  it("keeps a new guest's link when another guest with the same name is removed", async () => {
    let guests: Array<{ id: string; name: string; role: "viewer"; createdAt: number; redeemedAt: number | null }> = [{ id: "guest-old", name: "Sam", role: "viewer", createdAt: 1, redeemedAt: 2 }];
    const addGuest = vi.fn(() => {
      const guest = { id: "guest-new", name: "Sam", role: "viewer" as const, createdAt: 3, redeemedAt: null };
      guests = [...guests, guest];
      return { guest, link: "https://share.example.test/session#invite=NEW-LINK" };
    });
    const removeGuest = vi.fn((input: unknown) => {
      const { guestId } = rpcContract.removeGuest.input.parse(input);
      guests = guests.filter(guest => guest.id !== guestId);
      return { removed: true };
    });
    const { app, slot } = await mount({
      status: () => ({ ...configuration, share: makeShare() }),
      guests: () => ({ guests }),
      addGuest,
      removeGuest,
    });
    await openSharing(app);
    fireEvent.change(slot.getByRole("textbox", { name: "Guest name" }), { target: { value: "Sam" } });
    fireEvent.click(slot.getByRole("button", { name: "Add" }));
    await advance();
    fireEvent.click(slot.getAllByRole("button", { name: "Remove Sam" })[0]!);
    await advance();
    expect(removeGuest).toHaveBeenCalledWith({ shareId: "share-1", guestId: "guest-old" });
    expect(slot.getByText("https://share.example.test/session#invite=NEW-LINK")).toBeTruthy();
  });

  it("offers only the viewer role on a conversation share", async () => {
    const addGuest = vi.fn(() => ({ guest: { id: "guest-1", name: "Ana", role: "viewer" as const, createdAt: 1, redeemedAt: null }, link: "https://share.example.test/session#invite=X" }));
    const { app, slot } = await mount({ status: () => ({ ...configuration, share: makeShare() }), guests: () => ({ guests: [] }), addGuest });
    await openSharing(app);
    expect(slot.queryByRole("button", { name: "Reviewer" })).toBeNull();
    fireEvent.change(slot.getByRole("textbox", { name: "Guest name" }), { target: { value: "Ana" } });
    fireEvent.click(slot.getByRole("button", { name: "Add" }));
    await advance();
    expect(addGuest).toHaveBeenCalledWith({ shareId: "share-1", name: "Ana", role: "viewer" });
  });

  it.each([true, false])("returns focus after the menu unmounts (linked trigger: %s)", async linked => {
    const { app, slot } = await mount({ status: () => configuration, reviewTarget: () => ({ url: null }) });
    const action = app.threadActions[0]!;
    const item = action.item({ thread: { id: "thread-1" } } as Parameters<typeof action.item>[0])!;
    const menu = render(createElement(DropdownMenu.Root, null,
      createElement(DropdownMenu.Trigger, linked ? null : { id: "" }, "Thread menu"),
      createElement(DropdownMenu.Portal, null, createElement(DropdownMenu.Content, null,
        createElement(DropdownMenu.Item, { onSelect: () => { void item.run({ requestRename: () => {} }); } }, "Session Share")))));
    const trigger = menu.getByRole("button", { name: "Thread menu" });
    if (linked) { trigger.focus(); fireEvent.keyDown(trigger, { key: "Enter" }); }
    else fireEvent(trigger, new MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
    await advance();
    fireEvent.click(menu.getByRole("menuitem", { name: "Session Share" }));
    await advance();
    fireEvent.click(slot.getByRole("button", { name: "Done" }));
    await advance();
    expect(document.activeElement).toBe(trigger);
  });

  it("updates stored sessions from another thread's share signal", async () => {
    const app = await loadPluginApp(() => import("./app"));
    let shares: ShareStatus[] = [];
    const slot = renderSlot(app.settingsSections.find(({ id }) => id === "more")!, {}, { rpc: { list: () => ({ shares }) } });
    await advance();
    fireEvent.click(slot.getByText("Shared sessions").closest("summary")!);
    shares = [makeShare({ title: "Another session" })];
    await slot.behavior.emitRealtime("session-share", { threadId: "thread-2" });
    await advance();
    expect(slot.getByText("Another session")).toBeTruthy();
    expect(slot.getByText(/Personal invite links/)).toBeTruthy();
  });

  it("renders sidebar row badge and context card row that opens Session Share", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const meta = app.threadRowMetadata.find(({ id }) => id === "share")!;
    const cardRow = app.threadContextCardRows.find(({ id }) => id === "share")!;
    expect(cardRow.group).toBe("5_lifecycle");

    const emptyBadge = renderSlot({ component: meta.component }, { thread: { id: "thread-none" } as never, data: {} });
    expect(emptyBadge.container.textContent).toBe("");

    const activeBadge = renderSlot(
      { component: meta.component },
      { thread: { id: "thread-1" } as never, data: { "thread-1": makeShare({ ready: true }) } },
    );
    expect(activeBadge.container.textContent).toContain("Shared");

    const emptyCard = renderSlot(cardRow, { threadId: "thread-none", projectId: "proj-1", environment: null }, { rpc: { share: () => ({ share: null }) } });
    await advance();
    expect(emptyCard.container.textContent).toBe("");

    const events: string[] = [];
    const onOpen = (event: Event) => events.push((event as CustomEvent<{ threadId: string }>).detail.threadId);
    window.addEventListener("session-share:open", onOpen);
    try {
      const activeCard = renderSlot(
        cardRow,
        { threadId: "thread-1", projectId: "proj-1", environment: null },
        { rpc: { share: () => ({ share: makeShare({ ready: true, mode: "review" }) }) } },
      );
      await advance();
      expect(activeCard.container.textContent).toContain("Pinpoint review");
      fireEvent.click(activeCard.getByRole("button", { name: /Session share/ }));
      expect(events).toEqual(["thread-1"]);
    } finally {
      window.removeEventListener("session-share:open", onOpen);
    }
  });

  it("asks the owner to approve or deny every start", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const confirm = app.pendingInteractions.find(({ id }) => id === "public-share-confirm")!;
    const answers: unknown[] = [];
    const props = () => ({
      interaction: { id: "i-1", threadId: "thread-1", title: "Open a public share link", payload: {}, createdAt: 0, expiresAt: 300_000 },
      submit: async (value: unknown) => { answers.push(value); },
      cancel: async () => {},
    });
    const denied = renderSlot(confirm, props() as never);
    fireEvent.click(denied.getByRole("button", { name: "Deny" }));
    await advance();
    denied.unmount();
    const custom = renderSlot(confirm, props() as never);
    expect(custom.getByText(/your Cloudflare custom hostname/)).toBeTruthy();
    fireEvent.click(custom.getByRole("button", { name: "Approve" }));
    await advance();
    expect(answers).toEqual([{ approve: false }, { approve: true }]);
  });

  it("registers the setup guide as a hidden page", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const panel = app.navPanels.find(({ id }) => id === "setup")! as { path: string; experimental_hideFromNavigation?: boolean };
    expect(panel.path).toBe("setup");
    expect(panel.experimental_hideFromNavigation).toBe(true);
  });

  it("shows a reviewer message row's full text from the store, and a plain note once it is gone", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const row = app.timelineRenderers.find(({ kind }) => kind === "session-share/guest-message")!;
    expect(app.pendingInteractions.some(({ id }) => id === "guest-message")).toBe(true);
    const asked: unknown[] = [];
    const text = "Line one\nLine two <b>not bold</b>";
    const rpc = {
      chatMessage: (input: unknown) => {
        asked.push(input);
        return { message: (input as { messageId: string }).messageId === "gm_live" ? { name: "Ada", text, tone: 1 } : null };
      },
    };
    const live = renderSlot(row, { payload: { messageId: "gm_live" } } as never, { rpc });
    await advance();
    const body = live.container.querySelector("p")!;
    expect(body.textContent).toBe(text);
    expect(body.querySelector("b")).toBeNull();
    live.unmount();
    const gone = renderSlot(row, { payload: { messageId: "gm_gone" } } as never, { rpc });
    await advance();
    expect(gone.container.textContent).toBe("Removed when the share ended.");
    expect(asked).toEqual([{ messageId: "gm_live" }, { messageId: "gm_gone" }]);
  });
});
