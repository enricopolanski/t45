import { makeOperations, type ToolEnvironment, type ToolProgram } from "../tool-host.ts";

export const stepCompletionTools = (environment: ToolEnvironment): ToolProgram => {
  const { rpcTool } = makeOperations(environment);
  const step = { stepId: environment.variables.T45_STEP_ID! };
  return {
    name: "step-completion-tools",
    tools: [
      rpcTool(
        "mark_done",
        "workflows.markStepDone",
        "Mark the current step done and move the ticket to its next step. The workflow checks that the step is complete and the next step can start.",
        step,
      ),
      rpcTool(
        "send_event",
        "workflows.sendStepEvent",
        "Move the ticket on from the current step with one of the workflow's own events, which the step lists under `events`: each has its name, its label and whether it takes a reason, such as why a draft goes back. One that completes the step needs it complete, as marking it done does.",
        step,
      ),
    ],
    failure: "The step could not be completed.",
  };
};
