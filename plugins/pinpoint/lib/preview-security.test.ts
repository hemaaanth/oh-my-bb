import { describe, expect, it } from "vitest";
import { previewHeaders, previewResourceSource } from "./preview-security";
import { PREVIEW_SANDBOX } from "./protocol";

const TOKEN = "a".repeat(64);
const ORIGIN = "https://app.example.test";

function policy(base: string): Map<string, string[]> {
  const csp = previewHeaders({ origin: ORIGIN, resourceOrigins: new Set() }, base)["content-security-policy"]!;
  return new Map(csp.split("; ").map((part) => {
    const [name, ...sources] = part.split(" ");
    return [name!, sources];
  }));
}

/** CSP Level 3 host-source match: a path ending in `/` is a prefix; any other path is exact. */
function sourceAllows(source: string, href: string): boolean {
  if (!/^https?:\/\//.test(source)) return false;
  const src = new URL(source);
  const url = new URL(href);
  if (src.origin !== url.origin) return false;
  if (!/^https?:\/\/[^/]+\//.test(source)) return true; // Origin-only source.
  if (src.pathname.endsWith("/")) return url.pathname.startsWith(src.pathname);
  return url.pathname === src.pathname;
}

function allows(sources: string[], href: string): boolean {
  return sources.some((source) => sourceAllows(source, href));
}

const FETCH_DIRECTIVES = ["default-src", "script-src", "style-src", "connect-src", "form-action", "frame-src"];

describe("previewHeaders resource scope", () => {
  it("covers every resource under a path-style capability and nothing outside its token folder", () => {
    const base = `https://bb.example.test/s/share123/preview/${TOKEN}`;
    expect(previewResourceSource(base)).toBe(`${base}/`);
    const directives = policy(base);
    for (const name of FETCH_DIRECTIVES) {
      const sources = directives.get(name)!;
      expect(sources, name).toContain(`${base}/`);
      expect(sources, name).not.toContain(base);
      expect(allows(sources, `${base}/`), name).toBe(true);
      expect(allows(sources, `${base}/_next/static/css/app.css`), name).toBe(true);
      expect(allows(sources, `${base}/_next/static/chunks/main.js?v=1`), name).toBe(true);
      expect(allows(sources, `${base}/.pinpoint/picker-lib.js`), name).toBe(true);
      // Outside the token folder: other tokens, sibling shares, BB itself.
      expect(allows(sources, `https://bb.example.test/s/share123/preview/${"b".repeat(64)}/app.css`), name).toBe(false);
      expect(allows(sources, `${base}x/app.css`), name).toBe(false);
      expect(allows(sources, "https://bb.example.test/s/share123/preview/"), name).toBe(false);
      expect(allows(sources, "https://bb.example.test/api/rpc"), name).toBe(false);
      expect(sources.some((source) => source === "https://bb.example.test" || source === "https://bb.example.test/"), name).toBe(false);
    }
  });

  it("keeps the ?token= capability on its one exact path", () => {
    const base = `https://bb.example.test/plugins/pinpoint/preview?token=${TOKEN}`;
    expect(previewResourceSource(base)).toBe("https://bb.example.test/plugins/pinpoint/preview");
    const directives = policy(base);
    for (const name of FETCH_DIRECTIVES) {
      const sources = directives.get(name)!;
      expect(sources, name).toContain("https://bb.example.test/plugins/pinpoint/preview");
      expect(allows(sources, `${base}&path=%2Fapp.css`), name).toBe(true);
      expect(allows(sources, "https://bb.example.test/plugins/pinpoint/preview/other"), name).toBe(false);
      expect(allows(sources, "https://bb.example.test/plugins/pinpoint/proxy"), name).toBe(false);
      expect(sources.join(" "), name).not.toContain("?token=");
    }
  });

  it("keeps the rest of the isolation contract unchanged", () => {
    for (const base of [`https://bb.example.test/s/share123/preview/${TOKEN}`, `https://bb.example.test/plugins/pinpoint/preview?token=${TOKEN}`]) {
      const directives = policy(base);
      expect(directives.get("sandbox")).toEqual(PREVIEW_SANDBOX.split(" "));
      expect(directives.get("object-src")).toEqual(["'none'"]);
      expect(directives.get("base-uri")).toEqual([ORIGIN]);
    }
  });
});
