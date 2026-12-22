import { describe, expect, it, vi } from "vitest";
import type { Account, AccountSecret } from "../contracts.js";

vi.mock("./grok-build.js", () => ({
  GROK_BUILD_URL: "https://grok.test/v1",
  GROK_BUILD_CREDENTIAL: "local:grok-build",
  grokBuildHeaders: async () => ({ authorization: "Bearer native", "x-grok-client-version": "1.2.3" }),
}));
vi.mock("./cursor-composer.js", () => ({
  CURSOR_COMPOSER_URL: "https://cursor.test/v1",
  CURSOR_COMPOSER_CREDENTIAL: "local:cursor-composer",
  cursorComposerResponse: async (body: Uint8Array) => new Response(new TextDecoder().decode(body)),
}));

const { localUpstream } = await import("./local-upstreams.js");

const account = (baseUrl: string) => ({ id: "a", baseUrl }) as Account;
const key = (apiKey: string): AccountSecret => ({ kind: "api-key", apiKey });

describe("localUpstream", () => {
  it("matches only the marker base URL and marker key", () => {
    expect(localUpstream(account("https://grok.test/v1"), key("local:grok-build"))?.name).toBe("Grok Build");
    expect(localUpstream(account("https://cursor.test/v1"), key("local:cursor-composer"))?.name).toBe("Cursor Composer");
    expect(localUpstream(account("https://grok.test/v1"), key("sk-real"))).toBeNull();
    expect(localUpstream(account("https://api.openai.com/v1"), key("local:grok-build"))).toBeNull();
  });

  it("sends Grok Build with native headers and no redirects", async () => {
    const fetch = vi.fn(async () => new Response("ok"));
    const local = localUpstream(account("https://grok.test/v1"), key("local:grok-build"))!;
    const headers = new Headers({ authorization: "Bearer local:grok-build" });
    await local.send({ headers, body: new ArrayBuffer(0), signal: new AbortController().signal, fetch });
    expect(fetch).toHaveBeenCalledWith("https://grok.test/v1/responses", expect.objectContaining({ method: "POST", redirect: "error" }));
    expect(headers.get("authorization")).toBe("Bearer native");
    expect(headers.get("x-grok-client-version")).toBe("1.2.3");
  });

  it("answers Cursor Composer locally without fetch", async () => {
    const fetch = vi.fn();
    const local = localUpstream(account("https://cursor.test/v1"), key("local:cursor-composer"))!;
    const response = await local.send({
      headers: new Headers(), body: new TextEncoder().encode("hi").buffer as ArrayBuffer,
      signal: new AbortController().signal, fetch,
    });
    expect(await response.text()).toBe("hi");
    expect(fetch).not.toHaveBeenCalled();
  });
});
