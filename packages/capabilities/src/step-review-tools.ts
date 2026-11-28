import { rpcTool } from "./mcp-stdio.ts";

export const stepReviewTools = (bound: Record<string, string> = {}) => [
  rpcTool(
    "review_proposals",
    "workflows.reviewProposals",
    "Approve and/or discard open proposals on one reviewed step field atomically.",
    bound,
  ),
  rpcTool(
    "set_calculated_row",
    "workflows.setCalculatedStepRow",
    "Save manual edits on one row of a reviewed calculation step.",
    bound,
  ),
  rpcTool(
    "approve_calculation",
    "workflows.approveCalculatedStep",
    "Approve the current revision of a reviewed calculation step.",
    bound,
  ),
];
