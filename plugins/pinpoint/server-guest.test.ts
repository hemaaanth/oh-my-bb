import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin, { guestRpcContract, rpcContract } from "./server";
import { GuestScreenshotGrants } from "./lib/guest-screenshots";
import { SCREENSHOT_UPLOAD_WINDOW_MS } from "./lib/store";
import { GUEST_PASS_TTL_MS, MAX_ACTIVE_GUEST_PASSES } from "./lib/guest-pass";

const scope = { isolationVersion: 1, threadId: "thread-test", url: "https://preview.example.test/pricing", reviewRef: "synthetic-review", participantRef: "synthetic-participant" } as const;
const capture = { ...scope, comment: "Synthetic guest-only feedback", clientId: "pp_guestcapture" };
const disposals: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const dispose of disposals.splice(0)) await dispose(); });
const sessionShare = { experimental_caller: { kind: "plugin", pluginId: "session-share" } } as const;
const guestMethods = new Set([...Object.keys(guestRpcContract), "issueGuestPass", "revokeGuestPass"]);
const uploadScope = (reviewRef: string = scope.reviewRef) => ({ threadId: scope.threadId, url: scope.url, reviewRef });
async function host(get = async () => ({ projectId: "project-test", environmentId: null })) {
  const send = vi.fn(async () => ({}));
  const integration = vi.fn(async () => { throw new Error("No optional integration is installed in this fixture"); });
  const { bb, harness } = createFakePluginHost({
    pluginId: "pinpoint", appUrl: "https://bb.example.test", settings: { autoDispatch: true, relayMode: "thread" },
    sdk: { threads: { get, send }, plugins: { callRpc: integration } },
  });
  await plugin(bb);
  disposals.push(() => harness.lifecycle.dispose());
  // Guest methods arrive from Session Share; owner methods arrive from the app or CLI.
  const raw = harness.behavior.callRpc;
  // Like Session Share, attach the review's current pass to a guest call that has none.
  // Tests that check passless refusal call `raw` instead.
  const passes = new Map<string, string>();
  const withPass = async (method: string, input: unknown) => {
    const call = input as { threadId?: string; url?: string; targetUrl?: string; reviewRef?: string; pass?: string };
    const url = call?.url ?? call?.targetUrl;
    if (!guestMethods.has(method) || method === "issueGuestPass" || method === "revokeGuestPass" ||
        !call || typeof call !== "object" || "pass" in call || !call.reviewRef || !url || !call.threadId) return input;
    let pass = passes.get(call.reviewRef);
    if (!pass) {
      pass = rpcContract.issueGuestPass.output.parse(await raw("issueGuestPass", {
        threadId: call.threadId, previewOrigin: new URL(url).origin, reviewRef: call.reviewRef, deadline: Date.now() + 30_000,
      }, sessionShare)).pass;
      passes.set(call.reviewRef, pass);
    }
    return { ...call, pass };
  };
  const behavior = { ...harness.behavior, callRpc: async (method: string, input: unknown) => {
    const output = await raw(method, await withPass(method, input), guestMethods.has(method) ? sessionShare : {});
    if (method === "issueGuestPass") {
      const issued = rpcContract.issueGuestPass.output.parse(output);
      passes.set(issued.reviewRef, issued.pass);
    }
    if (method === "revokeGuestPass") passes.delete((input as { reviewRef: string }).reviewRef);
    return output;
  } };
  const rows = async () => rpcContract.list.output.parse(await harness.behavior.callRpc("list", { threadId: scope.threadId })).rows;
  const guestRows = async (extra = {}) => rpcContract.listGuest.output.parse(await behavior.callRpc("listGuest", { ...scope, ...extra })).rows;
  return { ...harness, behavior, raw, send, integration, rows, guestRows, db: bb.storage.database() };
}

