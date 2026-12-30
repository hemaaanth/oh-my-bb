import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  capMap,
  CHAT_RATE_LIMIT,
  createGuestServer,
  formatExpiryLabel,
  GuestAccessEndedError,
  hashSecret,
  MAX_STREAMS_PER_GUEST,
  STREAM_MAX_FRAME_BYTES,
  type GuestChatInput,
  type GuestMessage,
  type GuestServerHandle,
  type GuestShareRegistration,
} from "./guest-server.js";
import { HEALTH_PATH, type ShareStatus } from "./contract.js";
import { checkPublicUrl } from "./tunnel.js";
import Database from "better-sqlite3";
import { SHARE_MIGRATIONS, createShareStore } from "./share-store.js";
import { PREVIEW_ERROR_HEADERS, PREVIEW_SANDBOX, preparedPreviewSchema } from "./preview-contract.js";
import { createFollower, type FollowedEvent, type FollowerChange } from "./follower.js";

const tunnelHost = "guest-test.example.com";

const handles: GuestServerHandle[] = [];
const guestStateSchema = z.object({
  messages: z.array(z.object({ text: z.string() })),
  csrfToken: z.string(),
  proxyToken: z.string().nullable(),
});

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
});

function shareStatus(
  id: string,
  mode: "view" | "review",
): ShareStatus {
  const now = Date.now();
  return {
    id,
    threadId: `thr_${id}`,
    title: `Shared ${id}`,
    mode,
    tunnelMode: "custom",
    publicUrl: `https://${tunnelHost}/s/${id}/`,
    localUrl: `http://127.0.0.1/s/${id}/`,
    previewUrl: mode === "review" ? "http://127.0.0.1:3000/" : null,
    ready: true,
    startedAt: now,
    expiresAt: now + 60_000,
  };
}

function testDatabase() {
  const database = new Database(":memory:");
  for (const migration of SHARE_MIGRATIONS) database.exec(migration);
  return database;
}

function testStore() {
  return createShareStore(testDatabase());
}

function registration(
  status: ShareStatus,
  feedback = vi.fn(async () => undefined),
): GuestShareRegistration {
  const { localUrl: _localUrl, ...publicShare } = status;
  return {
    id: status.id,
    wayIn: status.tunnelMode,
    expiresAt: status.expiresAt,
    reviewEnabled: status.mode === "review",
    previewUrl: status.previewUrl,
    publicHost: () => tunnelHost,
    getState: async () => ({
      share: publicShare,
      thread: { status: "idle" },
      messages: [
        {
          id: `message-${status.id}`,
          role: "assistant",
          text: status.title,
          html: `<p>${status.title}</p>`,
          createdAt: 1,
        },
      ],
      maxSeq: 1,
      pinpointRows: [],
      navigation:
        status.previewUrl === null
          ? null
          : { url: status.previewUrl, revision: 0 },
      proxyError: null,
    }),
    submitFeedback: feedback,
  };
}

function shareUrl(server: GuestServerHandle, shareId: string): string {
  return `${server.localUrl}/s/${shareId}/`;
}

let guestCount = 0;

function addGuest(store: ReturnType<typeof testStore>, shareId: string, role: "viewer" | "reviewer") {
  guestCount += 1;
  const secret = `${shareId}-${role}-${guestCount}-secret-value-0123456789abcdef`;
  const id = `guest-${role}-${guestCount}-${shareId.replace(/_/g, "-")}`;
  store.addGuest({ id, shareId, name: `Pat ${role}`, role, createdAt: 1, redeemedAt: null, inviteHash: hashSecret(secret) });
  return { id, secret };
}

