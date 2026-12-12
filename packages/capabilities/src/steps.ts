import { CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";
import { STEP_REVIEW_CAPABILITY_ID } from "@t45/contracts/models/Workflow";

export const makeStepCapability = (
  definition: Pick<Capability, "id" | "name" | "description">,
  server: string,
  program: string,
) =>
  Capability.make({
    ...definition,
    requiredContext: ["stepId"],
    mcpServers: {
      [server]: {
        type: "local",
        command: ["node", `${CAPABILITIES_DIR}/${program}.mjs`],
        codemode: false,
        environment: {
          T45_SERVER_URL: "{{serverUrl}}",
          T45_TOOL_TOKEN: "{{token}}",
          T45_TOOL_INSTANCE: "{{instanceId}}",
          T45_STEP_ID: "{{stepId}}",
        },
      },
    },
  });

export const stepOperations = makeStepCapability(
  {
    id: "step-operations",
    name: "Step operations",
    description:
      "Reads a workflow step, enters values, records and items, proposes values for reviewed fields and comments on the step.",
  },
  "step",
  "step-tools",
);

export const stepReview = makeStepCapability(
  {
    id: STEP_REVIEW_CAPABILITY_ID,
    name: "Step review",
    description:
      "Reviews other participants’ proposals and approves calculated results. With Step operations, also edits reviewed fields. Finishing a step needs Step completion.",
  },
  "step_review",
  "step-review-tools",
);
