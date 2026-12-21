import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const page = { current: id, document: id };
const point = { x: z.number().min(0).max(16384), y: z.number().min(0).max(16384) };
export const viewerAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("frame") }).strict(),
  z.object({
    type: z.literal("pointer"), ...page, ...point, event: z.enum(["down", "up", "move", "tap"]),
    button: z.enum(["left", "middle", "right"]).optional(), buttons: z.number().int().min(0).max(7).optional(),
    clickCount: z.number().int().min(1).max(3).optional(), modifiers: z.number().int().min(0).max(15).optional(),
    trail: z.array(z.object(point).strict()).max(63).optional(),
  }).strict().refine(action => !action.trail || action.event === "move"),
  z.object({ type: z.literal("tab"), target: id, current: id }).strict(),
  z.object({ type: z.literal("scroll"), ...page, ...point, deltaY: z.number().min(-1000).max(1000) }).strict(),
  z.object({ type: z.literal("dialog"), current: id, accept: z.boolean(), promptText: z.string().max(4096).optional() }).strict(),
  z.object({ type: z.literal("text"), ...page, text: z.string().max(4096) }).strict(),
  z.object({ type: z.literal("key"), ...page, key: z.string().min(1).max(40), modifiers: z.array(z.enum(['Control', 'Alt', 'Shift', 'Meta'])).max(4).optional() }).strict(),
]);
const desktopOwner = z.object({ pid: z.number().int().min(2), start: z.string().regex(/^\d+$/) }).strict();
export const browserDesktopTarget = z.object({ display: z.string().regex(/^:\d+$/), authority: z.string().min(1).max(4096), vncSocket: z.string().regex(/^\/tmp\/bb-vnc-[a-f0-9]{32}\.sock$/).optional(), owner: desktopOwner, displayOwner: desktopOwner }).strict();
export type ViewerAction = z.infer<typeof viewerAction>;
export const viewTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["page", "relay"]) }).strict(),
  z.object({ kind: z.literal("desktop"), target: browserDesktopTarget }).strict(),
]);
// One stream line is a JSON message from docker/viewer-stream.mjs.
export const STREAM_LINE_LIMIT = 4 * 1024 * 1024;
export const browserViewerHostContract = defineRpcContract({
  browserViewTarget: { input: z.object({ threadId: id }).strict(), output: viewTarget },
  browserViewerControl: { input: z.object({ threadId: id, action: viewerAction }).strict(), output: z.object({ ok: z.boolean(), data: z.string().max(8 * 1024 * 1024) }) },
  browserViewerStream: { input: z.object({ threadId: id, streamId: id }).strict(), output: z.object({ code: z.number().int() }) },
  browserViewerStreamInput: { input: z.object({ streamId: id, lines: z.array(z.string().max(STREAM_LINE_LIMIT)).min(1).max(64) }).strict(), output: z.object({ ok: z.boolean() }) },
});
export const browserViewerSignals = {
  viewerStream: { payload: z.object({ streamId: id, line: z.string().max(STREAM_LINE_LIMIT) }).strict() },
};