async function redeem(server: GuestServerHandle, shareId: string, invite: string) {
  return fetch(`${shareUrl(server, shareId)}api/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.localUrl },
    body: JSON.stringify({ invite }),
  });
}

/** Adds a guest with the given role and redeems its invite. Returns the session cookie. */
async function signIn(
  server: GuestServerHandle,
  store: ReturnType<typeof testStore>,
  shareId: string,
  role: "viewer" | "reviewer" = "reviewer",
): Promise<string> {
  const guest = addGuest(store, shareId, role);
  const response = await redeem(server, shareId, guest.secret);
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")!.split(";", 1)[0]!;
}

describe("guest server", () => {
  it("isolates concurrent shares by unguessable path, invite, and cookie", async () => {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const first = shareStatus("share_first", "view");
    const second = shareStatus("share_second", "view");
    await server.addShare(registration(first));
    await server.addShare(registration(second));

    const firstPage = await fetch(shareUrl(server, first.id));
    expect(firstPage.status).toBe(200);
    expect(firstPage.headers.get("content-security-policy")).toMatch(
      /script-src 'self' 'sha256-[^']+'/,
    );
    expect(firstPage.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    const pageHead = await fetch(shareUrl(server, first.id), { method: "HEAD" });
    expect(pageHead.status).toBe(200);
    expect(pageHead.headers.get("content-type")).toContain("text/html");
    expect(Number(pageHead.headers.get("content-length"))).toBeGreaterThan(0);
    expect(await pageHead.text()).toBe("");
    const favicon = await fetch(`${server.localUrl}/favicon-32x32-dark.png`);
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get("content-type")).toBe("image/png");
    const landing = await fetch(`${server.localUrl}/`);
    expect(landing.status).toBe(200);
    expect(await landing.text()).toContain("AI chat session sharing");
    const secondGuest = addGuest(store, second.id, "viewer");
    expect((await redeem(server, first.id, secondGuest.secret)).status).toBe(401);

    const firstCookie = await signIn(server, store, first.id, "viewer");
    const firstState = await fetch(`${shareUrl(server, first.id)}api/state`, {
      headers: { cookie: firstCookie },
    });
    expect(firstState.status).toBe(200);
    const firstStateBody = guestStateSchema.parse(await firstState.json());
    expect(firstStateBody.messages[0]?.text).toBe("Shared share_first");

    expect(
      (
        await fetch(`${shareUrl(server, second.id)}api/state`, {
          headers: { cookie: firstCookie },
        })
      ).status,
    ).toBe(401);

    expect((await redeem(server, second.id, secondGuest.secret)).status).toBe(200);
    server.removeShare(first.id);
    const unavailable = await fetch(shareUrl(server, first.id));
    expect(unavailable.status).toBe(404);
    expect(unavailable.headers.get("content-type")).toContain("text/html");
    const unavailableHead = await fetch(shareUrl(server, first.id), {
      method: "HEAD",
    });
    expect(unavailableHead.status).toBe(404);
    expect(unavailableHead.headers.get("content-type")).toContain("text/html");
    expect((await fetch(shareUrl(server, second.id))).status).toBe(200);
  });

  it("serves a full unavailable page for an expired share", async () => {
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
    handles.push(server);
    const expired = shareStatus("share_expired", "view");
    expired.expiresAt = Date.now() - 1;
    await server.addShare(registration(expired));

    const response = await fetch(shareUrl(server, expired.id));
    expect(response.status).toBe(410);
    expect(response.headers.get("content-type")).toContain("text/html");
  });

  it("formats expiry as a compact relative duration", () => {
    const now = Date.now();
    expect(formatExpiryLabel(now + 48 * 60_000, now)).toBe(
      "Session expires in 48 min",
    );
    expect(formatExpiryLabel(now + 90 * 60_000, now)).toBe(
      "Session expires in 1.5 hr",
    );
    expect(formatExpiryLabel(null, now)).toBe("Shared until revoked");
  });

  it("keeps guest sessions after a viewer restart", async () => {
    const store = testStore();
    const firstServer = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(firstServer);
    const status = shareStatus("share_persisted", "view");
    status.expiresAt = null;
    await firstServer.addShare(registration(status));
    const cookie = await signIn(firstServer, store, status.id, "viewer");
    await firstServer.close();
    handles.splice(handles.indexOf(firstServer), 1);

    const restoredServer = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(restoredServer);
    await restoredServer.addShare(registration(status));

    // The guest who was signed in before the restart is still signed in.
    const state = await fetch(`${shareUrl(restoredServer, status.id)}api/state`, { headers: { cookie } });
    expect(state.status).toBe(200);
  });

  describe("invites", () => {
    it("refuses unreadable, non-JSON and rate-limited redeems", async () => {
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
      handles.push(server);
      const status = shareStatus("share_redeem_flood", "review");
      await server.addShare(registration(status));
      const unreadable = await fetch(`${shareUrl(server, status.id)}api/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: server.localUrl },
        body: "{not json",
      });
      expect(unreadable.status).toBe(400);
      const notJson = await fetch(`${shareUrl(server, status.id)}api/redeem`, {
        method: "POST",
        headers: { "content-type": "text/plain", origin: server.localUrl },
        body: "invite",
      });
      expect(notJson.status).toBe(415);
      const statuses = [];
      for (let index = 0; index < 30; index += 1) {
        statuses.push((await redeem(server, status.id, `wrong-invite-secret-${index}-0123456789abcdef`)).status);
      }
      expect(statuses).toContain(401);
      expect(statuses.filter((code) => code === 429).length).toBeGreaterThan(5);
    });

    it("reserves the attempt budget before concurrent redeems", async () => {
      const store = testStore();
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const status = shareStatus("share_attempts", "view");
      await server.addShare(registration(status));
      const guest = addGuest(store, status.id, "viewer");
      const responses = await Promise.all(Array.from({ length: 13 }, (_, index) =>
        redeem(server, status.id, `wrong-invite-secret-${index}-0123456789abcdef`)));
      expect(responses.filter((response) => response.status === 401)).toHaveLength(12);
      expect(responses.filter((response) => response.status === 429)).toHaveLength(1);
      expect((await redeem(server, status.id, guest.secret)).status).toBe(429);
    });

    it("serves the page shell without spending the invite, then redeems it once", async () => {
      const store = testStore();
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const status = shareStatus("share_invite", "review");
      await server.addShare(registration(status));
      const guest = addGuest(store, status.id, "reviewer");

      // Opening the link is a plain GET. The secret is in the fragment, so the server never sees it.
      const page = await fetch(shareUrl(server, status.id));
      expect(page.status).toBe(200);
      expect(page.headers.get("set-cookie")).toBeNull();
      expect(store.listGuests(status.id)[0]!.redeemedAt).toBeNull();

      const noSession = await fetch(`${shareUrl(server, status.id)}api/state`);
      expect(noSession.status).toBe(401);
      expect(await noSession.json()).toEqual({ error: "Open your personal invite link." });

      const first = await redeem(server, status.id, guest.secret);
      expect(first.status).toBe(200);
      const setCookie = first.headers.get("set-cookie")!;
      expect(setCookie).toContain(`Path=/s/${status.id}/`);
      expect(setCookie).toMatch(/HttpOnly; Secure; SameSite=Strict/);
      expect(store.listGuests(status.id)[0]!.redeemedAt).not.toBeNull();

      const second = await redeem(server, status.id, guest.secret);
      expect(second.status).toBe(401);
      expect(second.headers.get("set-cookie")).toBeNull();
      expect((await redeem(server, status.id, "not-a-real-invite")).status).toBe(401);

      const cookie = setCookie.split(";", 1)[0]!;
      const state = await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } });
      expect(state.status).toBe(200);
      expect(await state.json()).toMatchObject({
        guest: { name: "Pat reviewer", role: "reviewer", permissions: { capture: true, reply: true, delete: true } },
      });
      // The old access-code route is gone.
      expect((await fetch(`${shareUrl(server, status.id)}api/unlock`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: server.localUrl },
        body: JSON.stringify({ accessCode: "anything" }),
      })).status).toBe(401);
    });

    it("still sends the cookie when clearing old attempts fails after a redeem", async () => {
      const store = testStore();
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const status = shareStatus("share_invite_clear", "view");
      await server.addShare(registration(status));
      const guest = addGuest(store, status.id, "viewer");
      vi.spyOn(store, "clearAttempts").mockImplementation(() => {
        throw new Error("database is locked");
      });
      const response = await redeem(server, status.id, guest.secret);
      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toContain("bb_session_share=");
    });

    it("redeems a new invite while the browser still holds another guest's session", async () => {
      const store = testStore();
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const status = shareStatus("share_invite_switch", "review");
      await server.addShare(registration(status));
      const viewer = addGuest(store, status.id, "viewer");
      const reviewer = addGuest(store, status.id, "reviewer");
      const oldCookie = (await redeem(server, status.id, viewer.secret)).headers.get("set-cookie")!.split(";", 1)[0]!;
      const switched = await fetch(`${shareUrl(server, status.id)}api/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: server.localUrl, cookie: oldCookie },
        body: JSON.stringify({ invite: reviewer.secret }),
      });
      expect(switched.status).toBe(200);
      // Same cookie name and path, so the browser replaces the old session.
      const newCookie = switched.headers.get("set-cookie")!;
      expect(newCookie.split("=", 1)[0]).toBe(oldCookie.split("=", 1)[0]);
      expect(newCookie).toContain(`Path=/s/${status.id}/`);
      const state = await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie: newCookie.split(";", 1)[0]! } });
      expect(await state.json()).toMatchObject({ guest: { name: "Pat reviewer", role: "reviewer" } });
    });

    it("does not redeem an invite on another share", async () => {
      const store = testStore();
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const first = shareStatus("share_invite_a", "view");
      const second = shareStatus("share_invite_b", "view");
      await server.addShare(registration(first));
      await server.addShare(registration(second));
      const guest = addGuest(store, first.id, "viewer");
      expect((await redeem(server, second.id, guest.secret)).status).toBe(401);
      expect((await redeem(server, first.id, guest.secret)).status).toBe(200);
    });

    it("lets a viewer watch but not capture, and sends the guest id to feedback", async () => {
      const store = testStore();
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const feedback = vi.fn(async () => undefined);
      const status = shareStatus("share_roles", "review");
      await server.addShare(registration(status, feedback));
      const viewer = addGuest(store, status.id, "viewer");
      const reviewer = addGuest(store, status.id, "reviewer");

      async function signIn(secret: string) {
        const cookie = (await redeem(server, status.id, secret)).headers.get("set-cookie")!.split(";", 1)[0]!;
        const state = await (await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } })).json() as {
          csrfToken: string; proxyToken: string | null; guest: { permissions: { capture: boolean } };
        };
        return { cookie, state };
      }
      async function capture(session: { cookie: string; state: { csrfToken: string } }) {
        return fetch(`${shareUrl(server, status.id)}api/feedback`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: server.localUrl,
            cookie: session.cookie,
            "x-share-csrf": session.state.csrfToken,
          },
          body: JSON.stringify({ comment: "Looks off", url: "http://127.0.0.1:3000/" }),
        });
      }

      const viewerSession = await signIn(viewer.secret);
      expect(viewerSession.state.guest.permissions.capture).toBe(false);
      expect(viewerSession.state.proxyToken).toEqual(expect.any(String));
      expect((await capture(viewerSession)).status).toBe(403);
      expect(feedback).not.toHaveBeenCalled();

      const reviewerSession = await signIn(reviewer.secret);
      expect((await capture(reviewerSession)).status).toBe(200);
      expect(feedback).toHaveBeenCalledWith(expect.anything(), reviewer.id, expect.any(Function));
    });

    it("ends only a removed guest's session", async () => {
      const database = testDatabase();
      const store = createShareStore(database);
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const status = shareStatus("share_remove", "view");
      await server.addShare(registration(status));
      const kept = addGuest(store, status.id, "viewer");
      const removed = addGuest(store, status.id, "reviewer");
      const keptCookie = (await redeem(server, status.id, kept.secret)).headers.get("set-cookie")!.split(";", 1)[0]!;
      const removedCookie = (await redeem(server, status.id, removed.secret)).headers.get("set-cookie")!.split(";", 1)[0]!;
      // Unit 4 will add a remove call. Deleting the guest row is all it needs.
      database.prepare("DELETE FROM share_guests WHERE id = ?").run(removed.id);
      expect((await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie: removedCookie } })).status).toBe(401);
      expect((await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie: keptCookie } })).status).toBe(200);
    });
  });

  it("requires a review share and CSRF-bound session for feedback", async () => {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const feedback = vi.fn(async () => undefined);
    const navigate = vi.fn(async (url: string) => ({
      url,
      revision: 1,
    }));
    const proxyRequest = vi.fn(async (request: { route: string }) => {
      if (request.route === "pinpoint-controller.js")
        return {
          status: 200,
          contentType: "text/javascript; charset=utf-8",
          body: Buffer.from("window.PinpointPublicReview = {};"),
        };
      if (request.route === "pinpoint-styles.css")
        return {
          status: 200,
          contentType: "text/css; charset=utf-8",
          body: Buffer.from(".pinpoint { color: white; }"),
        };
      return {
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: Buffer.from("<html>preview</html>"),
        isolationVersion: 1 as const,
        headers: { ...PREVIEW_ERROR_HEADERS },
      };
    });
    const review = shareStatus("share_review", "review");
    await server.addShare({
      ...registration(review, feedback),
      proxyRequest,
      navigate,
      loadScreenshot: async () => ({ mime: "image/png", data: "cGl4ZWxz" }),
    });

    const pageResponse = await fetch(shareUrl(server, review.id));
    expect(pageResponse.headers.get("content-security-policy")).toMatch(
      /style-src 'self' 'sha256-[^']+' 'sha256-[^']+'/,
    );
    expect(pageResponse.headers.get("content-security-policy")).not.toContain("unsafe-inline");

    const controllerResponse = await fetch(
      `${shareUrl(server, review.id)}pinpoint-controller.js`,
    );
    expect(controllerResponse.status).toBe(200);
    expect(controllerResponse.headers.get("content-type")).toContain(
      "text/javascript",
    );

    const stylesResponse = await fetch(
      `${shareUrl(server, review.id)}pinpoint-styles.css`,
    );
    expect(stylesResponse.headers.get("content-type")).toContain("text/css");

    const cookie = await signIn(server, store, review.id);
    const stateResponse = await fetch(`${shareUrl(server, review.id)}api/state`, {
      headers: { cookie },
    });
    const state = guestStateSchema.parse(await stateResponse.json());
    const screenshotResponse = await fetch(
      `${shareUrl(server, review.id)}api/pinpoint-screenshot?id=pp_1&kind=element`,
      { headers: { cookie } },
    );
    expect(await screenshotResponse.json()).toEqual({
      shot: { mime: "image/png", data: "cGl4ZWxz" },
    });

    expect(
      (
        await fetch(`${shareUrl(server, review.id)}api/navigation`, {
          method: "POST",
          headers: { cookie, "content-type": "application/json", origin: server.localUrl },
          body: JSON.stringify({ url: "http://127.0.0.1:3000/settings" }),
        })
      ).status,
    ).toBe(403);
    const navigated = await fetch(
      `${shareUrl(server, review.id)}api/navigation`,
      {
        method: "POST",
        headers: {
          origin: server.localUrl,
          cookie,
          "content-type": "application/json",
          "x-share-csrf": state.csrfToken,
        },
        body: JSON.stringify({ url: "http://127.0.0.1:3000/settings" }),
      },
    );
    expect(navigated.status).toBe(200);
    expect(await navigated.json()).toEqual({
      navigation: {
        url: "http://127.0.0.1:3000/settings",
        revision: 1,
      },
    });
    // The host gets this guest's own participant, so it moves only this guest.
    expect(navigate).toHaveBeenCalledWith(
      "http://127.0.0.1:3000/settings",
      expect.stringMatching(/^guest-reviewer-\d+-share-review$/),
      expect.any(Function),
    );

    const previewUrl =
      `${shareUrl(server, review.id)}sandbox/${state.proxyToken}/proxy` +
      `?u=${encodeURIComponent(review.previewUrl!)}`;
    const previewResponse = await fetch(previewUrl);
    expect(await previewResponse.text()).toBe("<html>preview</html>");
    expect(previewResponse.headers.get("access-control-allow-origin")).toBe(
      "*",
    );
    expect(
      (
        await fetch(
          `${shareUrl(server, review.id)}sandbox/wrong-token/proxy?u=${encodeURIComponent(review.previewUrl!)}`,
        )
      ).status,
    ).toBe(401);
    const otherReview = shareStatus("share_other_review", "review");
    await server.addShare({
      ...registration(otherReview),
      proxyRequest,
    });
    expect(
      (
        await fetch(
          `${shareUrl(server, otherReview.id)}sandbox/${state.proxyToken}/proxy?u=${encodeURIComponent(otherReview.previewUrl!)}`,
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await fetch(`${shareUrl(server, review.id)}api/feedback`, {
          method: "POST",
          headers: { cookie, "content-type": "application/json", origin: server.localUrl },
          body: JSON.stringify({ comment: "Tighten this copy" }),
        })
      ).status,
    ).toBe(403);

    const submitted = await fetch(`${shareUrl(server, review.id)}api/feedback`, {
      method: "POST",
      headers: {
        origin: server.localUrl,
        cookie,
        "content-type": "application/json",
        "x-share-csrf": state.csrfToken,
      },
      body: JSON.stringify({
        comment: "Tighten this copy",
        messageId: "m2",
        selectedText: "Current copy",
      }),
    });
    expect(submitted.status).toBe(200);
  });
  it("denies owner-only actions, cross-origin writes and expired guest sessions", async () => {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const feedback = vi.fn(async () => undefined);
    const status = { ...shareStatus("share_permissions", "review"), expiresAt: null };
    await server.addShare(registration(status, feedback));
    const cookie = await signIn(server, store, status.id);
    const state = guestStateSchema.parse(await (await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } })).json());
    const headers = { cookie, "content-type": "application/json", "x-share-csrf": state.csrfToken, origin: server.localUrl };
    for (const intent of [
      { id: "pp_shared", action: "approve" },
      { id: "pp_shared", action: "dismiss" },
      { id: "pp_shared", action: "redispatch" },
      { id: "pp_shared", action: "retry-learning" },
      { id: "pp_shared", action: "reply", learning: true },
    ]) {
      const denied = await fetch(`${shareUrl(server, status.id)}api/feedback`, { method: "POST", headers, body: JSON.stringify({ intent }) });
      expect(denied.status).toBe(400);
    }
    const crossOrigin = await fetch(`${shareUrl(server, status.id)}api/feedback`, {
      method: "POST", headers: { ...headers, origin: "https://attacker.example" }, body: JSON.stringify({ comment: "forged" }),
    });
    expect(crossOrigin.status).toBe(403);
    expect(feedback).not.toHaveBeenCalled();
    const plainText = await fetch(`${shareUrl(server, status.id)}api/redeem`, {
      method: "POST", headers: { "content-type": "text/plain", origin: server.localUrl }, body: JSON.stringify({ invite: "any-invite" }),
    });
    expect(plainText.status).toBe(415);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30 * 24 * 60 * 60 * 1_000 + 1);
    try {
      expect((await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } })).status).toBe(401);
    } finally {
      clock.mockRestore();
    }
  });

  it("answers 403, not 500, when Pinpoint refuses a guest action", async () => {
    const log = vi.fn();
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log });
    handles.push(server);
    const feedback = vi.fn(async () => {
      throw Object.assign(new Error("This guest cannot change that annotation."), { code: "forbidden" });
    });
    const status = shareStatus("share_forbidden", "review");
    await server.addShare(registration(status, feedback));
    const cookie = await signIn(server, store, status.id);
    const state = guestStateSchema.parse(await (await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } })).json());
    const refused = await fetch(`${shareUrl(server, status.id)}api/feedback`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-share-csrf": state.csrfToken, origin: server.localUrl },
      body: JSON.stringify({ intent: { id: "pp_other", action: "reply", text: "Mine now" } }),
    });
    expect(refused.status).toBe(403);
    expect(feedback).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("limits Pinpoint feedback to ten a minute per guest and sends the guest name", async () => {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const feedback = vi.fn(async () => undefined);
    const status = { ...shareStatus("share_feedback_limit", "review"), expiresAt: null };
    await server.addShare(registration(status, feedback));
    const cookie = await signIn(server, store, status.id);
    const state = guestStateSchema.parse(await (await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } })).json());
    const send = () => fetch(`${shareUrl(server, status.id)}api/feedback`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-share-csrf": state.csrfToken, origin: server.localUrl },
      body: JSON.stringify({ comment: "Tighten this copy" }),
    });
    for (let index = 0; index < CHAT_RATE_LIMIT; index += 1) expect((await send()).status).toBe(200);
    const limited = await send();
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "Too many messages. Try again in a minute." });
    expect(feedback).toHaveBeenCalledTimes(CHAT_RATE_LIMIT);
    expect(feedback).toHaveBeenCalledWith(expect.objectContaining({ guestName: "Pat reviewer" }), expect.any(String), expect.any(Function));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      expect((await send()).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });

  it("enforces GET-only resource capabilities and fails closed on legacy or unsafe preparation", async () => {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const status = shareStatus("share_resources", "review");
    let legacy = false;
    let unsafe = false;
    await server.addShare({
      ...registration(status),
      proxyRequest: async () => ({
        status: 200, contentType: "text/html", body: Buffer.from("<html>synthetic reviewed app</html>"),
        ...(legacy ? {} : { isolationVersion: 1 as const, headers: {
          ...PREVIEW_ERROR_HEADERS,
          ...(unsafe ? { "content-security-policy": "sandbox allow-scripts allow-same-origin" } : {}),
        } }),
      }),
    });
    const cookie = await signIn(server, store, status.id);
    const state = guestStateSchema.parse(await (await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } })).json());
    const base = `${shareUrl(server, status.id)}preview/${state.proxyToken}`;
    const bootstrap = await fetch(`${shareUrl(server, status.id)}sandbox/${state.proxyToken}/proxy?u=${encodeURIComponent(status.previewUrl!)}`, { redirect: "manual" });
    expect(bootstrap.status).toBe(302);
    expect(bootstrap.headers.get("location")).toBe(`${base}/`);
    expect(bootstrap.headers.get("content-security-policy")).toContain("sandbox allow-scripts allow-forms allow-popups");
    const resource = await fetch(`${base}/index.html`);
    expect(resource.status).toBe(200);
    expect(resource.headers.get("content-security-policy")).toContain("sandbox");
    expect(resource.headers.get("access-control-allow-credentials")).toBeNull();
    expect((await fetch(`${base}/index.html`, { method: "POST", headers: { origin: server.localUrl }, body: "untrusted write" })).status).toBe(405);
    const escaped = await fetch(`${shareUrl(server, status.id)}sandbox/${state.proxyToken}/proxy?u=https://attacker.example/`, { redirect: "manual" });
    expect(escaped.status).toBe(403);
    const invalid = await fetch(`${shareUrl(server, status.id)}preview/missing/index.html`);
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get("content-security-policy")).toContain("sandbox");
    legacy = true;
    const oldContract = await fetch(`${base}/legacy.html`);
    expect(oldContract.status).toBe(500);
    expect(oldContract.headers.get("content-security-policy")).toContain("sandbox");
    legacy = false;
    unsafe = true;
    const unsafeContract = await fetch(`${base}/unsafe.html`);
    expect(unsafeContract.status).toBe(400);
    expect(unsafeContract.headers.get("content-security-policy")).not.toContain("allow-same-origin");
    server.removeShare(status.id);
    const revoked = await fetch(`${base}/revoked.html`);
    expect(revoked.status).toBe(404);
    expect(revoked.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("keeps screenshot receipts session-bound, page-bound, short-lived and write-once", async () => {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const status = { ...shareStatus("share_receipts", "review"), expiresAt: null };
    let writes = 0;
    await server.addShare({
      ...registration(status),
      submitFeedback: async () => ({
        captureId: "pp_canonical", pageUrl: status.previewUrl!,
        screenshotUpload: { token: "synthetic-server-only-receipt", expiresAt: Date.now() + 60_000 },
      }),
      uploadScreenshot: async () => { writes += 1; },
    });
    const cookie = await signIn(server, store, status.id);
    const state = guestStateSchema.parse(await (await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } })).json());
    const headers = { cookie, "content-type": "application/json", "x-share-csrf": state.csrfToken, origin: server.localUrl };
    const captured = await fetch(`${shareUrl(server, status.id)}api/feedback`, {
      method: "POST", headers, body: JSON.stringify({ comment: "synthetic confirmed capture", pinpoint: { url: status.previewUrl } }),
    });
    expect(await captured.json()).toEqual({ ok: true, capture: { captureId: "pp_canonical" } });
    const payload = { clientId: "pp_canonical", kind: "element", mime: "image/png", screenshot: "c3ludGhldGlj", url: status.previewUrl };
    const endpoint = `${shareUrl(server, status.id)}api/preview-screenshot-upload`;
    expect((await fetch(endpoint, { method: "POST", headers: { cookie, "content-type": "application/json", origin: server.localUrl }, body: JSON.stringify(payload) })).status).toBe(403);
    expect((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ ...payload, url: "http://127.0.0.1:3000/another-page" }) })).status).toBe(403);
    const otherCookie = await signIn(server, store, status.id);
    const otherState = guestStateSchema.parse(await (await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie: otherCookie } })).json());
    expect((await fetch(endpoint, { method: "POST", headers: { ...headers, cookie: otherCookie, "x-share-csrf": otherState.csrfToken }, body: JSON.stringify(payload) })).status).toBe(403);
    expect(writes).toBe(0);
    expect((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(payload) })).status).toBe(200);
    expect((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(payload) })).status).toBe(409);
    expect(writes).toBe(1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
    try {
      expect((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ ...payload, kind: "viewport" }) })).status).toBe(403);
      expect(writes).toBe(1);
    } finally { clock.mockRestore(); }
    expect((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ ...payload, kind: "viewport" }) })).status).toBe(403);
    expect(writes).toBe(1);
  });

  it("ends access when a share is revoked or a guest removed while a read waits", async () => {
    const database = testDatabase();
    const store = createShareStore(database);
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    let hold: PromiseWithResolvers<void> | null = null;
    const held = async () => { if (hold) await hold.promise; };
    // These mocks finish their work even after access ends, so the guest
    // server's own re-check must refuse the response. The host's check before
    // its Pinpoint write is covered in server-persistence.test.ts.
    const feedback = vi.fn(async (_input: unknown, _participant: string, _stillAllowed: () => boolean) => { await held(); });
    const navigate = vi.fn(async (url: string, _participant: string, _stillAllowed: () => boolean) => { await held(); return { url, revision: 1 }; });
    const base = registration({ ...shareStatus("share_race", "review"), expiresAt: null }, feedback);
    const review = { ...shareStatus("share_race", "review"), expiresAt: null };
    await server.addShare({
      ...base,
      getState: async (participant, stillAllowed) => { await held(); return base.getState(participant, stillAllowed); },
      loadScreenshot: async () => { await held(); return { mime: "image/png", data: "cGl4ZWxz" }; },
      navigate,
      proxyRequest: async () => {
        await held();
        return { status: 200, contentType: "text/html", body: Buffer.from("<html>private preview</html>"), isolationVersion: 1 as const, headers: { ...PREVIEW_ERROR_HEADERS } };
      },
    });
    const url = shareUrl(server, review.id);
    const login = async () => {
      const cookie = await signIn(server, store, review.id);
      const state = guestStateSchema.parse(await (await fetch(`${url}api/state`, { headers: { cookie } })).json());
      return { cookie, state, headers: { cookie, "content-type": "application/json", "x-share-csrf": state.csrfToken, origin: server.localUrl } };
    };
    const requests = (session: Awaited<ReturnType<typeof login>>) => [
      fetch(`${url}api/state`, { headers: { cookie: session.cookie } }),
      fetch(`${url}api/pinpoint-screenshot?id=pp_1&kind=element`, { headers: { cookie: session.cookie } }),
      fetch(`${url}api/navigation`, { method: "POST", headers: session.headers, body: JSON.stringify({ url: "http://127.0.0.1:3000/next" }) }),
      fetch(`${url}api/feedback`, { method: "POST", headers: session.headers, body: JSON.stringify({ comment: "late feedback" }) }),
      fetch(`${url}sandbox/${session.state.proxyToken}/proxy?u=${encodeURIComponent(review.previewUrl!)}`, { redirect: "manual" })
        .then(() => fetch(`${url}preview/${session.state.proxyToken}/index.html`)),
    ];

    // Remove the guest while every read waits.
    let session = await login();
    hold = Promise.withResolvers<void>();
    let pending = requests(session);
    await new Promise((resolve) => setTimeout(resolve, 100));
    database.prepare("DELETE FROM share_guests WHERE share_id = ?").run(review.id);
    hold.resolve();
    let responses = await Promise.all(pending);
    expect(responses.map((response) => response.status)).toEqual([401, 401, 401, 401, 401]);
    // The host gets a live check it can run before each queued write.
    expect(feedback.mock.calls.at(-1)![2]()).toBe(false);
    expect(navigate.mock.calls.at(-1)![2]()).toBe(false);
    expect(await Promise.all(responses.map((response) => response.text()))).not.toContainEqual(expect.stringContaining("private preview"));

    // Revoke while every read waits.
    hold = null;
    session = await login();
    hold = Promise.withResolvers<void>();
    pending = requests(session);
    await new Promise((resolve) => setTimeout(resolve, 100));
    server.removeShare(review.id);
    hold.resolve();
    responses = await Promise.all(pending);
    for (const response of responses) expect(response.status).toBe(401);
  });

  it("caps the live share registry", async () => {
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
    handles.push(server);
    const add = (index: number) => server.addShare(registration(shareStatus(`share_cap_${index}`, "view")));
    for (let index = 0; index < 200; index += 1) await add(index);
    await expect(add(200)).rejects.toThrow(/Too many live shared sessions/);
    // Re-adding a live share replaces it and is not a new entry.
    await expect(add(0)).resolves.toBeUndefined();
    server.removeShare("share_cap_1");
    await expect(add(200)).resolves.toBeUndefined();
  });

  it("never lets the preview sandbox share the guest page origin", () => {
    expect(PREVIEW_SANDBOX.split(" ")).not.toContain("allow-same-origin");
    expect(PREVIEW_ERROR_HEADERS["content-security-policy"]).not.toContain("allow-same-origin");
    const prepared = (sandbox: string) => preparedPreviewSchema.safeParse({
      isolationVersion: 1, contentType: "text/html", bodyBase64: "",
      headers: { ...PREVIEW_ERROR_HEADERS, "content-security-policy": `sandbox ${sandbox}; default-src 'none'` },
    }).success;
    expect(prepared(PREVIEW_SANDBOX)).toBe(true);
    expect(prepared(`${PREVIEW_SANDBOX} allow-same-origin`)).toBe(false);
  });

  describe("request trust", () => {
    /**
     * node:http lets a test set Host and forwarding headers that fetch would not.
     * Requests go to the tunnel listener unless `listener` is "local".
     */
    function raw(
      server: GuestServerHandle,
      path: string,
      options: { method?: string; headers?: Record<string, string>; body?: string; listener?: "tunnel" | "local" } = {},
    ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
      const port = Number(new URL(options.listener === "local" ? server.localUrl : server.wayInTargets.custom!).port);
      return new Promise((resolve, reject) => {
        const outgoing = httpRequest(
          { host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: options.headers },
          (incoming) => {
            const chunks: Buffer[] = [];
            incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
            incoming.on("end", () => resolve({
              status: incoming.statusCode ?? 0,
              headers: incoming.headers,
              text: Buffer.concat(chunks).toString(),
            }));
          },
        );
        outgoing.on("error", reject);
        outgoing.end(options.body);
      });
    }

    function tunnelRedeem(server: GuestServerHandle, shareId: string, invite: string, clientIp: string) {
      return raw(server, `/s/${shareId}/api/redeem`, {
        method: "POST",
        headers: {
          host: tunnelHost,
          origin: `https://${tunnelHost}`,
          "cf-connecting-ip": clientIp,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite }),
      });
    }

    it("ignores forged forwarding headers and refuses unknown hosts", async () => {
      const store = testStore();
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const status = shareStatus("share_forged", "view");
      await server.addShare(registration(status));
      const localHost = new URL(server.localUrl).host;

      const page = await raw(server, `/s/${status.id}/`, {
        listener: "local",
        headers: { host: localHost, "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" },
      });
      expect(page.status).toBe(200);
      expect(page.text).not.toContain("evil.example");

      const tunnelPage = await raw(server, `/s/${status.id}/`, {
        headers: { host: tunnelHost, "x-forwarded-host": "evil.example" },
      });
      expect(tunnelPage.status).toBe(200);
      expect(tunnelPage.text).not.toContain("evil.example");

      const tunnelLoopbackHost = new URL(server.wayInTargets.custom!).host;
      for (const host of ["evil.example", "127.0.0.1:1", `${tunnelHost}.evil.example`, tunnelLoopbackHost, localHost]) {
        const wrongHost = await raw(server, `/s/${status.id}/`, { headers: { host } });
        expect(wrongHost.status).toBe(421);
      }
      for (const host of ["evil.example", tunnelHost, tunnelLoopbackHost]) {
        const wrongHost = await raw(server, `/s/${status.id}/`, { listener: "local", headers: { host } });
        expect(wrongHost.status).toBe(421);
      }

      // A loopback request cannot pick its own client address with cf-connecting-ip.
      const forged = [];
      for (let index = 0; index < 13; index += 1) {
        forged.push(await raw(server, `/s/${status.id}/api/redeem`, {
          listener: "local",
          method: "POST",
          headers: {
            host: localHost,
            origin: server.localUrl,
            "cf-connecting-ip": `203.0.113.${index}`,
            "x-forwarded-for": `198.51.100.${index}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ invite: `wrong-invite-secret-${index}-0123456789abcdef` }),
        }));
      }
      expect(forged.slice(0, 12).every((response) => response.status === 401)).toBe(true);
      expect(forged[12]?.status).toBe(429);

      // On the tunnel host the Cloudflare edge sets cf-connecting-ip, so each guest has its own budget.
      const guest = addGuest(store, status.id, "viewer");
      expect((await tunnelRedeem(server, status.id, guest.secret, "203.0.113.200")).status).toBe(200);
    });

    it("refuses every POST, including redeem, without a matching Origin", async () => {
      const store = testStore();
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const status = shareStatus("share_origin", "view");
      await server.addShare(registration(status));
      const guest = addGuest(store, status.id, "viewer");
      const endpoint = `${shareUrl(server, status.id)}api/redeem`;
      const body = JSON.stringify({ invite: guest.secret });
      const missing = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body });
      expect(missing.status).toBe(403);
      expect(missing.headers.get("set-cookie")).toBeNull();
      const wrong = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json", origin: `https://${tunnelHost}` }, body,
      });
      expect(wrong.status).toBe(403);
      const tunnelWithLocalOrigin = await raw(server, `/s/${status.id}/api/redeem`, {
        method: "POST",
        headers: { host: tunnelHost, origin: server.localUrl, "content-type": "application/json" },
        body,
      });
      expect(tunnelWithLocalOrigin.status).toBe(403);
      // None of the refused requests spent the invite.
      expect((await redeem(server, status.id, guest.secret)).status).toBe(200);
    });

    it("keeps counting a client's attempts after its window expires", async () => {
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
      handles.push(server);
      const status = { ...shareStatus("share_window", "view"), expiresAt: null };
      await server.addShare(registration(status));
      const realNow = Date.now.bind(Date);
      let offset = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
      try {
        for (let round = 0; round < 2; round += 1) {
          const statuses = [];
          for (let index = 0; index < 13; index += 1) {
            statuses.push((await redeem(server, status.id, `wrong-invite-secret-${round}-${index}-0123456789abcdef`)).status);
          }
          expect(statuses.slice(0, 12)).toEqual(Array(12).fill(401));
          expect(statuses[12]).toBe(429);
          offset += 10 * 60 * 1_000 + 1;
        }
      } finally {
        clock.mockRestore();
      }
    });

    function stalledRedeem(server: GuestServerHandle, shareId: string, clientIp: string) {
      const outgoing = httpRequest({
        host: "127.0.0.1",
        port: Number(new URL(server.wayInTargets.custom!).port),
        method: "POST",
        path: `/s/${shareId}/api/redeem`,
        headers: {
          host: tunnelHost,
          origin: `https://${tunnelHost}`,
          "cf-connecting-ip": clientIp,
          "content-type": "application/json",
          "content-length": "100",
        },
      });
      const status = new Promise<number>((resolve) => {
        outgoing.on("response", (incoming) => {
          incoming.resume();
          resolve(incoming.statusCode ?? 0);
        });
        outgoing.on("error", () => resolve(0));
      });
      // Part of the body, then nothing more.
      outgoing.write('{"invite":"');
      return { status, outgoing };
    }

    it("ends a redeem whose body does not arrive in time", async () => {
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn(), redeemBodyTimeoutMs: 200 });
      handles.push(server);
      const status = { ...shareStatus("share_slow_body", "view"), expiresAt: null };
      await server.addShare(registration(status));
      const stalled = stalledRedeem(server, status.id, "198.51.100.1");
      try {
        const result = await Promise.race([
          stalled.status,
          new Promise<string>((resolve) => setTimeout(() => resolve("still open"), 2_000)),
        ]);
        expect(result).not.toBe("still open");
      } finally {
        stalled.outgoing.destroy();
      }
    });

    it("trusts cf-connecting-ip only on the tunnel listener, under the share's own host", async () => {
      const store = testStore();
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const first = shareStatus("share_host_first", "view");
      const second = shareStatus("share_host_second", "view");
      const otherHost = "other-guest.example.com";
      await server.addShare(registration(first));
      await server.addShare({ ...registration(second), publicHost: () => otherHost });

      // A direct loopback request cannot claim the tunnel identity.
      const guest = addGuest(store, first.id, "viewer");
      const forged = await raw(server, `/s/${first.id}/api/redeem`, {
        listener: "local",
        method: "POST",
        headers: {
          host: tunnelHost,
          origin: `https://${tunnelHost}`,
          "cf-connecting-ip": "203.0.113.9",
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite: guest.secret }),
      });
      expect(forged.status).toBe(421);
      expect(forged.headers["set-cookie"]).toBeUndefined();

      // One share's public host does not open another share.
      expect((await raw(server, `/s/${first.id}/`, { headers: { host: otherHost } })).status).toBe(421);
      expect((await raw(server, `/s/${second.id}/`, { headers: { host: tunnelHost } })).status).toBe(421);
      expect((await raw(server, `/s/${second.id}/`, { headers: { host: otherHost } })).status).toBe(200);
      expect((await tunnelRedeem(server, first.id, guest.secret, "203.0.113.10")).status).toBe(200);
    });

    it("shows no share name before login", async () => {
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
      handles.push(server);
      const first = shareStatus("share_name_one", "view");
      const second = shareStatus("share_name_two", "view");
      first.title = "Q3 acquisition plan";
      await server.addShare(registration(first));
      await server.addShare(registration(second));
      const page = await (await fetch(shareUrl(server, first.id))).text();
      expect(page).not.toContain("Q3 acquisition plan");
      expect(page).toContain("<title>Shared session</title>");
      const secondPage = await (await fetch(shareUrl(server, second.id))).text();
      expect(secondPage).toBe(page);
    });

    it("caps maps by evicting the oldest entries", () => {
      const map = new Map([["a", 1], ["b", 2], ["c", 3]]);
      const evicted: string[] = [];
      map.set("d", 4);
      capMap(map, 3, (key) => evicted.push(key));
      expect([...map.keys()]).toEqual(["b", "c", "d"]);
      expect(evicted).toEqual(["a"]);
      capMap(map, 3);
      expect(map.size).toBe(3);
    });
  });
});