describe("guest feedback execution boundary", () => {
  it("sends a guest capture to the agent like owner feedback, without learning or completion rights", async () => {
    const h = await host();
    for (const integration of ["agents", "providerUsage", "clasi"]) await h.behavior.callRpc("setIntegration", { integration, enabled: true });
    const receipt = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", capture));
    expect((await h.rows())[0]).toMatchObject({ workflowState: "dispatched" });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.send.mock.calls)).toContain(capture.comment);
    expect(await h.behavior.callAgentTool("pinpoint_list", {})).toContain(capture.comment);
    expect((await h.guestRows())[0]).toMatchObject({ guestPending: false, guestCanDelete: true });
    expect(JSON.stringify(await h.behavior.callAgentTool("pinpoint_show", { id: receipt.captureId }))).toContain(capture.comment);
    expect(h.integration).not.toHaveBeenCalled();
  });

  it("follows global auto-dispatch for guest captures", async () => {
    const send = vi.fn(async () => ({}));
    const { bb, harness } = createFakePluginHost({
      pluginId: "pinpoint", appUrl: "https://bb.example.test", settings: { autoDispatch: false, relayMode: "thread" },
      sdk: { threads: { get: async () => ({ projectId: "project-test", environmentId: null }), send } },
    });
    await plugin(bb);
    disposals.push(() => harness.lifecycle.dispose());
    const { reviewRef, pass } = rpcContract.issueGuestPass.output.parse(await harness.behavior.callRpc("issueGuestPass", {
      threadId: scope.threadId, previewOrigin: new URL(scope.url).origin, deadline: Date.now() + 30_000,
    }, sessionShare));
    await harness.behavior.callRpc("captureGuest", { ...capture, reviewRef, pass }, sessionShare);
    const [row] = rpcContract.list.output.parse(await harness.behavior.callRpc("list", { threadId: scope.threadId })).rows;
    expect(row).toMatchObject({ workflowState: "open" });
    expect(send).not.toHaveBeenCalled();
  });

  it("sends a guest reply to the agent and reopens finished work, without granting completion or learning", async () => {
    const h = await host();
    await h.behavior.callRpc("setIntegration", { integration: "clasi", enabled: true });
    const owner = rpcContract.capture.output.parse(await h.behavior.callRpc("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner request" }));
    const id = owner.captureId;
    expect(h.send).toHaveBeenCalledTimes(1);
    await h.behavior.callAgentTool("pinpoint_resolve", { id, outcome: "ready", summary: "Ready for the owner" });
    await h.behavior.callRpc("replyGuest", { ...scope, id, text: "A guest requests another change" });
    expect((await h.rows())[0]).toMatchObject({ workflowState: "dispatched" });
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(h.send.mock.calls[1])).toContain("A guest requests another change");
    await h.behavior.callAgentTool("pinpoint_resolve", { id, outcome: "ready", summary: "Revised" });
    await h.behavior.callRpc("update", { id, action: "approve" });
    expect((await h.rows())[0]!.workflowState).toBe("approved");
    await h.behavior.callRpc("replyGuest", { ...scope, id, text: "One more guest comment" });
    expect((await h.rows())[0]!.workflowState).toBe("dispatched");
    expect(h.send).toHaveBeenCalledTimes(3);
    // A reply on an owner row is not the guest's own feedback.
    expect((await h.guestRows())[0]!.guestCanDelete).toBe(false);
    expect(h.integration).not.toHaveBeenCalled();
  });

  it("limits deletion to the originating participant's open capture and revokes its screenshot receipt", async () => {
    const h = await host();
    const receipt = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", capture));
    const id = receipt.captureId;
    for (const extra of [{ participantRef: "someone-else" }, { reviewRef: "another-review" }, { threadId: "another-thread" }, { url: "https://preview.example.test/another-page" }]) {
      await expect(h.behavior.callRpc("deleteGuest", { ...scope, ...extra, id })).rejects.toThrow();
    }
    expect((await h.guestRows())[0]!.guestCanDelete).toBe(true);
    expect((await h.guestRows({ participantRef: "someone-else" }))[0]!.guestCanDelete).toBe(false);
    await h.behavior.callRpc("deleteGuest", { ...scope, id });
    expect(await h.rows()).toEqual([]);
    await expect(h.behavior.callRpc("uploadGuestScreenshot", { ...uploadScope(), isolationVersion: 1, token: receipt.screenshotUpload!.token, kind: "element", mime: "image/png", screenshot: "dGVzdA==" })).rejects.toThrow();
  });

  it("refuses to delete guest feedback that is no longer open", async () => {
    const h = await host();
    const receipt = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", capture));
    await h.behavior.callRpc("update", { id: receipt.captureId, action: "dismiss" });
    expect((await h.guestRows())[0]!.guestCanDelete).toBe(false);
    await expect(h.behavior.callRpc("deleteGuest", { ...scope, id: receipt.captureId })).rejects.toThrow("Only your own open feedback");
    expect(await h.rows()).toHaveLength(1);
  });

  it("keeps the captured old text when a guest proposes new copy", async () => {
    const h = await host();
    const receipt = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", {
      ...capture, kind: "text-edit", comment: "", textOld: "Original page copy", textNew: "Guest replacement",
    }));
    expect(receipt.screenshotUpload).toBeNull();
    expect((await h.rows())[0]!.annotation).toMatchObject({ textOld: "Original page copy", textNew: "Guest replacement" });
    expect(JSON.stringify(h.send.mock.calls)).toContain("Guest replacement");
  });

  it("binds uploads to canonical collision-safe captures and prevents overwrite, expiry and scope confusion", async () => {
    const h = await host();
    await h.behavior.callRpc("captureGuest", capture);
    const next = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", capture));
    expect(next.captureId).not.toBe(capture.clientId);
    const upload = { ...uploadScope(), isolationVersion: 1, token: next.screenshotUpload!.token, kind: "element", mime: "image/png", screenshot: "dGVzdA==" };
    await expect(h.behavior.callRpc("uploadGuestScreenshot", { ...upload, token: "unknown" })).rejects.toThrow();
    await expect(h.behavior.callRpc("uploadGuestScreenshot", { ...upload, id: capture.clientId })).rejects.toThrow();
    await h.behavior.callRpc("uploadGuestScreenshot", upload);
    await expect(h.behavior.callRpc("uploadGuestScreenshot", { ...upload, screenshot: "b3ZlcndyaXRl" })).rejects.toThrow();
    const read = (id: string, extra = {}) => h.behavior.callRpc("screenshotGuest", { ...scope, ...extra, id, kind: "element" });
    expect(await read(next.captureId)).toEqual({ shot: { mime: "image/png", data: "dGVzdA==" } });
    expect(await read(capture.clientId)).toEqual({ shot: null });
    await expect(read(next.captureId, { threadId: "another-thread" })).rejects.toThrow();
    await expect(read(next.captureId, { url: "https://preview.example.test/another-page" })).rejects.toThrow();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + SCREENSHOT_UPLOAD_WINDOW_MS + 1);
    await expect(h.behavior.callRpc("uploadGuestScreenshot", { ...upload, kind: "viewport" })).rejects.toThrow("expired");
  });

  it("projects only public page fields, without nested owner provenance, learning, receipt or routing data", async () => {
    const h = await host();
    const owner = rpcContract.capture.output.parse(await h.behavior.callRpc("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner comment", nearbyText: "Private surrounding context", sourceFile: "private-component.tsx" }));
    await h.behavior.callAgentTool("pinpoint_resolve", {
      id: owner.captureId, outcome: "ready", summary: "Aligned", receipt: "Private implementation receipt",
      proposedLearning: { topic: "design", logicalKey: "quiet-buttons", text: "Prefer quiet secondary buttons." },
    });
    await h.behavior.callRpc("captureGuest", capture);
    await h.behavior.callRpc("captureGuest", { ...capture, url: "https://preview.example.test/another-page", clientId: "pp_anotherpage", comment: "Other page secret" });
    const rows = await h.guestRows();
    expect(rows.map((row) => row.annotation.comment).sort()).toEqual([capture.comment, "Owner comment"].sort());
    const publicText = JSON.stringify(rows);
    for (const value of ["Private surrounding context", "private-component.tsx", "Private implementation receipt", "Prefer quiet secondary buttons.", scope.reviewRef, scope.participantRef, "assignedThreadId", "projectId"]) expect(publicText).not.toContain(value);
    expect(rows.find((row) => row.annotation.id === owner.captureId)).toMatchObject({ guestCanDelete: false, authoredByGuest: false });
  });

  it("fails closed when the owning thread cannot be resolved", async () => {
    const h = await host(async () => { throw new Error("Synthetic unavailable thread"); });
    await expect(h.behavior.callRpc("captureGuest", capture)).rejects.toThrow("unavailable");
    expect(await h.rows()).toEqual([]);
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe("guest caller and pass boundary", () => {
  const origin = "https://preview.example.test";
  // A well-formed but unknown pass, so the caller check is what refuses these calls.
  const guestCalls = (id: string, pass: { pass?: string } = { pass: "synthetic-pass" }) => [
    ["captureGuest", { ...capture, ...pass }], ["listGuest", { ...scope, ...pass }], ["replyGuest", { ...scope, ...pass, id, text: "Guest reply" }],
    ["deleteGuest", { ...scope, ...pass, id }], ["screenshotGuest", { ...scope, ...pass, id, kind: "element" }],
    ["issueGuestPass", { threadId: scope.threadId, previewOrigin: origin, deadline: Date.now() + 30_000 }], ["revokeGuestPass", { reviewRef: scope.reviewRef }],
    ["uploadGuestScreenshot", { ...uploadScope(), ...pass, isolationVersion: 1, token: "unknown", kind: "element", mime: "image/png", screenshot: "dGVzdA==" }],
  ] as const;
  const issue = async (h: Awaited<ReturnType<typeof host>>, extra = {}) =>
    rpcContract.issueGuestPass.output.parse(await h.behavior.callRpc("issueGuestPass", { threadId: scope.threadId, previewOrigin: origin, deadline: Date.now() + 30_000, ...extra }));

  it("refuses every guest call from the app, CLI or another plugin", async () => {
    const h = await host();
    const owner = rpcContract.capture.output.parse(await h.behavior.callRpc("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner feedback" }));
    for (const caller of [{ kind: "client" }, { kind: "plugin", pluginId: "other-plugin" }] as const) {
      for (const [method, input] of guestCalls(owner.captureId)) {
        await expect(h.raw(method, input, { experimental_caller: caller }), `${caller.kind} ${method}`).rejects.toMatchObject({ code: "forbidden" });
      }
    }
    expect((await h.rows()).map((row) => row.annotation.comment)).toEqual(["Owner feedback"]);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("accepts a pass only for its own review, thread and preview origin", async () => {
    const h = await host();
    const { reviewRef, pass, expiresAt } = await issue(h);
    expect(reviewRef).toMatch(/^review_[0-9a-f]{64}$/);
    expect(Buffer.from(pass, "base64url")).toHaveLength(32);
    expect(expiresAt).toBeGreaterThan(Date.now());
    const mine = { ...scope, reviewRef, pass };
    await h.behavior.callRpc("captureGuest", { ...capture, ...mine });
    expect(await h.behavior.callRpc("listGuest", mine)).toMatchObject({ rows: [{ authoredByGuest: true }] });
    expect(JSON.stringify(await h.raw("list", { threadId: scope.threadId }))).not.toContain(pass);
    const other = await issue(h);
    for (const wrong of [
      { pass: "wrong-pass" }, { pass: other.pass }, { reviewRef: other.reviewRef },
      { threadId: "another-thread" }, { url: "https://elsewhere.example.test/pricing" },
    ]) {
      await expect(h.behavior.callRpc("listGuest", { ...mine, ...wrong })).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(issue(h, { reviewRef, threadId: "another-thread" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(issue(h, { previewOrigin: `${origin}/path` })).rejects.toThrow();
  });

  it("refuses expired, replaced and revoked passes", async () => {
    const h = await host();
    const first = await issue(h);
    const mine = { ...scope, reviewRef: first.reviewRef, pass: first.pass };
    const receipt = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", { ...capture, ...mine }));
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + GUEST_PASS_TTL_MS + 1);
    await expect(h.behavior.callRpc("listGuest", mine)).rejects.toMatchObject({ code: "forbidden" });
    vi.restoreAllMocks();
    const renewed = await issue(h, { reviewRef: first.reviewRef });
    expect(renewed.reviewRef).toBe(first.reviewRef);
    await expect(h.behavior.callRpc("listGuest", mine)).rejects.toMatchObject({ code: "forbidden" });
    const current = { ...mine, pass: renewed.pass };
    expect((await h.behavior.callRpc("listGuest", current) as { rows: unknown[] }).rows).toHaveLength(1);
    await h.behavior.callRpc("revokeGuestPass", { reviewRef: first.reviewRef });
    for (const [method, input] of guestCalls(receipt.captureId).slice(0, 5)) {
      if (!("reviewRef" in input)) continue;
      await expect(h.behavior.callRpc(method, { ...input, ...current }), method).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(h.behavior.callRpc("uploadGuestScreenshot", { ...uploadScope(first.reviewRef), isolationVersion: 1, token: receipt.screenshotUpload!.token, kind: "element", mime: "image/png", screenshot: "dGVzdA==" })).rejects.toThrow();
    expect((await h.rows())[0]!.annotation.id).toBe(receipt.captureId);
  });

  it("keeps each review's guest rows away from every other review", async () => {
    const h = await host();
    const owner = rpcContract.capture.output.parse(await h.behavior.callRpc("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner feedback" }));
    const a = await issue(h);
    const b = await issue(h);
    const inA = { ...scope, reviewRef: a.reviewRef, pass: a.pass };
    const inB = { ...scope, reviewRef: b.reviewRef, pass: b.pass };
    const rowA = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", { ...capture, ...inA, comment: "Review A secret" }));
    const comments = async (review: typeof inA) => rpcContract.listGuest.output.parse(await h.behavior.callRpc("listGuest", review)).rows.map((row) => row.annotation.comment).sort();
    expect(await comments(inA)).toEqual(["Owner feedback", "Review A secret"]);
    expect(await comments(inB)).toEqual(["Owner feedback"]);
    for (const [method, input] of [
      ["replyGuest", { ...inB, id: rowA.captureId, text: "Cross-review reply" }],
      ["deleteGuest", { ...inB, id: rowA.captureId }],
      ["screenshotGuest", { ...inB, id: rowA.captureId, kind: "element" }],
    ] as const) {
      await expect(h.behavior.callRpc(method, input), method).rejects.toThrow("outside this review");
    }
    await h.behavior.callRpc("replyGuest", { ...inB, id: owner.captureId, text: "Shared owner row reply" });
    expect((await h.rows()).find((row) => row.annotation.id === rowA.captureId)!.annotation.comment).toBe("Review A secret");
  });

  it("hides one review's guest replies on an owner row from other reviews, but not from the owner", async () => {
    const h = await host();
    const owner = rpcContract.capture.output.parse(await h.behavior.callRpc("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner feedback" }));
    const a = await issue(h);
    const b = await issue(h);
    const inA = { ...scope, reviewRef: a.reviewRef, pass: a.pass };
    const inB = { ...scope, reviewRef: b.reviewRef, pass: b.pass };
    await h.behavior.callRpc("replyGuest", { ...inA, id: owner.captureId, text: "Review A reply" });
    const view = async (review: typeof inA) => rpcContract.listGuest.output.parse(await h.behavior.callRpc("listGuest", review)).rows;
    const [rowA] = await view(inA);
    expect(rowA!.annotation.thread.map((message) => message.content)).toEqual(["Review A reply"]);
    expect(rowA!.guestPending).toBe(false);
    const [rowB] = await view(inB);
    expect(rowB!.annotation.comment).toBe("Owner feedback");
    expect(rowB!.annotation.thread).toEqual([]);
    expect(rowB!.guestPending).toBe(false);
    expect(JSON.stringify(await view(inB))).not.toContain("Review A reply");
    expect(await h.behavior.callRpc("screenshotGuest", { ...inB, id: owner.captureId, kind: "element" })).toEqual({ shot: null });
    await expect(h.behavior.callRpc("deleteGuest", { ...inB, id: owner.captureId })).rejects.toThrow();
    const ownerRow = (await h.rows())[0]!;
    expect(ownerRow.annotation.thread.map((message) => message.content)).toEqual(["Review A reply"]);
    expect(ownerRow.annotation.thread[0]).toMatchObject({ guest: true, guestReviewRef: a.reviewRef, guestParticipantRef: inA.participantRef });
    // The guest's own view never carries the guest id.
    expect(JSON.stringify(await view(inA))).not.toContain("guestParticipantRef");
  });

  const shot = (token: string, reviewRef?: string) => ({ ...uploadScope(reviewRef), isolationVersion: 1, token, kind: "element", mime: "image/png", screenshot: "dGVzdA==" });
  const later = (ms: number) => { const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now + ms); };

  it("keeps a review bound to its first thread and preview origin after its pass expires", async () => {
    const h = await host();
    const a = await issue(h);
    await expect(issue(h, { reviewRef: a.reviewRef, previewOrigin: "https://elsewhere.example.test" }), "active cross-origin").rejects.toMatchObject({ code: "forbidden" });
    later(GUEST_PASS_TTL_MS + 1);
    await expect(issue(h, { reviewRef: a.reviewRef, threadId: "another-thread" }), "expired cross-thread").rejects.toMatchObject({ code: "forbidden" });
    await expect(issue(h, { reviewRef: a.reviewRef, previewOrigin: "https://elsewhere.example.test" }), "expired cross-origin").rejects.toMatchObject({ code: "forbidden" });
    const renewed = await issue(h, { reviewRef: a.reviewRef });
    await expect(h.behavior.callRpc("listGuest", { ...scope, reviewRef: a.reviewRef, pass: renewed.pass })).resolves.toEqual({ rows: [] });
  });

  it("never renews a revoked review, even one that never had a pass", async () => {
    const h = await host();
    const a = await issue(h);
    await h.behavior.callRpc("revokeGuestPass", { reviewRef: a.reviewRef });
    await expect(issue(h, { reviewRef: a.reviewRef }), "revoked renewal").rejects.toMatchObject({ code: "forbidden" });
    later(GUEST_PASS_TTL_MS + 1);
    await expect(issue(h, { reviewRef: a.reviewRef }), "revoked renewal after expiry").rejects.toMatchObject({ code: "forbidden" });
    vi.restoreAllMocks();
    await h.behavior.callRpc("revokeGuestPass", { reviewRef: "never-issued" });
    await expect(issue(h, { reviewRef: "never-issued" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("refuses a passless call from Session Share, for a new review and for an issued one", async () => {
    const h = await host();
    const owner = rpcContract.capture.output.parse(await h.raw("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner feedback" }));
    const a = await issue(h);
    for (const reviewRef of [scope.reviewRef, a.reviewRef]) {
      for (const [method, input] of guestCalls(owner.captureId, {}).slice(0, 5)) {
        await expect(h.raw(method, { ...input, reviewRef }, sessionShare), `${reviewRef} ${method}`).rejects.toThrow();
      }
    }
    // An empty pass is no pass.
    await expect(h.raw("listGuest", { ...scope, reviewRef: a.reviewRef, pass: "" }, sessionShare)).rejects.toThrow();
    expect((await h.rows()).map((row) => row.annotation.comment)).toEqual(["Owner feedback"]);
    expect((await h.rows())[0]!.annotation.thread.some((message) => message.content === "Guest reply")).toBe(false);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("refuses a stale pass from a stopped review on a new review of the same thread", async () => {
    const h = await host();
    const old = await issue(h);
    await h.behavior.callRpc("revokeGuestPass", { reviewRef: old.reviewRef });
    const next = await issue(h);
    expect(next.reviewRef).not.toBe(old.reviewRef);
    for (const stale of [{ reviewRef: old.reviewRef, pass: old.pass }, { reviewRef: next.reviewRef, pass: old.pass }]) {
      await expect(h.raw("listGuest", { ...scope, ...stale }, sessionShare), stale.reviewRef).rejects.toMatchObject({ code: "forbidden" });
      await expect(h.raw("captureGuest", { ...capture, ...stale }, sessionShare)).rejects.toMatchObject({ code: "forbidden" });
    }
    // The stopped review is a tombstone. Nobody can renew it.
    await expect(issue(h, { reviewRef: old.reviewRef })).rejects.toMatchObject({ code: "forbidden" });
    await h.raw("captureGuest", { ...capture, reviewRef: next.reviewRef, pass: next.pass }, sessionShare);
    expect(await h.rows()).toHaveLength(1);
  });

  it("ends a screenshot receipt when its pass is revoked or renewed", async () => {
    const h = await host();
    for (const end of ["revoke", "renew"] as const) {
      const a = await issue(h);
      const mine = { ...scope, reviewRef: a.reviewRef, pass: a.pass };
      const receipt = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", { ...capture, ...mine, clientId: `pp_${end}shot` }));
      if (end === "revoke") await h.behavior.callRpc("revokeGuestPass", { reviewRef: a.reviewRef });
      else await issue(h, { reviewRef: a.reviewRef });
      await expect(h.behavior.callRpc("uploadGuestScreenshot", shot(receipt.screenshotUpload!.token, a.reviewRef)), end).rejects.toMatchObject({ code: "forbidden" });
      expect((await h.rows()).find((row) => row.annotation.id === receipt.captureId)!.screenshots).toEqual([]);
    }
    const current = await issue(h);
    const receipt = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", { ...capture, reviewRef: current.reviewRef, pass: current.pass, clientId: "pp_currentshot" }));
    await expect(h.behavior.callRpc("uploadGuestScreenshot", shot(receipt.screenshotUpload!.token, current.reviewRef))).resolves.toEqual({ ok: true });
  });

  it("writes no row and no receipt when the pass is revoked while capture waits", async () => {
    let block = false;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const h = await host(async () => {
      if (block) { entered.resolve(); await gate.promise; }
      return { projectId: "project-test", environmentId: null };
    });
    const a = await issue(h);
    block = true;
    const pending = h.behavior.callRpc("captureGuest", { ...capture, reviewRef: a.reviewRef, pass: a.pass });
    await entered.promise;
    await h.behavior.callRpc("revokeGuestPass", { reviewRef: a.reviewRef });
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ code: "forbidden" });
    expect(await h.rows()).toEqual([]);
  });

  it("refuses a pass for BB's own origins", async () => {
    const h = await host();
    // Trailing dots name the same host, so a trailing-dot copy of BB's app URL is BB too.
    for (const previewOrigin of ["http://127.0.0.1:38886", "https://bb.example.test", "https://bb.example.test.", "https://bb.example.test.."]) {
      await expect(issue(h, { previewOrigin }), previewOrigin).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(issue(h, { previewOrigin: "http://127.0.0.1:5173" })).resolves.toMatchObject({ reviewRef: expect.any(String) });
  });

  it("refuses every loopback alias of BB's port, but allows other local ports", async () => {
    const h = await host();
    const aliases = [
      "http://localhost:38886", "https://localhost:38886", "http://app.localhost:38886", "http://127.0.0.2:38886",
      "http://127.255.255.254:38886", "http://0.0.0.0:38886", "http://0.1.2.3:38886", "http://[::1]:38886", "http://[::]:38886",
      "http://[::ffff:7f00:1]:38886", "http://[::ffff:0:0]:38886", "http://[::7f00:2]:38886", "http://[64:ff9b::7f00:1]:38886",
      "https://owner--38886.getbb.app", "https://owner--38886.getbb.app.", "http://localhost.:38886", "http://localhost..:38886",
      "http://localhost.localdomain:38886", "http://localhost6:38886", "http://localhost6.localdomain6:38886",
      "http://ip6-localhost:38886", "http://ip6-loopback:38886", "http://[::ffff:0:7f00:1]:38886", "http://[64:ff9b:1::7f00:1]:38886",
    ];
    for (const previewOrigin of aliases) {
      // Each test origin must already be in WHATWG canonical form, or the origin check refuses it first.
      expect(new URL(previewOrigin).origin, previewOrigin).toBe(previewOrigin);
      await expect(issue(h, { previewOrigin }), previewOrigin).rejects.toMatchObject({ code: "forbidden" });
    }
    // Non-canonical spellings such as decimal IPv4 never reach the alias check.
    await expect(issue(h, { previewOrigin: "http://2130706433:38886" })).rejects.toThrow();
    for (const previewOrigin of ["http://localhost:5173", "http://[::1]:3000", "https://owner--5173.getbb.app", "http://192.168.1.20:38886"]) {
      await expect(issue(h, { previewOrigin }), previewOrigin).resolves.toMatchObject({ reviewRef: expect.any(String) });
    }
  });

  it("refuses loopback aliases of a loopback app URL port", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "pinpoint", appUrl: "http://localhost:4000", settings: { autoDispatch: false, relayMode: "thread" },
      sdk: { threads: { get: async () => ({ projectId: "project-test", environmentId: null }), send: async () => ({}) } },
    });
    await plugin(bb);
    disposals.push(() => harness.lifecycle.dispose());
    const call = (previewOrigin: string) => harness.behavior.callRpc("issueGuestPass", { threadId: scope.threadId, previewOrigin, deadline: Date.now() + 30_000 }, sessionShare);
    for (const previewOrigin of ["http://127.0.0.1:4000", "http://[::1]:4000", "http://localhost:4000"]) {
      await expect(call(previewOrigin), previewOrigin).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(call("http://localhost:4001")).resolves.toMatchObject({ reviewRef: expect.any(String) });
  });

  it("caps active passes, but still renews a review that holds one", async () => {
    const h = await host();
    const first = await issue(h);
    for (let index = 1; index < MAX_ACTIVE_GUEST_PASSES; index += 1) await issue(h);
    await expect(issue(h)).rejects.toMatchObject({ code: "forbidden" });
    await expect(issue(h, { reviewRef: first.reviewRef })).resolves.toMatchObject({ reviewRef: first.reviewRef });
    later(GUEST_PASS_TTL_MS + 1);
    await expect(issue(h)).resolves.toMatchObject({ reviewRef: expect.any(String) });
  });

  it("keeps review A's owner-row reply from review B after it reaches the agent", async () => {
    const h = await host();
    const owner = rpcContract.capture.output.parse(await h.behavior.callRpc("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner feedback" }));
    const a = await issue(h);
    const b = await issue(h);
    await h.behavior.callRpc("replyGuest", { ...scope, reviewRef: a.reviewRef, pass: a.pass, id: owner.captureId, text: "Review A reply" });
    expect(JSON.stringify(h.send.mock.calls.at(-1))).toContain("Review A reply");
    const replies = async (review: typeof a) => rpcContract.listGuest.output.parse(await h.behavior.callRpc("listGuest", { ...scope, reviewRef: review.reviewRef, pass: review.pass }))
      .rows[0]!.annotation.thread.filter((message) => message.content === "Review A reply");
    expect(await replies(a)).toHaveLength(1);
    expect(await replies(b)).toEqual([]);
  });

  it("hides an older untagged guest reply on an owner row from every review, but shows one on a review's own row to that review", async () => {
    const h = await host();
    const owner = rpcContract.capture.output.parse(await h.behavior.callRpc("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner feedback" }));
    const a = await issue(h);
    const b = await issue(h);
    const inA = { ...scope, reviewRef: a.reviewRef, pass: a.pass };
    const inB = { ...scope, reviewRef: b.reviewRef, pass: b.pass };
    const own = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", { ...capture, ...inA, comment: "Review A row" }));
    await h.behavior.callRpc("replyGuest", { ...inA, id: owner.captureId, text: "Old owner-row reply" });
    await h.behavior.callRpc("replyGuest", { ...inA, id: own.captureId, text: "Old own-row reply" });
    // Replies saved before guestReviewRef existed have no review recorded.
    h.db.prepare(`UPDATE annotations SET payload=json_remove(payload, '$.thread[0].guestReviewRef')`).run();
    expect(JSON.stringify(await h.rows())).not.toContain("guestReviewRef");
    const replies = async (review: typeof inA) => rpcContract.listGuest.output.parse(await h.behavior.callRpc("listGuest", review)).rows
      .flatMap((row) => row.annotation.thread.map((message) => message.content)).sort();
    expect(await replies(inA)).toEqual(["Old own-row reply"]);
    expect(await replies(inB)).toEqual([]);
  });

  it("keeps owner flows working from the app and CLI without Session Share", async () => {
    const h = await host();
    const own = rpcContract.capture.output.parse(await h.raw("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner only" }));
    expect((await h.rows()).map((row) => row.annotation.id)).toEqual([own.captureId]);
    const cli = await h.behavior.runCli(["list"], { threadId: scope.threadId });
    expect(cli.exitCode).toBe(0);
    await h.raw("update", { id: own.captureId, action: "dismiss" });
    expect((await h.rows())[0]!.workflowState).toBe("dismissed");
  });
});

it("never revives expired guest screenshot capabilities", () => {
  const grants = new GuestScreenshotGrants();
  const grant = grants.create({ annotationId: "pp_synthetic", threadId: scope.threadId, url: scope.url, reviewRef: scope.reviewRef, participantRef: scope.participantRef, ticket: { reviewRef: scope.reviewRef, passId: null } }, 0);
  expect(grants.get(grant.token, SCREENSHOT_UPLOAD_WINDOW_MS)).toBeNull();
  expect(grants.get(grant.token, 1)).toBeNull();
});
