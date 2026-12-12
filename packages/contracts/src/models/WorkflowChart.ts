import type { Configuration, StateNode, Transition } from "./Statechart.ts";
import { type StepDefinition, stepNodes, type Ticket } from "./Workflow.ts";

/**
 * What a ticket does as its workflow moves, carried out by the ticket in the event's transaction.
 * `step` names a step definition: the ticket's step of that definition.
 */
export type TicketAction =
  | { readonly type: "finish" }
  | { readonly type: "cancel" }
  | {
      readonly type:
        | "enter"
        | "startEntryAutomations"
        | "complete"
        | "block"
        | "unblock"
        | "continueAutomation"
        | "reportRunEnd";
      readonly step: string;
    };

export type WorkflowChart = StateNode<TicketAction>;

/** What participants and the ticket's runs tell a ticket about one of its steps. */
export type StepEventVerb = "complete" | "block" | "unblock" | "ended";

export const stepEvent = (verb: StepEventVerb, stepDefinitionId: string) =>
  `${verb}:${stepDefinitionId}`;

/**
 * The workflow as a statechart. An open ticket is in one of its steps at a time, in their order,
 * then done; it can be cancelled from any of them. A step is parallel: its own work, working or
 * blocked, beside one region per sub-step, each ending completed. Completing a step leaves it for
 * the next. A run's end continues its automation while its step works, and otherwise only
 * reports.
 *
 * Steps are keyed by their index among their siblings: their ids may hold any character, and
 * index keys keep the definitions' order.
 */
export const workflowChart = (steps: ReadonlyArray<StepDefinition>): WorkflowChart => ({
  on: Object.fromEntries(
    stepNodes(steps).map(({ step: { id: step } }) => [
      stepEvent("ended", step),
      { actions: [{ type: "reportRunEnd", step }] },
    ]),
  ),
  states: {
    open: {
      on: { cancel: { target: "cancelled" } },
      states: Object.fromEntries(
        steps.map((step, index) => [
          index,
          stepState(step, `open/${index}`, index + 1 < steps.length ? `open/${index + 1}` : "done"),
        ]),
      ),
    },
    done: { entry: [{ type: "finish" }] },
    cancelled: { entry: [{ type: "cancel" }] },
  },
});

const stepState = (definition: StepDefinition, path: string, next: string): WorkflowChart => {
  const step = definition.id;
  const on = (verb: StepEventVerb, transition: Transition<TicketAction>) => [
    stepEvent(verb, step),
    transition,
  ];
  return {
    type: "parallel",
    entry: [{ type: "enter", step }],
    invoke: [{ type: "startEntryAutomations", step }],
    states: {
      self: {
        states: {
          working: {
            on: Object.fromEntries([
              on("complete", { target: next, actions: [{ type: "complete", step }] }),
              on("block", { target: `${path}/self/blocked`, actions: [{ type: "block", step }] }),
              on("ended", { actions: [{ type: "continueAutomation", step }] }),
            ]),
          },
          blocked: {
            on: Object.fromEntries([
              on("unblock", {
                target: `${path}/self/working`,
                actions: [{ type: "unblock", step }],
              }),
            ]),
          },
        },
      },
      ...Object.fromEntries(
        definition.subSteps.map((child, index) => {
          const region = `${path}/${index}`;
          const active = stepState(child, `${region}/active`, `${region}/completed`);
          return [index, { states: { active, completed: {} } }];
        }),
      ),
    },
  };
};

/** Where `ticket` is in its workflow's chart, read from its status and its steps' statuses. */
export const ticketConfiguration = (
  steps: ReadonlyArray<StepDefinition>,
  ticket: Ticket,
): Configuration => {
  if (ticket.status.type !== "open") return [ticket.status.type];
  const leavesOf = (
    definition: StepDefinition,
    path: string,
    parentId: string | null,
  ): ReadonlyArray<string> => {
    const step = ticket.steps.findLast(
      (candidate) =>
        candidate.stepDefinitionId === definition.id && candidate.parentStepId === parentId,
    );
    if (step === undefined) return [];
    if (step.status.type === "completed") return parentId === null ? [] : [`${path}/completed`];
    const own = parentId === null ? path : `${path}/active`;
    return [
      `${own}/self/${step.status.type}`,
      ...definition.subSteps.flatMap((child, index) => leavesOf(child, `${own}/${index}`, step.id)),
    ];
  };
  return steps.flatMap((step, index) => leavesOf(step, `open/${index}`, null));
};
