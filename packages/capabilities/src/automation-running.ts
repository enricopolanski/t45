import { CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";

export const automationRunning = Capability.make({
  id: "automation-running",
  name: "Run automations",
  description:
    "Runs available programs and automations, sends events to their executions and reads their results.",
  mcpServers: {
    automations: {
      type: "local",
      command: ["node", `${CAPABILITIES_DIR}/automation-tools.mjs`],
      codemode: false,
      environment: {
        T45_SERVER_URL: "{{serverUrl}}",
        T45_TOOL_TOKEN: "{{token}}",
        T45_TOOL_INSTANCE: "{{instanceId}}",
      },
    },
  },
});
