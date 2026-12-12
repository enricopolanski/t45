import { makeStepCapability } from "./steps.ts";
import { STEP_COMPLETION_CAPABILITY_ID } from "@t45/contracts/resources/AgentTools";

export const stepCompletion = makeStepCapability(
  {
    id: STEP_COMPLETION_CAPABILITY_ID,
    name: "Step completion",
    description: "Finishes the current step and advances the ticket.",
  },
  "step_completion",
  "step-completion-tools",
);
