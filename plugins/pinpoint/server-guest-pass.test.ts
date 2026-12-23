import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin, { guestRpcContract, rpcContract } from "./server";

// Walks every guest RPC that Pinpoint registers. A new guest RPC must be added to
// `guestRpcContract` and to `inputs` below, and it must refuse a missing, wrong or
// revoked pass, or this file fails.
type GuestMethod = keyof typeof guestRpcContract;
type Fixture = { reviewRef: string; pass: string; captureId: string; uploadToken: string };

const sessionShare = { experimental_caller: { kind: "plugin", pluginId: "session-share" } } as const;
const threadId = "thread-pass";
const origin = "https://preview.example.test";
const url = `${origin}/pricing`;
const participantRef = "synthetic-participant";
const proxyBase = `https://review.example.test/preview/${"0123456789abcdef".repeat(4)}`;
const html = Buffer.from("<html><head></head><body><p>synthetic</p></body></html>").toString("base64");
// Owner-side calls whose names mention guests. They are not guest calls.
const OWNER_GUEST_ADMIN = ["approveGuestFeedback", "issueGuestPass", "revokeGuestPass"];

const inputs: { [M in GuestMethod]: (f: Fixture) => Record<string, unknown> } = {
  captureGuest: (f) => ({ isolationVersion: 1, threadId, url, reviewRef: f.reviewRef, participantRef, pass: f.pass, comment: "Synthetic pass check", clientId: "pp_passcheck" }),
  listGuest: (f) => ({ isolationVersion: 1, threadId, url, reviewRef: f.reviewRef, participantRef, pass: f.pass }),
  replyGuest: (f) => ({ isolationVersion: 1, threadId, url, reviewRef: f.reviewRef, participantRef, pass: f.pass, id: f.captureId, text: "Synthetic reply" }),
  deleteGuest: (f) => ({ isolationVersion: 1, threadId, url, reviewRef: f.reviewRef, participantRef, pass: f.pass, id: f.captureId }),
  screenshotGuest: (f) => ({ isolationVersion: 1, threadId, url, reviewRef: f.reviewRef, participantRef, pass: f.pass, id: f.captureId, kind: "element" }),
  uploadGuestScreenshot: (f) => ({ isolationVersion: 1, threadId, url, reviewRef: f.reviewRef, pass: f.pass, token: f.uploadToken, kind: "element", mime: "image/png", screenshot: "dGVzdA==" }),
  prepareGuestPickerLibrary: (f) => ({ isolationVersion: 1, threadId, reviewRef: f.reviewRef, pass: f.pass, targetUrl: url, proxyBase }),
  prepareGuestProxy: (f) => ({ isolationVersion: 1, threadId, reviewRef: f.reviewRef, pass: f.pass, targetUrl: url, proxyBase, contentType: "text/html", bodyBase64: html }),
  publicReviewController: (f) => ({ threadId, reviewRef: f.reviewRef, pass: f.pass, url }),
  publicReviewStyles: (f) => ({ threadId, reviewRef: f.reviewRef, pass: f.pass, url }),
};
// Valid-pass order: upload before the screenshot read, delete last.
const POSITIVE_ORDER: GuestMethod[] = [
  "captureGuest", "listGuest", "replyGuest", "uploadGuestScreenshot", "screenshotGuest",
  "prepareGuestPickerLibrary", "prepareGuestProxy", "publicReviewController", "publicReviewStyles", "deleteGuest",
];

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of disposals.splice(0)) await dispose(); });

async function host() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "pinpoint", appUrl: "https://bb.example.test", settings: { autoDispatch: false, relayMode: "thread" },
    sdk: { threads: { get: async () => ({ projectId: "project-test", environmentId: null }), send: vi.fn(async () => ({})) } },
  });
  await plugin(bb);
  disposals.push(() => harness.lifecycle.dispose());
  const call = (method: string, input: unknown) => harness.behavior.callRpc(method, input, sessionShare);
  const fixture = async (): Promise<Fixture> => {
    const { reviewRef, pass } = rpcContract.issueGuestPass.output.parse(await call("issueGuestPass", { threadId, previewOrigin: origin, deadline: Date.now() + 30_000 }));
    const receipt = rpcContract.captureGuest.output.parse(await call("captureGuest", {
      isolationVersion: 1, threadId, url, reviewRef, participantRef, pass, comment: "Synthetic fixture", clientId: "pp_fixture",
    }));
    return { reviewRef, pass, captureId: receipt.captureId, uploadToken: receipt.screenshotUpload!.token };
  };
  return { harness, call, fixture };
}

describe("guest RPC pass coverage", () => {
  it("lists exactly the guest RPCs that Pinpoint registers", async () => {
    const { harness } = await host();
    const registered = harness.inspection.registrations.rpcMethods;
    const guest = Object.keys(guestRpcContract).sort();
    expect(Object.keys(inputs).sort()).toEqual(guest);
    expect([...POSITIVE_ORDER].sort()).toEqual(guest);
    for (const method of guest) expect(registered, method).toContain(method);
    // A guest-looking RPC outside guestRpcContract would skip this whole table.
    const guestLooking = registered.filter((method) => /guest|public/i.test(method) && !guest.includes(method));
    expect(guestLooking.sort()).toEqual([...OWNER_GUEST_ADMIN].sort());
    // Every registered method comes from the declared contract, so none can hide from it.
    expect(registered.filter((method) => !(method in rpcContract))).toEqual([]);
  });

  const methods = Object.keys(inputs) as GuestMethod[];

  it.each(methods)("%s refuses a missing pass", async (method) => {
    const { call, fixture } = await host();
    const f = await fixture();
    const { pass: _omit, ...noPass } = inputs[method](f);
    await expect(call(method, noPass), "no pass key").rejects.toThrow();
    await expect(call(method, { ...noPass, pass: "" }), "empty pass").rejects.toThrow();
  });

  it.each(methods)("%s refuses a wrong pass", async (method) => {
    const { call, fixture } = await host();
    const f = await fixture();
    const other = await fixture();
    for (const pass of ["synthetic-wrong-pass", other.pass]) {
      await expect(call(method, inputs[method]({ ...f, pass })), "wrong pass").rejects.toMatchObject({ code: "forbidden" });
    }
  });

  it.each(methods)("%s refuses a revoked pass", async (method) => {
    const { call, fixture } = await host();
    const f = await fixture();
    await call("revokeGuestPass", { reviewRef: f.reviewRef });
    await expect(call(method, inputs[method](f)), "revoked pass").rejects.toMatchObject({ code: "forbidden" });
  });

  it("accepts the live pass on every guest RPC after the refusals left no side effects", async () => {
    const { call, fixture } = await host();
    const f = await fixture();
    const other = await fixture();
    // Wrong passes first: the upload token must survive them.
    for (const method of POSITIVE_ORDER) {
      await expect(call(method, inputs[method]({ ...f, pass: other.pass })), method).rejects.toMatchObject({ code: "forbidden" });
    }
    for (const method of POSITIVE_ORDER) {
      await expect(call(method, inputs[method](f)), method).resolves.toBeTruthy();
    }
  });
});
