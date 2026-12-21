import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const threadId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const browserHandoffHostContract = defineRpcContract({
  browserThreadControl: {
    input: z.object({ threadId, action: z.enum(["pause", "resume", "show", "close", "discard"]) }).strict(),
    // pause also reports where a native window is, so the card can point a person at it.
    output: z.object({ ok: z.boolean(), error: z.string().max(2000).optional(), placement: z.enum(["desktop", "private"]).optional(), workspace: z.string().max(80).optional() }),
  },
});
const generation = z.string().uuid(), connection = z.string().uuid();
const session = { threadId, generation };
const lease = { ...session, connection };
export const browserLiveState = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("closed") }),
  z.object({ kind: z.enum(["watch", "handoff", "manual"]), generation })
]);
export type BrowserLiveState = z.infer<typeof browserLiveState>;
const binding = { expires: z.number(), control: z.boolean() };
const browserConnection = z.discriminatedUnion("kind", [
  // stream: this host can send a live screencast over the viewer socket.
  z.object({ kind: z.literal("page"), token: z.string(), stream: z.boolean().optional(), ...binding }),
  z.object({ kind: z.literal("desktop"), url: z.string(), ...binding }),
  z.object({ kind: z.literal("elsewhere") })
]);
export type BrowserConnection = z.infer<typeof browserConnection>;
export const browserHandoffRpcContract = defineRpcContract({
  openBrowserView: { input: z.object({ threadId }).strict(), output: browserLiveState },
  getBrowserView: { input: z.object({ threadId }).strict(), output: browserLiveState },
  closeBrowserView: { input: z.object({ threadId, generation: generation.optional() }).strict(), output: z.null() },
  connectBrowserView: { input: z.object({ ...lease, control: z.boolean(), origin: z.string().max(512).optional(), pageOnly: z.boolean().optional(), previous: connection.optional() }).strict(), output: browserConnection },
  disconnectBrowserView: { input: z.object(lease).strict(), output: z.null() },
  returnBrowserControl: { input: z.object(lease).strict(), output: z.null() },
});

export const browserHandoffAnswer = z.union([
  z.object({ done: z.boolean() }).strict(),
  z.object({ reply: z.string().trim().min(1).max(4000) }).strict(),
]);
