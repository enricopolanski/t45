import { CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";

export const automationRunning = Capability.make({
  id: "automation-running",
  name: "Run automations",
  description:
    "Starts the automations people let other agents' runs start, each with an input, and waits for each run's result. A run starts one only when everyone it acts for is an organization admin who can use that automation's agent, and never one it runs under.",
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