describe("ways in", () => {
  const publicHost = "share.example.com";

  /** Send a raw request to one listener with the Host each front sends. */
  function send(
    server: GuestServerHandle,
    listener: "custom" | "local",
    path: string,
    options: { headers?: Record<string, string>; host?: string } = {},
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
    const target = listener === "local" ? server.localUrl : server.wayInTargets.custom!;
    const host = options.host ?? (listener === "local" ? new URL(target).host : publicHost);
    return new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        { host: "127.0.0.1", port: Number(new URL(target).port), path, headers: { host, ...options.headers } },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
          incoming.on("end", () => resolve({
            status: incoming.statusCode ?? 0,
            headers: incoming.headers,
            text: Buffer.concat(chunks).toString(),
          }));
        },
      );
      outgoing.on("error", reject);
      outgoing.end();
    });
  }

  async function setup() {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const status = shareStatus("share_custom", "review");
    await server.addShare({ ...registration(status), publicHost: () => publicHost });
    return { server, store, id: status.id };
  }

  it("binds a session to the listener it was made on, loopback included", async () => {
    const { server, store, id } = await setup();
    const listeners = ["local", "custom"] as const;
    for (const madeOn of listeners) {
      const invite = `invite-${madeOn}-0123456789abcdef0123456789`;
      store.addGuest({
        id: `guest-${madeOn}`, shareId: id, name: "Pat", role: "reviewer",
        createdAt: 1, redeemedAt: null, inviteHash: hashSecret(invite),
      });
      // The cookie token and its hashes, as the server makes them.
      const token = `token-${madeOn}-0123456789abcdef`;
      const proxyHash = hashSecret(hashSecret(`proxy:${token}`).toString("base64url"));
      expect(store.redeemInvite({
        shareId: id, inviteHash: hashSecret(invite), tokenHash: hashSecret(token), proxyHash,
        expiresAt: Date.now() + 60_000, listener: madeOn,
      }, Date.now())).not.toBeNull();
      const cookie = `bb_session_share=${token}`;
      for (const sentOn of listeners) {
        const label = `session made on ${madeOn}, sent on ${sentOn}`;
        const state = await send(server, sentOn, `/s/${id}/api/state`, { headers: { cookie } });
        if (sentOn === madeOn) {
          expect(state.status, label).toBe(200);
          expect(state.headers["set-cookie"], label).toBeUndefined();
        } else expect(state.status, label).toBe(401);
      }
    }
  });

  it("opens the tunnel listener only while in use, and closes it on request", async () => {
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
    handles.push(server);
    expect(server.wayInTargets).toEqual({ custom: null });
    const status = shareStatus("share_lazy", "review");
    await server.addShare({ ...registration(status), publicHost: () => publicHost });
    expect(server.wayInTargets.custom).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await server.closeWayIn("custom");
    expect(server.wayInTargets.custom).toBeNull();
    await expect(send(server, "local", "/")).resolves.toMatchObject({ status: expect.any(Number) });
  });

  it("answers the health path with a constant body for the tunnel hostname only, with or without shares", async () => {
    const { server } = await setup();
    const tunnelHost = await createGuestServer({ port: 0, store: testStore(), log: vi.fn(), healthHost: () => publicHost });
    handles.push(tunnelHost);
    await tunnelHost.openWayIn("custom");
    // No share is registered here, and the hostname still answers.
    const health = await send(tunnelHost, "custom", HEALTH_PATH);
    expect(health.status).toBe(200);
    expect(JSON.parse(health.text)).toEqual({ ok: true });
    for (const host of ["evil.example", "127.0.0.1:1", `${publicHost}.evil.example`]) {
      expect((await send(tunnelHost, "custom", HEALTH_PATH, { host })).status, host).toBe(421);
    }
    // The local listener never answers it.
    expect((await send(tunnelHost, "local", HEALTH_PATH)).text).not.toContain('"ok"');
    // A live share does not make an unconfigured listener answer.
    expect((await send(server, "custom", HEALTH_PATH)).status).toBe(421);
  });

  it("the production probe is Ready only when this listener recorded its fresh nonce", async () => {
    let host: string | null = null;
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn(), healthHost: () => host });
    handles.push(server);
    const target = await server.openWayIn("custom");
    host = new URL(target).host;
    const heard = (nonce: string) => server.takeHealthNonce(nonce);
    // The real listener is Ready.
    expect(await checkPublicUrl(target, heard)).toBe(true);
    // A recorded nonce counts once. Only a 32-hex nonce is recorded.
    const nonce = "a".repeat(32);
    const fresh = await fetch(`${target}${HEALTH_PATH}?nonce=${nonce}`);
    expect(fresh.headers.get("cache-control")).toBe("no-store");
    expect(server.takeHealthNonce(nonce)).toBe(true);
    expect(server.takeHealthNonce(nonce)).toBe(false);
    await fetch(`${target}${HEALTH_PATH}?nonce=%3Cscript%3E`);
    expect(server.takeHealthNonce("<script>")).toBe(false);
    // Without the configured hostname the listener does not answer.
    host = null;
    expect(await checkPublicUrl(target, heard)).toBe(false);
  });

  it("the production probe is not Ready for another origin that echoes the nonce, or for a cached reply", async () => {
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn(), healthHost: () => publicHost });
    handles.push(server);
    const heard = (nonce: string) => server.takeHealthNonce(nonce);
    const echo = createHttpServer((request, response) => {
      const nonce = new URL(request.url ?? "/", "http://x").searchParams.get("nonce");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ nonce }));
    });
    // A cache replays an old reply from the real listener without reaching it.
    const cached = createHttpServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true }));
    });
    await Promise.all([echo, cached].map((origin) => new Promise<void>((done) => origin.listen(0, "127.0.0.1", done))));
    try {
      for (const origin of [echo, cached]) {
        const { port } = origin.address() as { port: number };
        expect(await checkPublicUrl(`http://127.0.0.1:${port}`, heard)).toBe(false);
      }
    } finally {
      await Promise.all([echo, cached].map((origin) => new Promise((done) => origin.close(done))));
    }
  });
});

