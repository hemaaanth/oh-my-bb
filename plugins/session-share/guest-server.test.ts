import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  capMap,
  createGuestServer,
  formatExpiryLabel,
  hashAccessCode,
  hashSecret,
  MAX_STREAMS_PER_GUEST,
  STREAM_MAX_FRAME_BYTES,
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
    lockedUntil: null,
    access: "password",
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

function codeFor(status: ShareStatus): string {
  return `${status.id}-code-1234`;
}

function registration(
  status: ShareStatus,
  feedback = vi.fn(async () => undefined),
): GuestShareRegistration {
  const { accessCode: _accessCode, localUrl: _localUrl, lockedUntil: _lockedUntil, ...publicShare } = status;
  return {
    id: status.id,
    wayIn: status.tunnelMode,
    accessCode: codeFor(status),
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

async function unlock(
  server: GuestServerHandle,
  shareId: string,
  accessCode: string,
) {
  return fetch(`${shareUrl(server, shareId)}api/unlock`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.localUrl },
    body: JSON.stringify({ accessCode }),
  });
}

describe("guest server", () => {
  it("isolates concurrent shares by unguessable path, code, and cookie", async () => {
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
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
    const openGraphImage = await fetch(`${shareUrl(server, first.id)}og.png`);
    expect(openGraphImage.status).toBe(200);
    expect(openGraphImage.headers.get("content-type")).toBe("image/png");
    expect(
      Buffer.from(await openGraphImage.arrayBuffer())
        .subarray(1, 4)
        .toString(),
    ).toBe("PNG");
    const imageHead = await fetch(`${shareUrl(server, first.id)}og.png`, {
      method: "HEAD",
    });
    expect(imageHead.status).toBe(200);
    expect(imageHead.headers.get("content-type")).toBe("image/png");
    expect(imageHead.headers.get("content-length")).toBe(
      openGraphImage.headers.get("content-length"),
    );
    const favicon = await fetch(`${server.localUrl}/favicon-32x32-dark.png`);
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get("content-type")).toBe("image/png");
    const landing = await fetch(`${server.localUrl}/`);
    expect(landing.status).toBe(200);
    expect(await landing.text()).toContain("AI chat session sharing");
    expect((await unlock(server, first.id, codeFor(second))).status).toBe(401);

    const firstUnlock = await unlock(server, first.id, codeFor(first));
    expect(firstUnlock.status).toBe(200);
    const firstCookie = firstUnlock.headers.get("set-cookie")!.split(";", 1)[0]!;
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

    const secondUnlock = await unlock(server, second.id, codeFor(second));
    expect(secondUnlock.status).toBe(200);
    server.removeShare(first.id);
    const unavailable = await fetch(shareUrl(server, first.id));
    expect(unavailable.status).toBe(404);
    expect(unavailable.headers.get("content-type")).toContain("text/html");
    const unavailableHead = await fetch(shareUrl(server, first.id), {
      method: "HEAD",
    });
    expect(unavailableHead.status).toBe(404);
    expect(unavailableHead.headers.get("content-type")).toContain("text/html");
    expect((await fetch(`${shareUrl(server, first.id)}og.png`)).status).toBe(404);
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
    expect((await fetch(`${shareUrl(server, expired.id)}og.png`)).status).toBe(410);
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

  it("keeps guest sessions and accepts persisted credentials after a viewer restart", async () => {
    const store = testStore();
    const firstServer = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(firstServer);
    const status = shareStatus("share_persisted", "view");
    status.expiresAt = null;
    const firstRegistration = registration(status);
    const credentials = await firstServer.addShare(firstRegistration);
    const unlocked = await unlock(firstServer, status.id, codeFor(status));
    expect(unlocked.status).toBe(200);
    const cookie = unlocked.headers.get("set-cookie")!.split(";", 1)[0]!;
    await firstServer.close();
    handles.splice(handles.indexOf(firstServer), 1);

    const restoredServer = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(restoredServer);
    const { accessCode: _accessCode, ...restoredRegistration } =
      firstRegistration;
    await restoredServer.addShare({
      ...restoredRegistration,
      accessCredentials: credentials,
    });

    // The guest who was signed in before the restart is still signed in.
    const state = await fetch(`${shareUrl(restoredServer, status.id)}api/state`, { headers: { cookie } });
    expect(state.status).toBe(200);
    expect(
      (await unlock(restoredServer, status.id, codeFor(status))).status,
    ).toBe(200);
  });

  describe("invites", () => {
    function inviteRegistration(status: ShareStatus, feedback = vi.fn(async () => undefined)) {
      const { accessCode: _accessCode, ...rest } = registration(status, feedback);
      return rest;
    }

    function addGuest(store: ReturnType<typeof testStore>, shareId: string, role: "viewer" | "reviewer") {
      const secret = `${shareId}-${role}-secret-value-0123456789abcdef`;
      const id = `guest-${role}-${shareId.replace(/_/g, "-")}`;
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

    it("logs refused redeems, unreadable, non-JSON and rate-limited ones too, one row per reason in a flood", async () => {
      const onAudit = vi.fn();
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn(), onAudit });
      handles.push(server);
      const status = shareStatus("share_redeem_flood", "review");
      status.access = "invite";
      await server.addShare(inviteRegistration(status));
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
      const rows = onAudit.mock.calls.map(([, entry]) => entry as { event: string; reason: string });
      expect(rows.every((row) => row.event === "redeem_refused")).toBe(true);
      expect(rows.map((row) => row.reason).sort()).toEqual(["link unknown or already used", "not JSON", "too many attempts", "unreadable request"]);
      expect(JSON.stringify(onAudit.mock.calls)).not.toContain("wrong-invite-secret");
    });

    it("serves the page shell without spending the invite, then redeems it once", async () => {
      const store = testStore();
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const status = shareStatus("share_invite", "review");
      status.access = "invite";
      await server.addShare(inviteRegistration(status));
      const guest = addGuest(store, status.id, "reviewer");

      // Opening the link is a plain GET. The secret is in the fragment, so the server never sees it.
      const page = await fetch(shareUrl(server, status.id));
      expect(page.status).toBe(200);
      expect(page.headers.get("set-cookie")).toBeNull();
      expect(store.listGuests(status.id)[0]!.redeemedAt).toBeNull();

      const noSession = await fetch(`${shareUrl(server, status.id)}api/state`);
      expect(noSession.status).toBe(401);
      expect(await noSession.json()).toMatchObject({ access: "invite" });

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
      // Invite shares have no access code.
      expect((await unlock(server, status.id, "anything")).status).toBe(403);
    });

    it("still sends the cookie when clearing old attempts fails after a redeem", async () => {
      const store = testStore();
      const server = await createGuestServer({ port: 0, store, log: vi.fn() });
      handles.push(server);
      const status = shareStatus("share_invite_clear", "view");
      status.access = "invite";
      await server.addShare(inviteRegistration(status));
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
      status.access = "invite";
      await server.addShare(inviteRegistration(status));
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
      await server.addShare(inviteRegistration(first));
      await server.addShare(inviteRegistration(second));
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
      await server.addShare(inviteRegistration(status, feedback));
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
      await server.addShare(inviteRegistration(status));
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
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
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

    const unlocked = await unlock(server, review.id, codeFor(review));
    const cookie = unlocked.headers.get("set-cookie")!.split(";", 1)[0]!;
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
    // The host gets this guest session's own participant, so it moves only this guest.
    expect(navigate).toHaveBeenCalledWith(
      "http://127.0.0.1:3000/settings",
      expect.stringMatching(/^[0-9a-f]{64}$/),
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
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
    handles.push(server);
    const feedback = vi.fn(async () => undefined);
    const status = { ...shareStatus("share_permissions", "review"), expiresAt: null };
    await server.addShare(registration(status, feedback));
    const response = await unlock(server, status.id, codeFor(status));
    const cookie = response.headers.get("set-cookie")!.split(";", 1)[0]!;
    expect(response.headers.get("set-cookie")).toMatch(/HttpOnly; Secure; SameSite=Strict/);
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
    const plainText = await fetch(`${shareUrl(server, status.id)}api/unlock`, {
      method: "POST", headers: { "content-type": "text/plain", origin: server.localUrl }, body: JSON.stringify({ accessCode: codeFor(status) }),
    });
    expect(plainText.status).toBe(415);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 4 * 60 * 60 * 1_000 + 1);
    try {
      expect((await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } })).status).toBe(401);
    } finally {
      clock.mockRestore();
    }
  });

  it("answers 403, not 500, when Pinpoint refuses a guest action", async () => {
    const log = vi.fn();
    const onAudit = vi.fn();
    const server = await createGuestServer({ port: 0, store: testStore(), log, onAudit });
    handles.push(server);
    const feedback = vi.fn(async () => {
      throw Object.assign(new Error("This guest cannot change that annotation."), { code: "forbidden" });
    });
    const status = shareStatus("share_forbidden", "review");
    await server.addShare(registration(status, feedback));
    const response = await unlock(server, status.id, codeFor(status));
    const cookie = response.headers.get("set-cookie")!.split(";", 1)[0]!;
    const state = guestStateSchema.parse(await (await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } })).json());
    const refused = await fetch(`${shareUrl(server, status.id)}api/feedback`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-share-csrf": state.csrfToken, origin: server.localUrl },
      body: JSON.stringify({ intent: { id: "pp_other", action: "reply", text: "Mine now" } }),
    });
    expect(refused.status).toBe(403);
    expect(feedback).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    // The audit row names the guest that was refused.
    expect(onAudit).toHaveBeenCalledWith(status.id, expect.objectContaining({
      event: "refused", reason: "Pinpoint refused", guestName: expect.any(String),
    }));
  });

  it("reserves the attempt budget before concurrent password checks", async () => {
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
    handles.push(server);
    const status = shareStatus("share_attempts", "view");
    await server.addShare(registration(status));
    const responses = await Promise.all(Array.from({ length: 13 }, () => unlock(server, status.id, "incorrect")));
    expect(responses.filter((response) => response.status === 401)).toHaveLength(12);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(1);
    expect((await unlock(server, status.id, codeFor(status))).status).toBe(429);
  });
  it("enforces GET-only resource capabilities and fails closed on legacy or unsafe preparation", async () => {
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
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
    const unlocked = await unlock(server, status.id, codeFor(status));
    const cookie = unlocked.headers.get("set-cookie")!.split(";", 1)[0]!;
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
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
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
    const unlocked = await unlock(server, status.id, codeFor(status));
    const cookie = unlocked.headers.get("set-cookie")!.split(";", 1)[0]!;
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
    const other = await unlock(server, status.id, codeFor(status));
    const otherCookie = other.headers.get("set-cookie")!.split(";", 1)[0]!;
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

  it("ends access when a share is rotated or revoked while a read waits", async () => {
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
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
      const cookie = (await unlock(server, review.id, codeFor(review))).headers.get("set-cookie")!.split(";", 1)[0]!;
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

    // Rotate while every read waits.
    let session = await login();
    hold = Promise.withResolvers<void>();
    let pending = requests(session);
    await new Promise((resolve) => setTimeout(resolve, 100));
    server.replaceAccessCredentials(review.id, await hashAccessCode(codeFor(review)));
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
    const accessCredentials = await hashAccessCode("capped-code-1234");
    const add = (index: number) => {
      const { accessCode: _accessCode, ...rest } = registration(shareStatus(`share_cap_${index}`, "view"));
      return server.addShare({ ...rest, accessCredentials });
    };
    for (let index = 0; index < 200; index += 1) await add(index);
    await expect(add(200)).rejects.toThrow(/Too many live shared sessions/);
    // Re-adding a live share replaces it and is not a new entry.
    await expect(add(0)).resolves.toBeDefined();
    server.removeShare("share_cap_1");
    await expect(add(200)).resolves.toBeDefined();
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

    function tunnelUnlock(server: GuestServerHandle, shareId: string, accessCode: string, clientIp: string) {
      return raw(server, `/s/${shareId}/api/unlock`, {
        method: "POST",
        headers: {
          host: tunnelHost,
          origin: `https://${tunnelHost}`,
          "cf-connecting-ip": clientIp,
          "content-type": "application/json",
        },
        body: JSON.stringify({ accessCode }),
      });
    }

    it("ignores forged forwarding headers and refuses unknown hosts", async () => {
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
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
      expect(page.text).toContain(`content="${server.localUrl}/s/${status.id}/og.png"`);

      const tunnelPage = await raw(server, `/s/${status.id}/`, {
        headers: { host: tunnelHost, "x-forwarded-host": "evil.example" },
      });
      expect(tunnelPage.text).toContain(`content="https://${tunnelHost}/s/${status.id}/og.png"`);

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
        forged.push(await raw(server, `/s/${status.id}/api/unlock`, {
          listener: "local",
          method: "POST",
          headers: {
            host: localHost,
            origin: server.localUrl,
            "cf-connecting-ip": `203.0.113.${index}`,
            "x-forwarded-for": `198.51.100.${index}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ accessCode: "incorrect" }),
        }));
      }
      expect(forged.slice(0, 12).every((response) => response.status === 401)).toBe(true);
      expect(forged[12]?.status).toBe(429);

      // On the tunnel host the Cloudflare edge sets cf-connecting-ip, so each guest has its own budget.
      expect((await tunnelUnlock(server, status.id, codeFor(status), "203.0.113.200")).status).toBe(200);
    });

    it("refuses every POST, including unlock, without a matching Origin", async () => {
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
      handles.push(server);
      const status = shareStatus("share_origin", "view");
      await server.addShare(registration(status));
      const endpoint = `${shareUrl(server, status.id)}api/unlock`;
      const body = JSON.stringify({ accessCode: codeFor(status) });
      const missing = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body });
      expect(missing.status).toBe(403);
      expect(missing.headers.get("set-cookie")).toBeNull();
      const wrong = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json", origin: `https://${tunnelHost}` }, body,
      });
      expect(wrong.status).toBe(403);
      const tunnelWithLocalOrigin = await raw(server, `/s/${status.id}/api/unlock`, {
        method: "POST",
        headers: { host: tunnelHost, origin: server.localUrl, "content-type": "application/json" },
        body,
      });
      expect(tunnelWithLocalOrigin.status).toBe(403);
      expect((await unlock(server, status.id, codeFor(status))).status).toBe(200);
    });

    it("locks a share after repeated wrong codes, tells the owner, and unlocks on rotate", async () => {
      const onLockout = vi.fn();
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn(), onLockout });
      handles.push(server);
      const status = { ...shareStatus("share_lockout", "view"), expiresAt: null };
      await server.addShare(registration(status));
      const before = await tunnelUnlock(server, status.id, codeFor(status), "198.51.100.250");
      const oldCookie = String(before.headers["set-cookie"]).split(";", 1)[0]!;

      // Spread across many addresses so no per-client budget is hit first.
      const wrong = await Promise.all(
        Array.from({ length: 30 }, (_, index) => tunnelUnlock(server, status.id, "incorrect", `198.51.100.${index}`)),
      );
      expect(wrong.every((response) => response.status === 401)).toBe(true);
      expect(onLockout).toHaveBeenCalledTimes(1);
      expect(onLockout).toHaveBeenCalledWith(status.id, expect.any(Number));

      const refused = await tunnelUnlock(server, status.id, codeFor(status), "192.0.2.1");
      expect(refused.status).toBe(429);
      expect(JSON.parse(refused.text)).toEqual({
        error: "This link is locked after too many wrong codes. Ask the owner for a new code.",
      });

      const credentials = await hashAccessCode("fresh-code-9999");
      expect(server.replaceAccessCredentials(status.id, credentials)).toBe(true);
      expect(server.replaceAccessCredentials("share_missing", credentials)).toBe(false);
      expect((await tunnelUnlock(server, status.id, codeFor(status), "192.0.2.2")).status).toBe(401);
      expect((await tunnelUnlock(server, status.id, "fresh-code-9999", "192.0.2.3")).status).toBe(200);
      const oldSession = await raw(server, `/s/${status.id}/api/state`, { headers: { host: tunnelHost, cookie: oldCookie } });
      expect(oldSession.status).toBe(401);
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
            statuses.push((await unlock(server, status.id, "incorrect")).status);
          }
          expect(statuses.slice(0, 12)).toEqual(Array(12).fill(401));
          expect(statuses[12]).toBe(429);
          offset += 10 * 60 * 1_000 + 1;
        }
      } finally {
        clock.mockRestore();
      }
    });

    it("counts only verified wrong codes toward the share lock", async () => {
      const onLockout = vi.fn();
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn(), onLockout });
      handles.push(server);
      const status = { ...shareStatus("share_verified", "view"), expiresAt: null };
      await server.addShare(registration(status));
      const wrong = await Promise.all(
        Array.from({ length: 29 }, (_, index) => tunnelUnlock(server, status.id, "incorrect", `198.51.100.${index}`)),
      );
      expect(wrong.every((response) => response.status === 401)).toBe(true);
      expect((await tunnelUnlock(server, status.id, codeFor(status), "192.0.2.10")).status).toBe(200);
      expect(onLockout).not.toHaveBeenCalled();
      expect((await tunnelUnlock(server, status.id, codeFor(status), "192.0.2.11")).status).toBe(200);
      // The 30th real failure locks.
      expect((await tunnelUnlock(server, status.id, "incorrect", "192.0.2.12")).status).toBe(401);
      expect(onLockout).toHaveBeenCalledTimes(1);
    });

    it("does not lock when 30 guests send the right code at once", async () => {
      const onLockout = vi.fn();
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn(), onLockout });
      handles.push(server);
      const status = { ...shareStatus("share_crowd", "view"), expiresAt: null };
      await server.addShare(registration(status));
      const right = await Promise.all(
        Array.from({ length: 30 }, (_, index) => tunnelUnlock(server, status.id, codeFor(status), `198.51.100.${index}`)),
      );
      expect(right.map((response) => response.status)).toEqual(Array(30).fill(200));
      expect(onLockout).not.toHaveBeenCalled();
      expect((await tunnelUnlock(server, status.id, codeFor(status), "192.0.2.20")).status).toBe(200);
    });

    it("refuses parallel guesses above the burst limit", async () => {
      const onLockout = vi.fn();
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn(), onLockout });
      handles.push(server);
      const status = { ...shareStatus("share_burst", "view"), expiresAt: null };
      await server.addShare(registration(status));
      const guesses = await Promise.all(
        Array.from({ length: 40 }, (_, index) => tunnelUnlock(server, status.id, "incorrect", `198.51.100.${index}`)),
      );
      expect(guesses.filter((response) => response.status === 401)).toHaveLength(30);
      expect(guesses.filter((response) => response.status === 429)).toHaveLength(10);
      expect(onLockout).toHaveBeenCalledTimes(1);
    });

    function stalledUnlock(server: GuestServerHandle, shareId: string, clientIp: string) {
      const outgoing = httpRequest({
        host: "127.0.0.1",
        port: Number(new URL(server.wayInTargets.custom!).port),
        method: "POST",
        path: `/s/${shareId}/api/unlock`,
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
      outgoing.write('{"accessCode":"');
      return { status, outgoing };
    }

    it("does not let stalled unlock bodies hold the burst limit", async () => {
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
      handles.push(server);
      const status = { ...shareStatus("share_stalled", "view"), expiresAt: null };
      await server.addShare(registration(status));
      const stalled = Array.from({ length: 30 }, (_, index) => stalledUnlock(server, status.id, `198.51.100.${index}`));
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect((await tunnelUnlock(server, status.id, codeFor(status), "203.0.113.20")).status).toBe(200);
        // A rotate while the bodies stall leaves no slot behind.
        const rotated = await hashAccessCode("rotated-code-1234");
        expect(server.replaceAccessCredentials(status.id, rotated)).toBe(true);
        expect((await tunnelUnlock(server, status.id, "rotated-code-1234", "203.0.113.21")).status).toBe(200);
      } finally {
        for (const request of stalled) request.outgoing.destroy();
      }
    });

    it("ends an unlock whose body does not arrive in time", async () => {
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn(), unlockBodyTimeoutMs: 200 });
      handles.push(server);
      const status = { ...shareStatus("share_slow_body", "view"), expiresAt: null };
      await server.addShare(registration(status));
      const stalled = stalledUnlock(server, status.id, "198.51.100.1");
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
      const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
      handles.push(server);
      const first = shareStatus("share_host_first", "view");
      const second = shareStatus("share_host_second", "view");
      const otherHost = "other-guest.example.com";
      await server.addShare(registration(first));
      await server.addShare({ ...registration(second), publicHost: () => otherHost });

      // A direct loopback request cannot claim the tunnel identity.
      const forged = await raw(server, `/s/${first.id}/api/unlock`, {
        listener: "local",
        method: "POST",
        headers: {
          host: tunnelHost,
          origin: `https://${tunnelHost}`,
          "cf-connecting-ip": "203.0.113.9",
          "content-type": "application/json",
        },
        body: JSON.stringify({ accessCode: codeFor(first) }),
      });
      expect(forged.status).toBe(421);
      expect(forged.headers["set-cookie"]).toBeUndefined();

      // One share's public host does not open another share.
      expect((await raw(server, `/s/${first.id}/`, { headers: { host: otherHost } })).status).toBe(421);
      expect((await raw(server, `/s/${second.id}/`, { headers: { host: tunnelHost } })).status).toBe(421);
      expect((await raw(server, `/s/${second.id}/`, { headers: { host: otherHost } })).status).toBe(200);
      expect((await tunnelUnlock(server, first.id, codeFor(first), "203.0.113.10")).status).toBe(200);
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
      const firstImage = Buffer.from(await (await fetch(`${shareUrl(server, first.id)}og.png`)).arrayBuffer());
      const secondImage = Buffer.from(await (await fetch(`${shareUrl(server, second.id)}og.png`)).arrayBuffer());
      expect(firstImage.equals(secondImage)).toBe(true);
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
    status.access = "invite";
    const { accessCode: _accessCode, ...rest } = registration(status);
    await server.addShare({ ...rest, publicHost: () => publicHost });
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
    status.access = "invite";
    const { accessCode: _accessCode, ...rest } = registration(status);
    await server.addShare({ ...rest, publicHost: () => publicHost });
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
      status.access = "invite";
      if (options.expiresInMs !== undefined) status.expiresAt = Date.now() + options.expiresInMs;
      const thread = followedThread(options.text ?? `Thread of ${shareId}`);
      threads[shareId] = thread;
      const { accessCode: _accessCode, ...rest } = registration(status);
      await server.addShare({ ...rest, follow: (listener, lastEventId) => thread.follower.join(listener, lastEventId) });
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
    const onAudit = vi.fn();
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn(), onAudit });
    handles.push(server);
    const status = shareStatus("share_live", "view");
    status.access = "invite";
    const thread = followedThread("secret thread");
    const { accessCode: _accessCode, ...rest } = registration(status);
    await server.addShare({ ...rest, follow: (listener, lastEventId) => thread.follower.join(listener, lastEventId) });
    const cookie = await signIn(server, "share_live", addGuest(store, "share_live", "Robin").secret);

    expect((await listen(server, "share_live")).response.status).toBe(401);
    expect((await listen(server, "share_live", { cookie: "bb_session_share=not-a-session" })).response.status).toBe(401);
    expect((await listen(server, "share_live", { cookie, origin: "https://evil.example" })).response.status).toBe(403);
    expect((await listen(server, "share_live", { cookie, "sec-fetch-site": "cross-site" })).response.status).toBe(403);
    expect(onAudit).toHaveBeenCalledWith("share_live", expect.objectContaining({ event: "refused", reason: "wrong origin" }));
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

  it("closes a password guest's stream when the code rotates", async () => {
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
    handles.push(server);
    const status = shareStatus("share_rotate", "view");
    const thread = followedThread("rotating");
    await server.addShare({ ...registration(status), follow: (listener, lastEventId) => thread.follower.join(listener, lastEventId) });
    const cookie = (await unlock(server, status.id, codeFor(status))).headers.get("set-cookie")!.split(";", 1)[0]!;
    const stream = await listen(server, status.id, { cookie });
    await waitFor(() => stream.events.length === 1);
    server.replaceAccessCredentials(status.id, await hashAccessCode("a-new-code-5678"));
    await stream.finished;
    expect(stream.events.at(-1)!.event).toBe("ended");
    expect((await listen(server, status.id, { cookie })).response.status).toBe(401);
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
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
    handles.push(server);
    const status = shareStatus("share_poll", "view");
    await server.addShare(registration(status));
    const cookie = (await unlock(server, status.id, codeFor(status))).headers.get("set-cookie")!.split(";", 1)[0]!;
    expect((await listen(server, status.id, { cookie })).response.status).toBe(503);
    expect((await fetch(`${shareUrl(server, status.id)}api/state`, { headers: { cookie } })).status).toBe(200);
  });

  it("serves the stream through the Cloudflare way in", async () => {
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn() });
    handles.push(server);
    const status = shareStatus("share_tunnel", "view");
    status.access = "invite";
    const thread = followedThread("tunnel");
    const { accessCode: _accessCode, ...rest } = registration(status);
    await server.addShare({ ...rest, follow: (listener, lastEventId) => thread.follower.join(listener, lastEventId) });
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
