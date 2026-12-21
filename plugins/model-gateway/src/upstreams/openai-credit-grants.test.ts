import { describe, expect, it, vi } from "vitest";
import {
  fetchOpenAiCreditGrants,
  OPENAI_CREDIT_GRANTS_URL,
  OpenAiBillingSessionError,
  parseOpenAiCreditGrants,
  supportsOpenAiCredits,
} from "./openai-credit-grants.js";

const NOW = Date.parse("2026-12-21T08:00:00Z");

describe("OpenAI credit grants", () => {
  it("matches only OpenAI API key accounts", () => {
    expect(supportsOpenAiCredits({ kind: "api-key", baseUrl: "https://api.openai.com/v1" })).toBe(true);
    expect(supportsOpenAiCredits({ kind: "api-key", baseUrl: "https://openrouter.ai/api/v1" })).toBe(false);
    expect(supportsOpenAiCredits({ kind: "oauth", baseUrl: undefined })).toBe(false);
  });

  it("parses active grants oldest expiry first and drops expired, future, and inactive $0 rows", () => {
    const dec27 = Math.floor(Date.parse("2026-12-27T00:00:00Z") / 1_000);
    const sep30 = Math.floor(Date.parse("2027-09-30T00:00:00Z") / 1_000);
    const oct31 = Math.floor(Date.parse("2027-10-31T00:00:00Z") / 1_000);
    const expired = Math.floor(Date.parse("2026-11-28T00:00:00Z") / 1_000);
    const futureStart = Math.floor(Date.parse("2027-01-01T00:00:00Z") / 1_000);

    const grants = parseOpenAiCreditGrants({
      object: "credit_summary",
      grants: {
        object: "list",
        data: [
          { grant_amount: 50, used_amount: 0, expires_at: oct31 },
          { grant_amount: 1000, used_amount: 1000, expires_at: null },
          { grant_amount: 30, used_amount: 22.1, expires_at: sep30 },
          { grant_amount: 62, used_amount: 62, expires_at: expired },
          { grant_amount: 200, used_amount: 13.23, expires_at: dec27 },
          { grant_amount: 100, used_amount: 0, effective_at: futureStart, expires_at: oct31 },
          { grant_amount: 25, used_amount: 5, expires_at: null },
        ],
      },
    }, NOW);

    expect(grants).toEqual([
      { grantedUsd: 200, remainingUsd: 186.77, expiresAt: dec27 * 1_000 },
      { grantedUsd: 30, remainingUsd: 7.9, expiresAt: sep30 * 1_000 },
      { grantedUsd: 50, remainingUsd: 50, expiresAt: oct31 * 1_000 },
      { grantedUsd: 25, remainingUsd: 20, expiresAt: null },
    ]);
  });

  it("returns null for malformed payloads", () => {
    expect(parseOpenAiCreditGrants({}, NOW)).toBeNull();
    expect(parseOpenAiCreditGrants({ grants: { data: [{ grant_amount: "bad", used_amount: 0 }] } }, NOW)).toBeNull();
  });

  it("sends the session bearer token and optional OpenAI-Organization header", async () => {
    const dec27 = Math.floor(Date.parse("2026-12-27T00:00:00Z") / 1_000);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        grants: { data: [{ grant_amount: 200, used_amount: 13.23, expires_at: dec27 }] },
      }),
    );

    const grants = await fetchOpenAiCreditGrants(fetcher, "sess-abc123", "org-123", NOW);
    expect(grants).toEqual([{ grantedUsd: 200, remainingUsd: 186.77, expiresAt: dec27 * 1_000 }]);
    expect(fetcher.mock.calls[0]?.[0]).toBe(OPENAI_CREDIT_GRANTS_URL);
    expect(fetcher.mock.calls[0]?.[1]?.headers).toEqual({
      authorization: "Bearer sess-abc123",
      accept: "application/json",
      "openai-organization": "org-123",
    });
  });

  it("throws OpenAiBillingSessionError on HTTP 401/403", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
    await expect(fetchOpenAiCreditGrants(fetcher, "sess-expired", undefined, NOW))
      .rejects.toBeInstanceOf(OpenAiBillingSessionError);
  });
});
