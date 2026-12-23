// @ts-expect-error jsdom ships no types, and this test needs only its constructor.
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { renderGuestPage } from "./guest-page.js";

type Call = { url: string; method: string };

function openPage(url: string) {
  const calls: Call[] = [];
  let redeemed = false;
  const dom: { window: Window & typeof globalThis } = new JSDOM(renderGuestPage(false, "https://share.example.test/og.png"), {
    url,
    runScripts: "dangerously",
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
        if (!redeemed) return json(401, { access: "invite" });
        return json(200, {
          share: { title: "Shared", mode: "view", expiresAt: 0, threadId: "thr_x" },
          thread: { status: "idle" },
          guest: { name: "Pat", role: "viewer", permissions: {} },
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
      expect(document.getElementById("guest-name")!.textContent).toBe("Pat · viewer");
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
