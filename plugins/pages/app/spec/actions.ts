import { defineAction } from "@openuidev/react-lang";
import { z } from "zod";

export const openFileAction = defineAction({
  name: "OpenFile",
  description: "Open a workspace file in BB's file preview, optionally at a one-based line or line range.",
  params: z.object({
    path: z.string(),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
  }),
});

export const copyTextAction = defineAction({
  name: "CopyText",
  description: "Copy a string to the user's clipboard.",
  params: z.object({
    text: z.string(),
  }),
});

export const openPageAction = defineAction({
  name: "OpenPage",
  description: "Open a published BB page in the Pages viewer, optionally at a version ID.",
  params: z.object({
    pageId: z.string(),
    versionId: z.string().optional(),
  }),
});

export const openThreadAction = defineAction({
  name: "OpenThread",
  description: "Navigate to another BB thread by thread ID, optionally in a split pane.",
  params: z.object({
    threadId: z.string(),
    split: z.boolean().optional(),
  }),
});

export const pinCardAction = defineAction({
  name: "PinCard",
  description: "Pin the current interactive OpenUI card to the thread header.",
  params: z.object({
    title: z.string().optional(),
  }),
});

export const specActions = [openFileAction, copyTextAction, openPageAction, openThreadAction, pinCardAction];
