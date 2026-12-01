import { makeOperations, type ToolEnvironment, type ToolProgram } from "../tool-host.ts";

export const stepCompletionTools = (environment: ToolEnvironment): ToolProgram => ({
  name: "step-completion-tools",
  tools: [
    makeOperations(environment).rpcTool(
      "mark_done",
      "workflows.markStepDone",
      "Mark the current step done and move the ticket to its next step. The workflow checks that the step is complete and the next step can start.",
      { stepId: environment.variables.T45_STEP_ID! },
    ),
  ],
  failure: "The step could not be completed.",
});
