import { makeOperations, type ToolEnvironment, type ToolProgram } from "../tool-host.ts";

export const automationRunningTools = (environment: ToolEnvironment): ToolProgram => {
  const { readOperation, rpcTool } = makeOperations(environment);
  const runAutomation = rpcTool(
    "run_automation",
    "automations.runForAgent",
    "Start a run of an automation from list_startable_automations, with the input after its prompt, and wait until it ends: it answers the run's status, the report it wrote, its final answer and, when the automation has a result schema, the result it returned. Several calls in one message run at the same time.",
  );
  return {
    name: "automation-tools",
    tools: [
      rpcTool(
        "list_programs",
        "programs.list",
        "List programs you can start. Each protocol describes the input, incoming and outgoing event data, and final output using JSON Schema.",
      ),
      rpcTool(
        "start_program",
        "programs.start",
        "Start an independent execution of a listed program. Use the returned id as executionId to exchange messages, check results or stop this execution.",
      ),
      rpcTool(
        "send_program_event",
        "programs.send",
        "Send an incoming event to your running execution. Use the exact type and data from its protocol. Returns its current status, emitted events and any final output.",
      ),
      rpcTool(
        "get_program_execution",
        "programs.getExecution",
        "Read one execution you started, including emitted events and its final output when available.",
      ),
      rpcTool(
        "stop_program",
        "programs.stop",
        "Stop a running execution you started and its active children.",
      ),
      {
        name: "list_startable_automations",
        description:
          "List the automations you can start with run_automation: each one's id, title, what its prompt asks first, and the JSON Schema of the result its runs return, if any.",
        inputSchema: { type: "object", properties: {} },
        call: async () => {
          const automations = (await readOperation(
            "automations.listStartable",
            {},
          )) as ReadonlyArray<{
            readonly id: string;
            readonly title: string;
            readonly prompt: string;
            readonly resultSchema?: unknown;
          }>;
          return JSON.stringify(
            automations.map(({ id, title, prompt, resultSchema }) => ({
              id,
              title,
              prompt: prompt.split("\n\n")[0],
              resultSchema: resultSchema ?? null,
            })),
          );
        },
      },
      {
        ...runAutomation,
        // The server answers a long run as still running, so no request outwaits a timeout.
        call: async (input) => {
          let run = JSON.parse(await runAutomation.call(input)) as {
            readonly chatId: string;
            readonly status: string;
          };
          while (run.status === "running")
            run = (await readOperation("automations.waitForRun", {
              chatId: run.chatId,
            })) as typeof run;
          return JSON.stringify(run);
        },
      },
      {
        name: "wait_for_run_by_reference",
        description:
          "Wait until the run that a webhook started with this reference ends, and answer it as run_automation does. Waits up to 10 minutes for such a run to start. Several calls in one message wait at the same time.",
        inputSchema: {
          type: "object",
          properties: {
            reference: { type: "string", description: "The reference the run was started with." },
          },
          required: ["reference"],
        },
        call: async ({ reference }) => {
          // Each empty answer comes after the server waited 90 s for the run to start.
          for (let emptyAnswers = 0; ;) {
            const run = (await readOperation("automations.waitForReference", { reference })) as {
              readonly status: string;
            } | null;
            if (run !== null && run.status !== "running") return JSON.stringify(run);
            if (run === null && ++emptyAnswers >= 7)
              return `No run has started with the reference ${String(reference)} in 10 minutes.`;
          }
        },
      },
    ],
    failure: "Running the automation failed.",
  };
};