describe("live stream", () => {
  type SseEvent = { id: string | null; event: string; data: string };

  /** A small EventSource stand-in that reads the raw SSE text. */
  async function listen(server: GuestServerHandle, shareId: string, headers: Record<string, string> = {}, query = "") {
    const controller = new AbortController();
    const response = await fetch(`${shareUrl(server, shareId)}api/stream${query}`, { headers, signal: controller.signal });
    const events: SseEvent[] = [];
    const comments: string[] = [];
    let open = response.ok;
    let endedAt = 0;
    const finished = (async () => {
      if (!response.ok || !response.body) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (let index = buffer.indexOf("\n\n"); index >= 0; index = buffer.indexOf("\n\n")) {
            const block = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const event: SseEvent = { id: null, event: "message", data: "" };
            let fields = 0;
            for (const line of block.split("\n")) {
              if (line.startsWith(":")) comments.push(line);
              else if (line.startsWith("id: ")) (event.id = line.slice(4), fields += 1);
              else if (line.startsWith("event: ")) (event.event = line.slice(7), fields += 1);
              else if (line.startsWith("data: ")) (event.data = line.slice(6), fields += 1);
            }
            if (fields > 0) events.push(event);
          }
        }
      } catch {
        // Aborted by the test.
      }
      open = false;
      endedAt = Date.now();
    })();
    return {
      response,
      events,
      comments,
      finished,
      get open() { return open; },
      get endedAt() { return endedAt; },
      close: () => controller.abort(),
    };
  }

  async function waitFor(check: () => boolean, timeoutMs = 3_000) {
    const until = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > until) throw new Error("Timed out waiting.");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** One fake BB thread behind a real follower. It counts BB reads. */
  function followedThread(text: string) {
    const calls = { subscribe: 0, listEvents: 0, recentEvents: 0, loadConversation: 0 };
    const events: FollowedEvent[] = [];
    let messages = [{ id: `row-${text}`, role: "assistant" as const, text, html: `<p>${text}</p>`, createdAt: 1, sourceSeqStart: 0, sourceSeqEnd: 0 }];
    let notify: ((change: FollowerChange) => void) | null = null;
    const follower = createFollower({
      subscribe(onChange) {
        calls.subscribe += 1;
        notify = onChange;
        return () => { notify = null; };
      },
      async listEvents(afterSeq) {
        calls.listEvents += 1;
        return events.filter((event) => event.seq > afterSeq);
      },
      async recentEvents() {
        calls.recentEvents += 1;
        return [...events];
      },
      async loadConversation() {
        calls.loadConversation += 1;
        return { messages: [...messages], maxSeq: events.length, status: "active" };
      },
      render: (_id, markdown) => `<p>${markdown}</p>`,
    }, { idleMs: 50 });
    const append = (type: string, data: unknown) => {
      events.push({ seq: events.length + 1, type, data });
      notify?.({ changes: ["events-appended"] });
    };
    return {
      follower,
      calls,
      append,
      finish(itemId: string, final: string) {
        messages = [...messages, { id: `row-${itemId}`, role: "assistant", text: final, html: `<p>${final}</p>`, createdAt: 2, sourceSeqStart: events.length - 1, sourceSeqEnd: events.length + 1 }];
        append("item/completed", { item: { type: "agentMessage", id: itemId, text: final } });
      },
    };
  }

  function addGuest(store: ReturnType<typeof testStore>, shareId: string, name: string) {
    const secret = `${shareId}-${name}-secret-value-0123456789abcdef`;
    const id = `guest-${name}-${shareId.replace(/_/g, "-")}`;
    store.addGuest({ id, shareId, name, role: "viewer", createdAt: 1, redeemedAt: null, inviteHash: hashSecret(secret) });
    return { id, secret };
  }

  async function signIn(server: GuestServerHandle, shareId: string, secret: string) {
    const response = await fetch(`${shareUrl(server, shareId)}api/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.localUrl },
      body: JSON.stringify({ invite: secret }),
    });
    expect(response.status).toBe(200);
    return response.headers.get("set-cookie")!.split(";", 1)[0]!;
  }

  async function setup(options: { streamCheckMs?: number; streamBlockedMs?: number; expiresInMs?: number; shareIds?: string[]; text?: string } = {}) {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn(), streamCheckMs: options.streamCheckMs, streamBlockedMs: options.streamBlockedMs });
    handles.push(server);
    const threads: Record<string, ReturnType<typeof followedThread>> = {};
    for (const shareId of options.shareIds ?? ["share_live"]) {
      const status = shareStatus(shareId, "view");
      if (options.expiresInMs !== undefined) status.expiresAt = Date.now() + options.expiresInMs;
      const thread = followedThread(options.text ?? `Thread of ${shareId}`);
      threads[shareId] = thread;
      await server.addShare({ ...registration(status), follow: (listener, lastEventId) => thread.follower.join(listener, lastEventId) });
    }
    return { server, store, threads };
  }

  it("streams snapshots and drafts with headers that stop tunnel buffering", async () => {
    const { server, store, threads } = await setup();
    const thread = threads.share_live!;
    const cookie = await signIn(server, "share_live", addGuest(store, "share_live", "Robin").secret);
    const stream = await listen(server, "share_live", { cookie });
    expect(stream.response.status).toBe(200);
    expect(stream.response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(stream.response.headers.get("cache-control")).toBe("no-store, no-cache, no-transform");
    expect(stream.response.headers.get("x-accel-buffering")).toBe("no");
    await waitFor(() => stream.events.length === 1);
    expect(stream.events[0]!.event).toBe("snapshot");
    expect(JSON.parse(stream.events[0]!.data).messages).toEqual([
      { id: "row-Thread of share_live", role: "assistant", text: "Thread of share_live", html: "<p>Thread of share_live</p>", createdAt: 1 },
    ]);

    thread.append("item/started", { item: { type: "agentMessage", id: "m1" } });
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: "Typing" });
    await waitFor(() => stream.events.some((event) => event.event === "draft"));
    // A draft's id is the seq of its message start.
    expect(JSON.parse(stream.events.find((event) => event.event === "draft")!.data)).toEqual({ id: "1", html: "<p>Typing</p>" });
    thread.finish("m1", "Typing done");
    await waitFor(() => stream.events.at(-1)!.event === "snapshot" && stream.events.length > 2);
    const final = JSON.parse(stream.events.at(-1)!.data);
    expect(final.drafts).toEqual([]);
    expect(final.messages.at(-1)).toMatchObject({ id: "row-m1", html: "<p>Typing done</p>" });
    stream.close();
  });

  it("makes the same BB reads for five guests as for one", async () => {
    const run = async (guests: number) => {
      const { server, store, threads } = await setup();
      const thread = threads.share_live!;
      const streams: Awaited<ReturnType<typeof listen>>[] = [];
      for (let index = 0; index < guests; index += 1) {
        const cookie = await signIn(server, "share_live", addGuest(store, "share_live", `guest${index}`).secret);
        streams.push(await listen(server, "share_live", { cookie }));
      }
      await waitFor(() => streams.every((stream) => stream.events.length === 1));
      thread.append("item/started", { item: { type: "agentMessage", id: "m1" } });
      thread.append("item/agentMessage/delta", { itemId: "m1", delta: "Hi" });
      await waitFor(() => streams.every((stream) => stream.events.some((event) => event.event === "draft")));
      thread.finish("m1", "Hi all");
      await waitFor(() => streams.every((stream) => JSON.parse(stream.events.at(-1)!.data).messages?.length === 2));
      for (const stream of streams) stream.close();
      return { ...thread.calls };
    };
    const one = await run(1);
    const five = await run(5);
    expect(five).toEqual(one);
    expect(one.subscribe).toBe(1);
  });

  it("resumes from the last event id with no repeats", async () => {
    const { server, store, threads } = await setup();
    const thread = threads.share_live!;
    const cookie = await signIn(server, "share_live", addGuest(store, "share_live", "Robin").secret);
    const first = await listen(server, "share_live", { cookie });
    await waitFor(() => first.events.length === 1);
    thread.append("item/started", { item: { type: "agentMessage", id: "m1" } });
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: "One" });
    await waitFor(() => first.events.length === 2);
    const lastId = first.events.at(-1)!.id!;
    first.close();
    await first.finished;

    // Nothing new: the reconnect gets no events at all.
    const same = await listen(server, "share_live", { cookie, "last-event-id": lastId });
    // Something new while away: one snapshot covers the gap.
    thread.append("item/agentMessage/delta", { itemId: "m1", delta: " two" });
    await waitFor(() => same.events.length === 1);
    expect(same.events[0]).toMatchObject({ event: "draft" });
    expect(JSON.parse(same.events[0]!.data)).toEqual({ id: "1", html: "<p>One two</p>" });
    same.close();
    const behind = await listen(server, "share_live", { cookie }, `?after=${encodeURIComponent(lastId)}`);
    await waitFor(() => behind.events.length === 1);
    expect(behind.events[0]!.event).toBe("snapshot");
    expect(JSON.parse(behind.events[0]!.data).drafts).toEqual([{ id: "1", html: "<p>One two</p>" }]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(behind.events).toHaveLength(1);
    behind.close();
  });

  it("refuses a stream without a session, from another origin, or cross-site", async () => {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const status = shareStatus("share_live", "view");
    const thread = followedThread("secret thread");
    await server.addShare({ ...registration(status), follow: (listener, lastEventId) => thread.follower.join(listener, lastEventId) });
    const cookie = await signIn(server, "share_live", addGuest(store, "share_live", "Robin").secret);

    expect((await listen(server, "share_live")).response.status).toBe(401);
    expect((await listen(server, "share_live", { cookie: "bb_session_share=not-a-session" })).response.status).toBe(401);
    expect((await listen(server, "share_live", { cookie, origin: "https://evil.example" })).response.status).toBe(403);
    expect((await listen(server, "share_live", { cookie, "sec-fetch-site": "cross-site" })).response.status).toBe(403);
    expect(thread.calls.subscribe).toBe(0);
    const allowed = await listen(server, "share_live", { cookie, origin: server.localUrl, "sec-fetch-site": "same-origin" });
    expect(allowed.response.status).toBe(200);
    allowed.close();
  });

  it("gives a guest of share A nothing from share B", async () => {
    const { server, store, threads } = await setup({ shareIds: ["share_a", "share_b"] });
    const cookieA = await signIn(server, "share_a", addGuest(store, "share_a", "Robin").secret);
    expect((await listen(server, "share_b", { cookie: cookieA })).response.status).toBe(401);
    expect(threads.share_b!.calls.subscribe).toBe(0);
    const streamA = await listen(server, "share_a", { cookie: cookieA });
    await waitFor(() => streamA.events.length === 1);
    threads.share_b!.append("turn/started", {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(streamA.events).toHaveLength(1);
    expect(streamA.events[0]!.data).toContain("Thread of share_a");
    expect(streamA.events[0]!.data).not.toContain("share_b");
    streamA.close();
  });

  it("closes a removed guest's stream at once and leaves the others open", async () => {
    const { server, store } = await setup();
    const kept = addGuest(store, "share_live", "Kept");
    const removed = addGuest(store, "share_live", "Removed");
    const keptStream = await listen(server, "share_live", { cookie: await signIn(server, "share_live", kept.secret) });
    const removedStream = await listen(server, "share_live", { cookie: await signIn(server, "share_live", removed.secret) });
    await waitFor(() => keptStream.events.length === 1 && removedStream.events.length === 1);
    const removedAt = Date.now();
    store.removeGuest("share_live", removed.id);
    server.endGuest("share_live", removed.id);
    await removedStream.finished;
    expect(removedStream.endedAt - removedAt).toBeLessThan(2_000);
    expect(removedStream.events.at(-1)!.event).toBe("ended");
    expect(keptStream.open).toBe(true);
    keptStream.close();
  });

  it("closes a stream within the check interval when the session is gone from the store", async () => {
    const { server, store } = await setup();
    const guest = addGuest(store, "share_live", "Robin");
    const stream = await listen(server, "share_live", { cookie: await signIn(server, "share_live", guest.secret) });
    await waitFor(() => stream.events.length === 1);
    const removedAt = Date.now();
    // Another process removed the guest. Only the timed check can see it.
    store.removeGuest("share_live", guest.id);
    await stream.finished;
    expect(stream.endedAt - removedAt).toBeLessThan(2_000);
    expect(stream.events.at(-1)!.event).toBe("ended");
  });

  it("closes every stream when the share stops", async () => {
    const { server, store, threads } = await setup();
    const stream = await listen(server, "share_live", { cookie: await signIn(server, "share_live", addGuest(store, "share_live", "Robin").secret) });
    await waitFor(() => stream.events.length === 1);
    server.removeShare("share_live");
    await stream.finished;
    expect(stream.events.at(-1)!.event).toBe("ended");
    // The follower stops shortly after its last guest leaves.
    await waitFor(() => !threads.share_live!.follower.running());
  });

  it("closes a stream when the share expires", async () => {
    const { server, store } = await setup({ streamCheckMs: 50, expiresInMs: 1_000 });
    const stream = await listen(server, "share_live", { cookie: await signIn(server, "share_live", addGuest(store, "share_live", "Robin").secret) });
    await waitFor(() => stream.events.length === 1);
    await stream.finished;
    expect(stream.events.at(-1)!.event).toBe("ended");
  });

  /** A guest whose browser opens the stream and then reads nothing. */
  function stalledReader(server: GuestServerHandle, shareId: string, cookie: string) {
    const url = new URL(shareUrl(server, shareId));
    const socket = connect(Number(url.port), url.hostname);
    socket.write(`GET ${url.pathname}api/stream HTTP/1.1\r\nhost: ${url.host}\r\ncookie: ${cookie}\r\n\r\n`);
    // Read the first bytes only, then stop, so the server's writes back up.
    socket.once("data", () => socket.pause());
    socket.on("error", () => {});
    /** Reads the rest. Resolves with everything after the first chunk, at close. */
    const drain = () => new Promise<string>((resolve) => {
      let rest = "";
      socket.on("data", (chunk) => { rest += String(chunk); });
      socket.on("close", () => resolve(rest));
      socket.resume();
    });
    return { socket, drain };
  }

  /** Makes the thread send several snapshots of about 3 MB (id, text and html). */
  async function pushSnapshots(thread: ReturnType<typeof followedThread>, count: number) {
    for (let index = 0; index < count; index += 1) {
      thread.append("turn/started", {});
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("drops a guest who stops reading, so queued data does not grow", async () => {
    const { server, store, threads } = await setup({ streamCheckMs: 20, streamBlockedMs: 200, text: "x".repeat(1_000_000) });
    const thread = threads.share_live!;
    const cookie = await signIn(server, "share_live", addGuest(store, "share_live", "Robin").secret);
    const reader = stalledReader(server, "share_live", cookie);
    await waitFor(() => thread.follower.listenerCount() === 1);
    await pushSnapshots(thread, 4);
    await waitFor(() => thread.follower.listenerCount() === 0);
    reader.socket.destroy();
  });

  it("cuts off a guest who is not reading at once and drops what was queued", async () => {
    const { server, store, threads } = await setup({ text: "x".repeat(1_000_000) });
    const thread = threads.share_live!;
    const guest = addGuest(store, "share_live", "Robin");
    const reader = stalledReader(server, "share_live", await signIn(server, "share_live", guest.secret));
    await waitFor(() => thread.follower.listenerCount() === 1);
    await pushSnapshots(thread, 2);
    store.removeGuest("share_live", guest.id);
    server.endGuest("share_live", guest.id);
    expect(thread.follower.listenerCount()).toBe(0);
    // end() would send all queued snapshots and close the response cleanly.
    // destroy() drops the queue, so the response stops short.
    const rest = await reader.drain();
    expect(rest).not.toContain("\r\n0\r\n\r\n");
    expect(rest.length).toBeLessThan(3 * 3_000_000);
  });

  it("closes a stream instead of sending an event that is too big", async () => {
    const text = "x".repeat(STREAM_MAX_FRAME_BYTES / 2 + 10);
    const { server, store, threads } = await setup({ text });
    const stream = await listen(server, "share_live", { cookie: await signIn(server, "share_live", addGuest(store, "share_live", "Robin").secret) });
    expect(stream.response.status).toBe(200);
    await stream.finished;
    expect(stream.events).toEqual([]);
    await waitFor(() => threads.share_live!.follower.listenerCount() === 0);
  });

  it("gives one guest a few streams at most, so one guest cannot fill the server", async () => {
    const { server, store } = await setup();
    const cookie = await signIn(server, "share_live", addGuest(store, "share_live", "Robin").secret);
    const own = [];
    for (let index = 0; index < MAX_STREAMS_PER_GUEST; index += 1) {
      const stream = await listen(server, "share_live", { cookie });
      expect(stream.response.status).toBe(200);
      own.push(stream);
    }
    expect((await listen(server, "share_live", { cookie })).response.status).toBe(503);
    // Another guest is not affected.
    const other = await listen(server, "share_live", { cookie: await signIn(server, "share_live", addGuest(store, "share_live", "Sam").secret) });
    expect(other.response.status).toBe(200);
    other.close();
    // A closed tab frees its place.
    own[0]!.close();
    await own[0]!.finished;
    await waitFor(() => true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const again = await listen(server, "share_live", { cookie });
    expect(again.response.status).toBe(200);
    again.close();
    for (const stream of own) stream.close();
  });

  it("answers 503 when a share has no live updates, so the page keeps polling", async () => {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const status = shareStatus("share_poll", "view");
    await server.addShare(registration(status));
    const cookie = await signIn(server, status.id, addGuest(store, status.id, "Robin").secret);
    expect((await listen(server, status.id, { cookie })).response.status).toBe(503);
    expect((await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } })).status).toBe(200);
  });

  it("serves the stream through the Cloudflare way in", async () => {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const status = shareStatus("share_tunnel", "view");
    const thread = followedThread("tunnel");
    await server.addShare({ ...registration(status), follow: (listener, lastEventId) => thread.follower.join(listener, lastEventId) });
    const guest = addGuest(store, status.id, "Robin");
    const target = new URL(server.wayInTargets.custom!);
    const post = (path: string, body: string, headers: Record<string, string>) => new Promise<{ status: number; cookie: string }>((resolve, reject) => {
      const outgoing = httpRequest({ host: "127.0.0.1", port: Number(target.port), path, method: "POST", headers: { host: tunnelHost, "content-type": "application/json", origin: `https://${tunnelHost}`, ...headers } }, (incoming) => {
        incoming.resume();
        incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, cookie: String(incoming.headers["set-cookie"] ?? "").split(";", 1)[0]! }));
      });
      outgoing.on("error", reject);
      outgoing.end(body);
    });
    const redeemed = await post(`/s/${status.id}/api/redeem`, JSON.stringify({ invite: guest.secret }), { "cf-connecting-ip": "203.0.113.9" });
    expect(redeemed.status).toBe(200);
    const head = await new Promise<{ status: number; headers: Record<string, unknown>; first: string }>((resolve, reject) => {
      const outgoing = httpRequest({ host: "127.0.0.1", port: Number(target.port), path: `/s/${status.id}/api/stream`, headers: { host: tunnelHost, cookie: redeemed.cookie, "sec-fetch-site": "same-origin", "cf-connecting-ip": "203.0.113.9" } }, (incoming) => {
        let text = "";
        incoming.on("data", (chunk: Buffer) => {
          text += chunk.toString();
          if (text.includes("event: snapshot")) {
            resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, first: text });
            outgoing.destroy();
          }
        });
      });
      outgoing.on("error", (error) => { if (!String(error).includes("socket hang up")) reject(error); });
      outgoing.end();
    });
    expect(head.status).toBe(200);
    expect(head.headers["x-accel-buffering"]).toBe("no");
    expect(head.headers["cache-control"]).toBe("no-store, no-cache, no-transform");
    expect(head.first).toContain("retry: 3000");
    expect(head.first).toContain("tunnel");
  });
});

