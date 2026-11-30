import { CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";
import {
  REPORTING_CAPABILITY_ID,
  RUN_REPORTING_CAPABILITY_ID,
} from "@t45/contracts/resources/AgentTools";

export const progressReporting = Capability.make({
  id: REPORTING_CAPABILITY_ID,
  name: "Progress reporting",
  description: "Reports what the agent is doing during its work.",
  mcpServers: {
    progress: {
      type: "local",
      command: ["node", `${CAPABILITIES_DIR}/report-tools.mjs`],
      codemode: false,
      environment: {
        T45_SERVER_URL: "{{serverUrl}}",
        T45_TOOL_TOKEN: "{{token}}",
        T45_TOOL_INSTANCE: "{{instanceId}}",
      },
    },
  },
  note: "Call progress_report when you start work and whenever your activity meaningfully changes. Use one brief, concrete sentence describing what you are doing, such as ‘Checking invoices against purchase orders.’ Report useful changes, not every action. These updates appear beside the run's status. Reporting does not finish the run or complete a workflow step.",
});

export const runReporting = Capability.make({
  id: RUN_REPORTING_CAPABILITY_ID,
  name: "Run reporting",
  description: "Writes the run's report: a recap of what the agent did and found.",
  mcpServers: {
    run: {
      type: "local",
      command: ["node", `${CAPABILITIES_DIR}/run-report-tools.mjs`],
      codemode: false,
      environment: {
        T45_SERVER_URL: "{{serverUrl}}",
        T45_TOOL_TOKEN: "{{token}}",
        T45_TOOL_INSTANCE: "{{instanceId}}",
      },
    },
  },
  note: "Call run_write_report only when your instructions ask for a report of your run, and then once, after your work is done: a Markdown recap of what you did and found, for the people who follow the work, in English, German and Italian. It is never a progress update.",
});
