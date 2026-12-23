import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin, { guestRpcContract, rpcContract } from "./server";
import { GuestScreenshotGrants } from "./lib/guest-screenshots";
import { SCREENSHOT_UPLOAD_WINDOW_MS } from "./lib/store";
import type { GuestFeedback } from "./lib/guest-review";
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
  const approve = async (id: string, changes: Partial<GuestFeedback> = {}) => {
    const pending = (await rows()).find((row) => row.annotation.id === id)?.guestFeedback;
    if (!pending) throw new Error("Fixture has no pending guest feedback.");
    return harness.behavior.callRpc("approveGuestFeedback", { id, ...pending, ...changes });
  };
  return { ...harness, behavior, raw, send, integration, rows, guestRows, approve, db: bb.storage.database() };
}

describe("guest feedback execution boundary", () => {
  it("holds captures outside agent tools and CLI until the owner's exact approval, regardless of global auto-dispatch", async () => {
    const h = await host();
    for (const integration of ["agents", "providerUsage", "clasi"]) await h.behavior.callRpc("setIntegration", { integration, enabled: true });
    const receipt = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", capture));
    expect((await h.rows())[0]).toMatchObject({ guestPending: true, workflowState: "open" });
    expect(await h.behavior.callAgentTool("pinpoint_list", {})).not.toContain(capture.comment);
    expect(JSON.stringify(await h.behavior.callAgentTool("pinpoint_show", { id: receipt.captureId }))).not.toContain(capture.comment);
    expect((await h.behavior.runCli(["show", receipt.captureId], { threadId: scope.threadId })).exitCode).toBe(1);
    await h.behavior.callAgentTool("pinpoint_resolve", { id: receipt.captureId, outcome: "ready", summary: "not authorized" });
    expect((await h.rows())[0]!.workflowState).toBe("open");
    expect(h.send).not.toHaveBeenCalled();
    expect(h.integration).not.toHaveBeenCalled();
    expect(h.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    await expect(h.behavior.callRpc("update", { id: receipt.captureId, action: "redispatch" })).rejects.toThrow();
    await h.approve(receipt.captureId);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.send.mock.calls)).toContain(capture.comment);
    expect((await h.rows())[0]!.guestPending).toBe(false);
    expect((await h.guestRows())[0]!.guestCanDelete).toBe(false);
    expect(h.integration).not.toHaveBeenCalled();
  });

  it("withholds guest replies, including one arriving during owner routing, without reopening or sending", async () => {
    let block = false;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const h = await host(async () => {
      if (block) { entered.resolve(); await gate.promise; }
      return { projectId: "project-test", environmentId: null };
    });
    const own = rpcContract.capture.output.parse(await h.behavior.callRpc("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner feedback" }));
    const id = own.captureId;
    await h.behavior.callRpc("replyGuest", { ...scope, id, text: "Guest reply awaiting approval" });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect((await h.rows())[0]).toMatchObject({ workflowState: "dispatched", guestPending: true });
    const show = () => h.behavior.callAgentTool("pinpoint_show", { id });
    expect(JSON.stringify(await show())).not.toContain("Guest reply awaiting approval");
    block = true;
    const dispatch = h.approve(id);
    await entered.promise;
    await h.behavior.callRpc("replyGuest", { ...scope, id, text: "Racing guest reply stays private" });
    gate.resolve();
    await dispatch;
    expect(h.send).toHaveBeenCalledTimes(2);
    const delivered = JSON.stringify(h.send.mock.calls[1]);
    expect(delivered).toContain("Guest reply awaiting approval");
    expect(delivered).not.toContain("Racing guest reply stays private");
    expect(JSON.stringify(await show())).not.toContain("Racing guest reply stays private");
    expect((await h.rows())[0]!.guestPending).toBe(true);
    expect((await h.guestRows())[0]!.guestCanDelete).toBe(false);
    block = false;
    await h.approve(id);
    expect(JSON.stringify(h.send.mock.calls[2])).toContain("Racing guest reply stays private");
    expect((await h.rows())[0]!.guestPending).toBe(false);
  });

  it("limits deletion to the originating participant's held capture and revokes its screenshot receipt", async () => {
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
    expect(h.send).not.toHaveBeenCalled();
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

  it("approves edited guest text atomically, rejects stale batches, and keeps originals out of agent and guest projections", async () => {
    const h = await host();
    const receipt = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", { ...capture, comment: "Raw opening suggestion" }));
    const id = receipt.captureId;
    const stale = (await h.rows())[0]!.guestFeedback!;
    await h.behavior.callRpc("replyGuest", { ...scope, id, text: "Raw guest follow-up" });
    await expect(h.behavior.callRpc("approveGuestFeedback", { id, ...stale })).rejects.toThrow();
    expect(h.send).not.toHaveBeenCalled();
    const pending = (await h.rows())[0]!.guestFeedback!;
    await expect(h.approve(id, { messages: [] })).rejects.toThrow();
    expect((await h.rows())[0]!.annotation.comment).toBe("Raw opening suggestion");
    await h.approve(id, {
      capture: { comment: "Owner-approved opening", textNew: null },
      messages: pending.messages.map((message) => ({ ...message, content: "Owner-approved follow-up" })),
    });
    const stored = (await h.rows())[0]!;
    expect(stored.annotation.comment).toBe("Owner-approved opening");
    expect(stored.annotation.pinpoint.guestOriginal?.comment).toBe("Raw opening suggestion");
    expect(stored.annotation.thread[0]).toMatchObject({ content: "Owner-approved follow-up", guestOriginalContent: "Raw guest follow-up", pendingOwnerDispatch: false });
    const sent = JSON.stringify(h.send.mock.calls);
    const agent = JSON.stringify(await h.behavior.callAgentTool("pinpoint_show", { id }));
    for (const output of [sent, agent, JSON.stringify(await h.guestRows())]) {
      expect(output).not.toContain("Raw opening suggestion");
      expect(output).not.toContain("Raw guest follow-up");
    }
    expect(sent).toContain("Owner-approved opening");
    expect(sent).toContain("Owner-approved follow-up");
    expect((await h.guestRows())[0]!.annotation.pinpoint.ownerEdited).toBe(true);
    expect((await h.guestRows())[0]!.annotation.thread[0]!.ownerEdited).toBe(true);
  });

  it("requires a fresh guest approval after comments on ready and completed work, without granting completion or learning", async () => {
    const h = await host();
    await h.behavior.callRpc("setIntegration", { integration: "clasi", enabled: true });
    const owner = rpcContract.capture.output.parse(await h.behavior.callRpc("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner request" }));
    const id = owner.captureId;
    await h.behavior.callAgentTool("pinpoint_resolve", { id, outcome: "ready", summary: "Ready for the owner" });
    await h.behavior.callRpc("replyGuest", { ...scope, id, text: "A guest requests another change" });
    expect((await h.rows())[0]).toMatchObject({ workflowState: "ready", guestPending: true });
    for (const action of ["approve", "feedback", "redispatch"]) {
      await expect(h.behavior.callRpc("update", { id, action })).rejects.toThrow();
    }
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.integration).not.toHaveBeenCalled();
    await h.approve(id);
    expect((await h.rows())[0]).toMatchObject({ workflowState: "dispatched", guestPending: false });
    await h.behavior.callAgentTool("pinpoint_resolve", { id, outcome: "ready", summary: "Revised" });
    await h.behavior.callRpc("update", { id, action: "approve" });
    expect((await h.rows())[0]!.workflowState).toBe("approved");
    await h.behavior.callRpc("replyGuest", { ...scope, id, text: "One more guest comment" });
    expect((await h.rows())[0]).toMatchObject({ workflowState: "approved", guestPending: true });
    expect(h.send).toHaveBeenCalledTimes(2);
    await h.approve(id);
    expect((await h.rows())[0]).toMatchObject({ workflowState: "dispatched", guestPending: false });
    expect(h.send).toHaveBeenCalledTimes(3);
    expect(h.integration).not.toHaveBeenCalled();
  });

  it("lets the owner revise proposed guest copy without losing the captured old text", async () => {
    const h = await host();
    const receipt = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", {
      ...capture, kind: "text-edit", comment: "", textOld: "Original page copy", textNew: "Raw guest replacement",
    }));
    expect(receipt.screenshotUpload).toBeNull();
    await h.approve(receipt.captureId, { capture: { comment: "", textNew: "Owner-approved replacement" } });
    const row = (await h.rows())[0]!;
    expect(row.annotation).toMatchObject({ textOld: "Original page copy", textNew: "Owner-approved replacement" });
    expect(row.annotation.pinpoint.guestOriginal?.textNew).toBe("Raw guest replacement");
    expect(JSON.stringify(h.send.mock.calls)).not.toContain("Raw guest replacement");
    expect(JSON.stringify(h.send.mock.calls)).toContain("Owner-approved replacement");
  });

  it("includes an unprocessed original capture when a guest comments again after dismissal", async () => {
    const h = await host();
    const receipt = rpcContract.captureGuest.output.parse(await h.behavior.callRpc("captureGuest", capture));
    const id = receipt.captureId;
    await h.behavior.callRpc("update", { id, action: "dismiss" });
    await h.behavior.callRpc("replyGuest", { ...scope, id, text: "Please reconsider this request" });
    expect((await h.rows())[0]!.guestFeedback?.capture?.comment).toBe(capture.comment);
    await h.approve(id);
    expect((await h.rows())[0]).toMatchObject({ guestPending: false, workflowState: "dispatched" });
    expect(h.send).toHaveBeenCalledTimes(1);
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
    expect(rowA!.guestPending).toBe(true);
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

  it("keeps review A's owner-row reply from review B after the owner approves it", async () => {
    const h = await host();
    const owner = rpcContract.capture.output.parse(await h.behavior.callRpc("capture", { threadId: scope.threadId, url: scope.url, comment: "Owner feedback" }));
    const a = await issue(h);
    const b = await issue(h);
    await h.behavior.callRpc("replyGuest", { ...scope, reviewRef: a.reviewRef, pass: a.pass, id: owner.captureId, text: "Review A reply" });
    await h.approve(owner.captureId);
    expect((await h.rows())[0]!.guestPending).toBe(false);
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
