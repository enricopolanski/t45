import { makeOperations, type ToolEnvironment, type ToolProgram } from "../tool-host.ts";

export const stepReviewTools = (environment: ToolEnvironment): ToolProgram => {
  const { rpcTool } = makeOperations(environment);
  const step = { stepId: environment.variables.T45_STEP_ID! };
  return {
    name: "step-review-tools",
    tools: [
      rpcTool(
        "get_step",
        "workflows.getStep",
        "Read the current step, its proposals, evidence and calculated result before reviewing.",
        step,
      ),
      rpcTool(
        "review_proposals",
        "workflows.reviewProposals",
        "Approve or discard proposals on one field. Supply its fieldKey, approveIds and discardIds. Leave the other list empty for a single decision. You cannot review proposals made by you or your callers.",
        step,
      ),
      rpcTool(
        "approve_calculation",
        "workflows.approveCalculatedStep",
        "Approve the calculated result you reviewed. Supply its current revision from calculatedReview.result. The approval is refused if the result has changed or is incomplete.",
        step,
      ),
    ],
    failure: "The step could not be reviewed.",
  };
};
