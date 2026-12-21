import { z } from "zod";
import { requireDoc, touchLlm, type ToolContext } from "../context.js";

export const setStatusDescription =
  "Tell the people on the canvas whether you are working. Call set_status({working: true}) when you start a task and set_status({working: false}) when you are done. Shows as \"Claude working\" or \"Claude idle\" in the editor. Other tool calls do not change it. `note` is an optional short remark (not shown yet).";

export const setStatusShape = {
  working: z.boolean().describe("true when you start a task, false when you are done"),
  note: z.string().optional().describe("Optional short remark"),
};

export interface SetStatusResult {
  working: boolean;
}

export function setStatus(ctx: ToolContext, args: { working: boolean; note?: string | undefined }): SetStatusResult {
  const doc = requireDoc(ctx);
  touchLlm({ doc }, undefined, args.working);
  return { working: args.working };
}
