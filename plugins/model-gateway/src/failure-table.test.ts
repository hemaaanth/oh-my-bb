import { describe, expect, it } from "vitest";
import type { Account } from "./contracts.js";
import { FAILURE_TABLE, bodyNeeded, buildFailure, classifyResponse, type ResponseFacts } from "./failure-table.js";

const facts = (overrides: Partial<ResponseFacts>): ResponseFacts => ({
  status: 500,
  headers: new Headers(),
  body: "",
  accountKind: "oauth",
  provider: "claude",
  quotaRejected: false,
  ...overrides,
});

describe("classifyResponse", () => {
  it.each<[string, Partial<ResponseFacts>, string | null]>([
    ["402 on a key", { status: 402, accountKind: "api-key" }, "credit"],
    ["429 credit body on a key", { status: 429, accountKind: "api-key", body: '{"code":"insufficient_quota"}' }, "credit"],
    ["429 credit body on a subscription", { status: 429, body: "insufficient_quota" }, "rate-limit"],
    ["429 with quota headers", { status: 429, quotaRejected: true }, "quota"],
    ["plain 429", { status: 429 }, "rate-limit"],
    ["HTML 403 by content type", { status: 403, headers: new Headers({ "content-type": "text/html" }) }, "edge-html"],
    ["HTML 401 by body", { status: 401, body: "  <!DOCTYPE html><html>" }, "edge-html"],
    ["JSON 401 on a subscription", { status: 401 }, "auth-refresh"],
    ["JSON 401 on a key", { status: 401, accountKind: "api-key" }, "auth"],
    ["403 on a subscription", { status: 403 }, "auth"],
    ["529 on a subscription", { status: 529 }, "transient"],
    ["503 on a key", { status: 503, accountKind: "api-key" }, "unavailable"],
    ["404 on a key", { status: 404, accountKind: "api-key" }, "unavailable"],
    ["404 on a subscription", { status: 404 }, null],
    ["Codex plan without the model", { status: 400, provider: "codex", body: "model_not_found" }, "plan-model"],
    ["other 400", { status: 400, provider: "codex", body: "bad input" }, null],
  ])("%s", (_name, overrides, expected) => {
    expect(classifyResponse(facts(overrides))).toBe(expected);
  });

  it("reads the body only for statuses that match on it", () => {
    expect(bodyNeeded(401, "oauth", "claude")).toBe(true);
    expect(bodyNeeded(400, "oauth", "codex")).toBe(true);
    expect(bodyNeeded(400, "oauth", "claude")).toBe(false);
    expect(bodyNeeded(429, "oauth", "claude")).toBe(false);
    expect(bodyNeeded(429, "api-key", "claude")).toBe(true);
    expect(bodyNeeded(500, "api-key", "codex")).toBe(false);
  });
});

describe("buildFailure", () => {
  const account = { id: "a1", label: "Work" } as Account;
  const base = { account, upstreamName: "Anthropic", model: "claude-x", detail: "", retryAfter: null, now: 1_000 };

  it("turns a hold into retry-after and keeps the upstream status in the cause", () => {
    const failure = buildFailure("edge-html", { ...base, upstreamStatus: 403, until: 61_000 });
    expect(failure.status).toBe(503);
    expect(failure.headers).toEqual({ "retry-after": "60" });
    expect(failure.cause).toMatchObject({ category: "availability", status: 403, upstreamId: "a1" });
  });

  it("passes the upstream status and retry-after through when the row has none", () => {
    const failure = buildFailure("transient", { ...base, upstreamStatus: 529, until: null, retryAfter: "3" });
    expect(failure).toMatchObject({ status: 529, message: "Anthropic returned HTTP 529.", headers: { "retry-after": "3" } });
  });

  it("records no cause for an out-of-credit key", () => {
    expect(buildFailure("credit", { ...base, upstreamStatus: 402, until: 1_801_000 }).cause).toBeUndefined();
  });

  it("gives every class a message", () => {
    for (const failureClass of Object.keys(FAILURE_TABLE) as (keyof typeof FAILURE_TABLE)[]) {
      expect(buildFailure(failureClass, { ...base, upstreamStatus: 500, until: null, detail: "x" }).message).not.toBe("");
    }
  });
});
