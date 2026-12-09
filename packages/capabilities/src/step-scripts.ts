import { CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";

export const stepScripts = Capability.make({
  id: "step-scripts",
  name: "Step scripts",
  description:
    "Reads and changes the scripts behind a step's calculation and file export, in a chat held on the step.",
  requiredContext: ["stepId"],
  mcpServers: {
    step_scripts: {
      type: "local",
      command: ["node", `${CAPABILITIES_DIR}/step-script-tools.mjs`],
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
