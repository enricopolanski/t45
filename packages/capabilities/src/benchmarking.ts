import { CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";

export const benchmarking = Capability.make({
  id: "benchmarking",
  name: "Benchmarking",
  description:
    "Builds and runs benchmarks of a workflow step's agents and automations, reads their results and changes the agents and automations to improve them, as an admin does in settings.",
  mcpServers: {
    benchmarks: {
      type: "local",
      command: ["node", `${CAPABILITIES_DIR}/benchmark-tools.mjs`],
      codemode: false,
      environment: {
        T45_SERVER_URL: "{{serverUrl}}",
        T45_TOOL_TOKEN: "{{token}}",
        T45_TOOL_INSTANCE: "{{instanceId}}",
      },
    },
  },
  note: `Benchmarks measure which agent or automation, on which model, does a workflow step best, at what cost and time. Work with the person in this order, one topic at a time:

1. Ask which workflow step to measure and what a good result is there. Read it with list_workflows and get_step_flow: each path through its flow ends at a stop (the step blocked with a comment) or the end (the step completed), and each box names the outputs it must produce. Ask about what the flow doesn't settle; never guess an expected value.
2. Propose the cases as one table, one row per path worth running (the covering paths first), with what the case starts from and the outcome and checks it expects. Build nothing until the person agrees.
3. Build: create_benchmark for the agent or automation. For either, add_flow_cases drafts one case per path; bind each with update_case and a recordedRun from overview's recordedRuns on the step (an automation needs a run of its first phase), then give its expected outputs. When no draft fits, add_case from a recordedRun, titled after the path it follows; when no recorded run fits a path, tell the person which run is missing. Give each case what it needs to be repeatable: files the person uploaded (upload_file, then their ids), captured pages, pinned records, or the handoff of an earlier phase.
4. Run the cheapest model first on few cases, then widen. Before every run, say how many attempts it makes (variants × models × cases) and what it should cost from earlier results, and wait for the person's go ahead. Only one run at a time: start_run answers at once, the run takes minutes to hours, so check back with run_results instead of waiting on it.
5. Explain the results in one table: each variant and model with its cases passed, checks passed, cost and time. Then name the failing checks that matter, reading attempt_details for why.
6. Propose one targeted change at a time to the agent's instructions or model, or to the automation's phase prompts, saying which failing checks it should fix. Apply it with update_agent or update_automation only once the person agrees, then rerun the cases it affects. Stop when results stop improving.

Never delete anything. Built-in agents, your own setup and automations you run can't be changed; anything else about an agent or automation is for the person to change in settings.`,
});
