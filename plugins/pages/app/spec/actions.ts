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

export const specActions = [openFileAction];
