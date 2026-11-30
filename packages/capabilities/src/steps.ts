import { CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";

export const stepOperations = Capability.make({
  id: "step-operations",
  name: "Step operations",
  description:
    "Reads a workflow step and works on it as its members do, entering values, records and items, proposing values for reviewed fields and commenting. A person reviews proposals and approves a calculated result.",
  requiredContext: ["stepId"],
  mcpServers: {
    step: {
      type: "local",
      command: ["node", `${CAPABILITIES_DIR}/step-tools.mjs`],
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
