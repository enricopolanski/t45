import { makeStepCapability } from "./steps.ts";

export const stepScripts = makeStepCapability(
  {
    id: "step-scripts",
    name: "Step scripts",
    description:
      "Reads and changes the scripts behind a step's calculation and file export, in a chat held on the step.",
  },
  "step_scripts",
  "step-script-tools",
);
