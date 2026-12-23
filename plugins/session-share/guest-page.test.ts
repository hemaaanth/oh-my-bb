// @ts-expect-error jsdom ships no types, and this test needs only its constructor.
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { renderGuestPage } from "./guest-page.js";

type Call = { url: string; method: string };

// `signedInAs` is a guest whose session this browser already holds.
function openPage(url: string, signedInAs: { name: string; role: string } | null = null, failStatesAfterRedeem = 0) {
  const calls: Call[] = [];
  let redeemed = false;
  const dom: { window: Window & typeof globalThis } = new JSDOM(renderGuestPage(false, "https://share.example.test/og.png"), {
    url,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(window: Window & typeof globalThis) {
      window.matchMedia = (() => ({ matches: false })) as never;
      window.scrollTo = vi.fn() as never;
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
          messages: [],
          maxSeq: 0,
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
      expect(document.getElementById("guest-name")!.textContent).toBe("Pat · reviewer");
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
      expect(document.getElementById("guest-name")!.textContent).toBe("Pat · reviewer");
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
      expect(document.getElementById("guest-name")!.textContent).toBe("Sam · viewer");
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
      await vi.waitFor(() => expect(dom.window.document.getElementById("guest-name")!.textContent).toBe("Pat · reviewer"), { timeout: 3_000 });
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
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
