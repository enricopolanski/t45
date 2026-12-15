// @effect-diagnostics cryptoRandomUUID:off - Tools run as plain async calls, outside an Effect runtime.
import { makeOperations, type ToolEnvironment, type ToolProgram } from "../tool-host.ts";

/** How a run stands, as `programs.wait` and `automations.waitForReference` answer it. */
interface Outcome {
  readonly status: string;
  readonly heldBy: unknown;
}

/** Still going on its own: a run held up waits for someone, so waiting longer won't end it. */
const isGoing = ({ status, heldBy }: Outcome) =>
  (status === "running" || status === "closing") && heldBy === null;

export const automationRunningTools = (environment: ToolEnvironment): ToolProgram => {
  const { readOperation } = makeOperations(environment);
  // The server answers a long run as still going, so no request outwaits a timeout.
  const waitFor = async (executionId: string) => {
    let outcome = (await readOperation("programs.wait", { executionId })) as Outcome;
    while (isGoing(outcome))
      outcome = (await readOperation("programs.wait", { executionId })) as Outcome;
    return outcome;
  };
  return {
    name: "automation-tools",
    tools: [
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
        name: "run_automation",
        description:
          "Start a run of an automation from list_startable_automations, with the input after its prompt, and wait until it ends. It answers how the run ended: its status, its output (the report it wrote, its final answer and, when the automation has a result schema, the result it returned) and, when it failed, why. A run that lost its runner waits for a person to settle it: then heldBy says which execution and why, and the run is still going. The run belongs to yours and stops when yours ends, finished, failed or stopped, so wait for it before you end. Several calls in one message run at the same time.",
        inputSchema: {
          type: "object",
          properties: {
            automationId: { type: "string", description: "The automation's id." },
            input: { type: "string", description: "What the run reads after the prompt." },
          },
          required: ["automationId", "input"],
        },
        call: async ({ automationId, input }) => {
          const { executionId } = (await readOperation("programs.start", {
            programId: automationId,
            input: { text: input },
            // Names this call's run, so a request sent again starts it once.
            commandId: crypto.randomUUID(),
          })) as { readonly executionId: string };
          return JSON.stringify(await waitFor(executionId));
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
            const run = (await readOperation("automations.waitForReference", {
              reference,
            })) as Outcome | null;
            if (run !== null && !isGoing(run)) return JSON.stringify(run);
            if (run === null && ++emptyAnswers >= 7)
              return `No run has started with the reference ${String(reference)} in 10 minutes.`;
          }
        },
      },
    ],
    failure: "Running the automation failed.",
  };
};