describe("guest chat", () => {
  async function setup(mode: "view" | "review" = "review") {
    const database = testDatabase();
    const store = createShareStore(database);
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const status = { ...shareStatus(`share_chat_${mode}`, mode), expiresAt: null };
    const stored = new Map<string, GuestMessage>();
    let hold: PromiseWithResolvers<void> | null = null;
    // Like the host: dedupe by client id, count only new sends, and read the
    // name from the guest record.
    const postMessage = vi.fn(async (input: GuestChatInput, _stillAllowed: () => boolean): Promise<GuestMessage | null> => {
      if (hold) await hold.promise;
      const key = `${input.guestId}|${input.clientId}`;
      const known = stored.get(key);
      if (known) return known;
      if (!input.admit()) return null;
      // The host writes nothing for a guest that is gone.
      const guest = store.listGuests(status.id).find((row) => row.id === input.guestId);
      if (!guest) throw new GuestAccessEndedError();
      const message: GuestMessage = { id: `gm_${stored.size + 1}`, role: "guest", text: input.text, html: "", createdAt: 1, name: guest.name, tone: 0 };
      stored.set(key, message);
      return message;
    });
    await server.addShare({ ...registration(status), postMessage });
    const url = shareUrl(server, status.id);
    const login = async (role: "viewer" | "reviewer" = "reviewer") => {
      const guest = addGuest(store, status.id, role);
      const redeemed = await redeem(server, status.id, guest.secret);
      expect(redeemed.status).toBe(200);
      const cookie = redeemed.headers.get("set-cookie")!.split(";", 1)[0]!;
      const state = await (await fetch(`${url}api/state`, { headers: { cookie } })).json() as { csrfToken: string; guest: { canMessage: boolean } };
      const headers = { cookie, "content-type": "application/json", "x-share-csrf": state.csrfToken, origin: server.localUrl };
      return { guestId: guest.id, cookie, state, headers };
    };
    let next = 0;
    const send = (headers: Record<string, string>, body: unknown = { text: "Hello", clientId: `c${(next += 1)}` }) =>
      fetch(`${url}api/message`, { method: "POST", headers, body: JSON.stringify(body) });
    return { database, store, server, status, url, postMessage, login, send, stored, setHold: (value: PromiseWithResolvers<void> | null) => { hold = value; } };
  }

  it("lets a reviewer send, with the name from the guest record", async () => {
    const { login, send, postMessage } = await setup();
    const reviewer = await login("reviewer");
    expect(reviewer.state.guest.canMessage).toBe(true);
    const response = await send(reviewer.headers, { text: "  Looks good  ", clientId: "first" });
    expect(response.status).toBe(200);
    const { message } = await response.json() as { message: GuestMessage };
    expect(message).toMatchObject({ role: "guest", name: "Pat reviewer", text: "Looks good" });
    const input = postMessage.mock.calls[0]![0];
    expect(input.guestId).toBe(reviewer.guestId);
    expect(input).not.toHaveProperty("name");
  });

  it("refuses a name or any other field from the request", async () => {
    const { login, send, postMessage } = await setup();
    const reviewer = await login("reviewer");
    expect((await send(reviewer.headers, { text: "Hi", clientId: "a", name: "Owner" })).status).toBe(400);
    expect((await send(reviewer.headers, { text: "x".repeat(2_001), clientId: "b" })).status).toBe(400);
    expect((await send(reviewer.headers, { text: "Hi", clientId: "bad id!" })).status).toBe(400);
    expect((await send(reviewer.headers, { text: "   ", clientId: "c" })).status).toBe(400);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("never lets a viewer send", async () => {
    const { login, send, postMessage } = await setup();
    const viewer = await login("viewer");
    expect(viewer.state.guest.canMessage).toBe(false);
    const response = await send(viewer.headers);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "This guest cannot send messages." });
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("never lets anyone send on a view share", async () => {
    const { login, send, postMessage } = await setup("view");
    const reviewer = await login("reviewer");
    expect(reviewer.state.guest.canMessage).toBe(false);
    expect((await send(reviewer.headers)).status).toBe(403);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("refuses a missing CSRF token, another origin, no session and a non-JSON body", async () => {
    const { login, send, url, server, postMessage } = await setup();
    const reviewer = await login("reviewer");
    expect((await send({ ...reviewer.headers, "x-share-csrf": "wrong" })).status).toBe(403);
    const { "x-share-csrf": _csrf, ...noCsrf } = reviewer.headers;
    expect((await send(noCsrf)).status).toBe(403);
    expect((await send({ ...reviewer.headers, origin: "https://attacker.example" })).status).toBe(403);
    const { cookie: _cookie, ...noCookie } = reviewer.headers;
    expect((await send(noCookie)).status).toBe(401);
    const plain = await fetch(`${url}api/message`, {
      method: "POST", headers: { ...reviewer.headers, "content-type": "text/plain" }, body: JSON.stringify({ text: "Hi", clientId: "p" }),
    });
    expect(plain.status).toBe(415);
    expect(server.localUrl).toBeTruthy();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("limits sends to ten a minute per guest", async () => {
    const { login, send } = await setup();
    const first = await login("reviewer");
    const second = await login("reviewer");
    for (let index = 0; index < CHAT_RATE_LIMIT; index += 1) expect((await send(first.headers)).status).toBe(200);
    const limited = await send(first.headers);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "Too many messages. Try again in a minute." });
    // Another guest has its own limit.
    expect((await send(second.headers)).status).toBe(200);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      expect((await send(first.headers)).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });

  it("stores a double send once and does not count it twice", async () => {
    const { login, send, stored } = await setup();
    const reviewer = await login("reviewer");
    const body = { text: "Once", clientId: "same-id" };
    const [one, two] = await Promise.all([send(reviewer.headers, body), send(reviewer.headers, body)]);
    expect([one.status, two.status]).toEqual([200, 200]);
    const ids = await Promise.all([one.json(), two.json()]).then((rows) => rows.map((row) => (row as { message: GuestMessage }).message.id));
    expect(ids[0]).toBe(ids[1]);
    expect(stored.size).toBe(1);
    for (let index = 0; index < CHAT_RATE_LIMIT - 1; index += 1) expect((await send(reviewer.headers)).status).toBe(200);
  });

  it("stops a removed guest at once, even while a send waits", async () => {
    const { login, send, database, status, setHold } = await setup();
    const reviewer = await login("reviewer");
    expect((await send(reviewer.headers)).status).toBe(200);
    const hold = Promise.withResolvers<void>();
    setHold(hold);
    const pending = send(reviewer.headers);
    await new Promise((resolve) => setTimeout(resolve, 50));
    database.prepare("DELETE FROM share_guests WHERE share_id = ? AND id = ?").run(status.id, reviewer.guestId);
    hold.resolve();
    setHold(null);
    expect((await pending).status).toBe(401);
    expect((await send(reviewer.headers)).status).toBe(401);
  });

  it("stops every send when the share ends, even while a send waits", async () => {
    const { login, send, server, status, setHold } = await setup();
    const reviewer = await login("reviewer");
    const hold = Promise.withResolvers<void>();
    setHold(hold);
    const pending = send(reviewer.headers);
    await new Promise((resolve) => setTimeout(resolve, 50));
    server.removeShare(status.id);
    hold.resolve();
    setHold(null);
    // The guest row is still there, so only the server's own check stops it.
    expect((await pending).status).toBe(401);
    expect((await send(reviewer.headers)).status).toBe(404);
  });

  it("stops a guest whose role changes to viewer", async () => {
    const { login, send, database, status } = await setup();
    const reviewer = await login("reviewer");
    database.prepare("UPDATE share_guests SET role = 'viewer' WHERE share_id = ? AND id = ?").run(status.id, reviewer.guestId);
    expect([401, 403]).toContain((await send(reviewer.headers)).status);
  });
});
