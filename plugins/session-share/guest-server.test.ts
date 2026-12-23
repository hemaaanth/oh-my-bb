import { request as httpRequest } from "node:http";
import { dirname } from "node:path";
import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  capMap,
  createGuestServer,
  formatExpiryLabel,
  hashAccessCode,
  hashSecret,
  type GuestServerHandle,
  type GuestShareRegistration,
} from "./guest-server.js";
import type { ShareStatus } from "./contract.js";
import Database from "better-sqlite3";
import { SHARE_MIGRATIONS, createShareStore } from "./share-store.js";
import { PREVIEW_ERROR_HEADERS, PREVIEW_SANDBOX, preparedPreviewSchema } from "./preview-contract.js";

const tunnelHost = "guest-test.trycloudflare.com";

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
    tunnelMode: "quick",
    publicUrl: `https://example.trycloudflare.com/s/${id}/`,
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
      store.addGuest({ id, shareId, name: `Pat ${role}`, role, login: null, createdAt: 1, redeemedAt: null, inviteHash: hashSecret(secret) });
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
      const port = Number(new URL(options.listener === "local" ? server.localUrl : server.wayInTargets.quick!).port);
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

      const tunnelLoopbackHost = new URL(server.wayInTargets.quick!).host;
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
        port: Number(new URL(server.wayInTargets.quick!).port),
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
      const otherHost = "other-guest.trycloudflare.com";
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
  const nodeHost = "node.example.ts.net";
  type WayIn = "quick" | "custom" | "funnel" | "serve";
  const waysIn: WayIn[] = ["quick", "custom", "funnel", "serve"];

  /**
   * Send a raw request to one listener, over TCP or the Unix socket. The Host
   * is what each front sends: Cloudflare keeps the public host, real Tailscale
   * sends `localhost` to a Unix socket, and the owner uses the loopback address.
   */
  function send(
    server: GuestServerHandle,
    wayIn: WayIn | "local",
    path: string,
    options: { method?: string; headers?: Record<string, string | string[]>; body?: string } = {},
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
    const target = wayIn === "local" ? server.localUrl : server.wayInTargets[wayIn]!;
    const where = target.startsWith("unix:")
      ? { socketPath: target.slice("unix:".length) }
      : { host: "127.0.0.1", port: Number(new URL(target).port) };
    const host = wayIn === "local" ? new URL(target).host : target.startsWith("unix:") ? "localhost" : nodeHost;
    return new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        { ...where, path, method: options.method ?? "GET", headers: { host, ...options.headers } },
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

  async function setup() {
    const onAudit = vi.fn();
    const store = testStore();
    const server = await createGuestServer({ port: 0, store, log: vi.fn(), onAudit });
    handles.push(server);
    const ids = {} as Record<WayIn, string>;
    for (const wayIn of waysIn) {
      const status = shareStatus(`share_${wayIn}`, "review");
      status.access = "invite";
      status.tunnelMode = wayIn;
      const { accessCode: _accessCode, ...rest } = registration(status);
      // Every share uses the same host, so only the way in tells them apart.
      await server.addShare({ ...rest, publicHost: () => nodeHost });
      // A login guest on every share: only the Serve listener may read it.
      store.addGuest({
        id: `guest-${wayIn}`, shareId: status.id, name: "Pat", role: "reviewer", login: "pat@example.com",
        createdAt: 1, redeemedAt: null, inviteHash: hashSecret(`unused-${wayIn}-0123456789abcdef0123456789`),
      });
      ids[wayIn] = status.id;
    }
    const audits = () => onAudit.mock.calls.map(([shareId, entry]) => ({ shareId, ...(entry as object) }) as {
      shareId: string; event: string; guestName: string | null; reason: string;
    });
    return { server, store, ids, audits };
  }

  const pat = { "tailscale-user-login": "pat@example.com" };

  it("answers a share only on the listener of its own way in", async () => {
    const { server, ids } = await setup();
    for (const listener of waysIn) {
      for (const wayIn of waysIn) {
        const page = await send(server, listener, `/s/${ids[wayIn]}/`, { headers: pat });
        expect(page.status, `${wayIn} share on the ${listener} listener`).toBe(listener === wayIn ? 200 : 404);
        const state = await send(server, listener, `/s/${ids[wayIn]}/api/state`, { headers: pat });
        if (listener !== wayIn) expect(state.status).toBe(404);
      }
    }
  });

  it("never reads a Tailscale login sent through Cloudflare or Funnel", async () => {
    const { server, ids } = await setup();
    for (const wayIn of ["quick", "custom", "funnel"] as const) {
      const state = await send(server, wayIn, `/s/${ids[wayIn]}/api/state`, {
        headers: { ...pat, "tailscale-user-name": "Pat", "tailscale-user-profile-pic": "https://example.com/p.png" },
      });
      expect(state.status, wayIn).toBe(401);
      expect(state.headers["set-cookie"], wayIn).toBeUndefined();
      expect(state.text).not.toContain(`Shared ${ids[wayIn]}`);
    }
  });

  it("lets a listed login in on Serve, case-insensitively, with a session cookie", async () => {
    const { server, ids, audits } = await setup();
    const state = await send(server, "serve", `/s/${ids.serve}/api/state`, {
      headers: { "tailscale-user-login": "Pat@Example.COM" },
    });
    expect(state.status).toBe(200);
    expect(JSON.parse(state.text).guest).toMatchObject({ name: "Pat", role: "reviewer" });
    expect(String(state.headers["set-cookie"])).toContain("HttpOnly");
    expect(audits()).toContainEqual(expect.objectContaining({ shareId: ids.serve, event: "joined", reason: "Tailscale login" }));
  });

  it("fails closed on a missing, empty, malformed, repeated or Funnel-marked login", async () => {
    const { server, ids, audits } = await setup();
    const cases: Array<[Record<string, string | string[]>, string]> = [
      [{}, "no Tailscale login"],
      [{ "tailscale-user-login": "" }, "empty Tailscale login"],
      [{ "tailscale-user-login": "pat" }, "malformed Tailscale login"],
      [{ "tailscale-user-login": "pat@example.com\u00e9" }, "malformed Tailscale login"],
      [{ "tailscale-user-login": ["pat@example.com", "sam@example.com"] }, "malformed Tailscale login"],
      [{ ...pat, "tailscale-funnel-request": "?1" }, "Funnel request on the tailnet way in"],
    ];
    for (const [headers, reason] of cases) {
      const state = await send(server, "serve", `/s/${ids.serve}/api/state`, { headers });
      expect(state.status, reason).toBe(403);
      expect(state.headers["set-cookie"]).toBeUndefined();
      expect(audits().at(-1)).toMatchObject({ shareId: ids.serve, event: "refused", reason });
    }
    // The landing page needs a login too.
    expect((await send(server, "serve", "/")).status).toBe(403);
  });

  it("refuses an unlisted login with 403 and an activity row", async () => {
    const { server, ids, audits } = await setup();
    const state = await send(server, "serve", `/s/${ids.serve}/api/state`, {
      headers: { "tailscale-user-login": "sam@example.com" },
    });
    expect(state.status).toBe(403);
    expect(audits()).toContainEqual(expect.objectContaining({
      shareId: ids.serve, event: "refused", guestName: "sam@example.com", reason: "login not on the list",
    }));
  });

  it("refuses invite and password unlocks on Serve", async () => {
    const { server, ids, audits } = await setup();
    for (const route of ["api/redeem", "api/unlock"]) {
      const response = await send(server, "serve", `/s/${ids.serve}/${route}`, {
        method: "POST",
        headers: { ...pat, "content-type": "application/json", origin: `https://${nodeHost}` },
        body: JSON.stringify({ invite: `unused-serve-0123456789abcdef0123456789`, accessCode: "x" }),
      });
      expect(response.status, route).toBe(403);
      // Refused before any session or cookie, even for a listed login.
      expect(response.headers["set-cookie"], route).toBeUndefined();
    }
    expect(audits().some((entry) => entry.event === "joined")).toBe(false);
  });

  it("binds a session to the listener it was made on, loopback included", async () => {
    const { server, store, ids } = await setup();
    const listeners = ["local", ...waysIn] as const;
    for (const wayIn of waysIn) {
      for (const madeOn of listeners) {
        // The cookie token and its hashes, as the server makes them.
        const token = `token-${wayIn}-${madeOn}-0123456789abcdef`;
        const proxyHash = hashSecret(hashSecret(`proxy:${token}`).toString("base64url"));
        store.createGuestSession({
          shareId: ids[wayIn], guestId: `guest-${wayIn}`, tokenHash: hashSecret(token), proxyHash,
          expiresAt: Date.now() + 60_000, listener: madeOn,
        }, Date.now());
        const cookie = `bb_session_share=${token}`;
        for (const sentOn of listeners) {
          const label = `${wayIn} share, session made on ${madeOn}, sent on ${sentOn}`;
          const state = await send(server, sentOn, `/s/${ids[wayIn]}/api/state`, { headers: { cookie, ...pat } });
          if (sentOn !== "local" && sentOn !== wayIn) expect(state.status, label).toBe(404);
          else if (sentOn === madeOn) {
            expect(state.status, label).toBe(200);
            expect(state.headers["set-cookie"], label).toBeUndefined();
          } else if (sentOn === "serve") {
            // Serve ignores the cookie and lets the listed login in with a new session.
            expect(state.status, label).toBe(200);
            expect(String(state.headers["set-cookie"]), label).not.toContain(token);
          } else expect(state.status, label).toBe(401);
        }
      }
    }
  });

  it("ends a tailnet guest's access at once when they are removed", async () => {
    const { server, store, ids } = await setup();
    const first = await send(server, "serve", `/s/${ids.serve}/api/state`, { headers: pat });
    expect(first.status).toBe(200);
    const cookie = String(first.headers["set-cookie"]).split(";")[0]!;
    const again = await send(server, "serve", `/s/${ids.serve}/api/state`, { headers: { ...pat, cookie } });
    expect(again.status).toBe(200);
    expect(again.headers["set-cookie"]).toBeUndefined();
    expect(store.removeGuest(ids.serve, "guest-serve")).toBe(true);
    server.endGuest(ids.serve, "guest-serve");
    const after = await send(server, "serve", `/s/${ids.serve}/api/state`, { headers: { ...pat, cookie } });
    expect(after.status).toBe(403);
  });

  it("does not let another login reuse a tailnet guest's cookie", async () => {
    const { server, ids } = await setup();
    const first = await send(server, "serve", `/s/${ids.serve}/api/state`, { headers: pat });
    const cookie = String(first.headers["set-cookie"]).split(";")[0]!;
    const other = await send(server, "serve", `/s/${ids.serve}/api/state`, {
      headers: { "tailscale-user-login": "sam@example.com", cookie },
    });
    expect(other.status).toBe(403);
  });

  it.skipIf(process.platform === "win32")("listens for Funnel and Serve on 0600 Unix sockets", async () => {
    const { stat } = await import("node:fs/promises");
    const { server } = await setup();
    for (const wayIn of ["funnel", "serve"] as const) {
      const path = server.wayInTargets[wayIn]!.slice("unix:".length);
      const info = await stat(path);
      expect(info.isSocket()).toBe(true);
      expect(info.mode & 0o777).toBe(0o600);
      expect(info.uid).toBe(process.getuid?.());
      // The socket is made before chmod, inside a 0700 directory of the BB user.
      const directory = await stat(dirname(path));
      expect(directory.mode & 0o777).toBe(0o700);
      expect(directory.uid).toBe(process.getuid?.());
    }
  });

  it("opens a listener only for a way in in use, and closes it on request", async () => {
    const server = await createGuestServer({ port: 0, store: testStore(), log: vi.fn() });
    handles.push(server);
    expect(server.wayInTargets).toEqual({ quick: null, custom: null, funnel: null, serve: null });
    const status = shareStatus("share_lazy", "review");
    status.access = "invite";
    status.tunnelMode = "serve";
    const { accessCode: _accessCode, ...rest } = registration(status);
    await server.addShare({ ...rest, publicHost: () => nodeHost });
    const targets = server.wayInTargets;
    expect(targets).toMatchObject({ quick: null, custom: null, funnel: null });
    expect(targets.serve).toMatch(/^unix:\/.+\/serve\.sock$/);
    await server.closeWayIn("serve");
    expect(server.wayInTargets.serve).toBeNull();
    await expect(send(server, "local", "/")).resolves.toMatchObject({ status: expect.any(Number) });
  });
});
