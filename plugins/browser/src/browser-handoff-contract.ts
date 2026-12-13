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
export const browserLiveState=z.object({kind:z.enum(["closed","local","watch","handoff"]),url:z.string().optional()});
export type BrowserLiveState=z.infer<typeof browserLiveState>;
export const browserHandoffRpcContract = defineRpcContract({
  openBrowserView:{input:z.object({threadId}).strict(),output:browserLiveState},
  getBrowserView:{input:z.object({threadId}).strict(),output:browserLiveState},
  closeBrowserView:{input:z.object({threadId}).strict(),output:z.null()},
  showBrowserHandoff: { input: z.object({ threadId }).strict(), output: z.object({ ok: z.boolean() }) },
  refreshBrowserHandoff: {
    input: z.object({ threadId }).strict(),
    output: z.object({ viewerUrl: z.string().optional(), viewerExpiresAt: z.number().optional(), inlineViewer: z.boolean() }),
  },
});

export const browserHandoffAnswer = z.union([
  z.object({ done: z.boolean() }).strict(),
  z.object({ reply: z.string().trim().min(1).max(4000) }).strict(),
]);
