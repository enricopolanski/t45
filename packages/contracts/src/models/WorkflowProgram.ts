/**
 * A workflow version as a program: a chart whose states are its steps, run once per ticket. Top
 * steps follow one another; a step's sub-steps run side by side within it and must all be
 * completed before it can be. Each step works or is blocked, and holds the runs of its automations
 * as children: a run on the step is a child the step's state starts and stops. A top step with a
 * script calculator also holds its calculation, a child that runs the script whenever the host finds
 * the step's inputs changed. The chart holds the structure alone; what a step shows and asks for
 * stays in its definition, so editing fields never changes running tickets. States and slots are
 * named by the steps' and automations' ids, so reordering steps keeps them across versions.
 */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { StateValue } from "xstate";

import type { Action, Chart, Guard, Selector, State, Transition } from "./Chart.ts";
import { FINISH, MentionRequest } from "./AutomationProgram.ts";
import type { ProgramProtocol } from "./Program.ts";
import { scriptProgramId } from "./StepCalculator.ts";
import { valueSchemaOf } from "./ValueSchema.ts";
import type { StepDefinition } from "./Workflow.ts";

/**
 * What a ticket starts with: the projection's own fields, the first step's provided values, and
 * the command that opened it, which the first step's history starts with.
 */
export const TicketInput = Schema.Struct({
  workflowVersionId: Schema.String,
  title: Schema.String,
  description: Schema.String,
  creatorUserId: Schema.NullOr(Schema.String),
  values: Schema.Record(Schema.String, Schema.Json),
  command: Schema.Literals(["workflows.startTicket", "workflows.fileSupportRequest"]),
});
export type TicketInput = typeof TicketInput.Type;

/** Completes a step; the run in slot `keep`, whose agent asks, finishes its phase instead of stopping. */
export const DoneEvent = Schema.Struct({ step: Schema.String, keep: Schema.NullOr(Schema.String) });
export const BlockEvent = Schema.Struct({ step: Schema.String, reason: Schema.String });
export const StepEvent = Schema.Struct({ step: Schema.String });
export const CancelEvent = Schema.Struct({ reason: Schema.NullOr(Schema.String) });
/** Asks for an automation's run on a working step; the host checks who asks before it starts. */
export const RunEvent = Schema.Struct({
  step: Schema.String,
  automation: Schema.String,
  isMention: Schema.Boolean,
  request: Schema.NullOr(MentionRequest),
});
/**
 * The host's own event: starts an automation's run on a step, stopping its earlier run of the same
 * kind there, for whoever caused it together with the step's assignee. No protocol takes it, so
 * no caller starts a run as someone else. `startedBy` is who the run says started it.
 */
export const START_RUN = "START_RUN";
export const StartRunEvent = Schema.Struct({
  ...RunEvent.fields,
  isAutomatic: Schema.Boolean,
  startedBy: Schema.String,
});
/** Stops an automation's runs on a step, those people started and those a mention started. */
export const StopRunEvent = Schema.Struct({ step: Schema.String, automation: Schema.String });
/** A change to a ticket's data, by the command that makes it; its position stays. */
export const UpdateEvent = Schema.Struct({ command: Schema.String, input: Schema.Json });
/**
 * The reviews a working step takes, by event, with the command each is: a field proposed, a
 * proposal approved or discarded, a record entry confirmed, a calculation approved. Each is its
 * own transition, whose sender the host authorizes for that review.
 */
export const REVIEWS = {
  PROPOSE_FIELD: "proposeStepField",
  APPROVE_PROPOSAL: "approveProposal",
  DISCARD_PROPOSAL: "discardProposal",
  REVIEW_PROPOSALS: "reviewProposals",
  CONFIRM_RECORD: "confirmRecordEntry",
  APPROVE_CALCULATION: "approveCalculatedStep",
} as const;
/** A review of the step `step` (its definition id), with its command's input. */
const ReviewEvent = Schema.Struct({ step: Schema.String, input: Schema.Json });

export const TicketOutcome = Schema.Struct({ outcome: Schema.Literals(["done", "cancelled"]) });
export type TicketOutcome = typeof TicketOutcome.Type;

/** The host's own event: no run of a done ticket is left, so its execution ends. */
export const CLOSED = "CLOSED";
/**
 * The host's own event: a top step's calculation inputs changed, so the step runs its script on
 * them. Its payload is `{step, revision, inputs}`; a revision the step already calculates is ignored.
 */
export const CALCULATE = "CALCULATE";
/** Something a calculation reads outside its ticket changed, such as a record or its script. */
export const INPUTS_CHANGED = "INPUTS_CHANGED";

/** What the workflow host performs inside a ticket's turns. */
export const WORKFLOW_EFFECTS = [
  "open",
  "enter",
  "complete",
  "block",
  "unblock",
  "cancel",
  "update",
  ...Object.values(REVIEWS),
  "startRun",
  "stopRun",
  "runEnded",
  "close",
  "refresh",
  "calculated",
] as const;

const read = (from: "input" | "data" | "event", ...path: ReadonlyArray<string>): Selector => ({
  read: from,
  path,
});
const value = (literal: Schema.Json): Selector => ({ value: literal });
const effect = (name: (typeof WORKFLOW_EFFECTS)[number], params?: Selector): Action =>
  params === undefined ? { type: "effect", name } : { type: "effect", name, params };
const payloadIs = (key: string, literal: Schema.Json): Guard => ({
  equals: [read("event", "payload", key), value(literal)],
});
/** A step's state, keyed by its id (generated from the key alphabet). */
const keyOf = (step: StepDefinition) => `s_${step.id}`;

/** The child slot of an automation's runs on a step: one for its started runs, one for mentions. */
const runSlot = (step: StepDefinition, automation: string, isMention: boolean) =>
  `${isMention ? "m" : "r"}_${step.id}_${automation}`;

/** Whether a ticket's child slot holds a run, whose input its host writes, or a calculation. */
export const isRunSlot = (slot: string) => slot.startsWith("r_") || slot.startsWith("m_");

/** The child slot of a top step's calculation; the chart keeps the revision it calculates under it. */
const calculationSlot = (step: StepDefinition) => `c_${step.id}`;

type Located = {
  readonly step: StepDefinition;
  readonly isTop: boolean;
  /** The absolute reference of the state that holds the step's status and sub-steps. */
  readonly ref: string;
};

/** Every step with where its state is: a top step is its own state, a sub-step's is `open`. */
const locate = (
  steps: ReadonlyArray<StepDefinition>,
  parent: Located | null = null,
): ReadonlyArray<Located> =>
  steps.flatMap((step) => {
    const key = keyOf(step);
    const located = {
      step,
      isTop: parent === null,
      ref: parent === null ? `#${key}` : `${parent.ref}.${key}.open`,
    };
    return [located, ...locate(step.subSteps, located)];
  });

const slotsOf = ({ step }: Located) =>
  step.automationIds.flatMap((automation) => [
    { automation, isMention: false, slot: runSlot(step, automation, false) },
    { automation, isMention: true, slot: runSlot(step, automation, true) },
  ]);

/** A run's end reaches the ticket wherever it is: a done ticket closes once its last run ends. */
const runEndedHandler = (located: Located, automation: string, isMention: boolean) => {
  const params: Selector = {
    object: {
      step: value(located.step.id),
      automation: value(automation),
      isMention: value(isMention),
      event: read("event"),
    },
  };
  return [
    { guard: { in: "#closing" }, actions: [effect("runEnded", params), effect("close")] },
    { actions: [effect("runEnded", params)] },
  ] satisfies ReadonlyArray<Transition>;
};

/**
 * A top step's calculation: idle until the host raises CALCULATE with inputs of a revision it isn't
 * already calculating, which restarts the script on them. The output reaches the host with the
 * revision it was calculated for; a failed script leaves the step's last result.
 */
const calculationState = (step: StepDefinition, automation: string, slot: string): State => ({
  initial: "idle",
  states: {
    idle: {},
    running: {
      invoke: [
        {
          id: slot,
          program: { program: scriptProgramId(automation) },
          input: read("event", "payload", "inputs"),
          onDone: {
            target: "idle",
            actions: [
              effect("calculated", {
                object: {
                  step: value(step.id),
                  revision: read("data", slot),
                  output: read("event", "output"),
                },
              }),
            ],
          },
          onError: { target: "idle" },
        },
      ],
    },
  },
  on: {
    [CALCULATE]: {
      guard: {
        and: [
          payloadIs("step", step.id),
          { not: { equals: [read("event", "payload", "revision"), read("data", slot)] } },
        ],
      },
      target: "calculation.running",
      actions: [{ type: "assign", path: [slot], value: read("event", "payload", "revision") }],
    },
  },
});

/** The state of a step: its status beside its sub-steps, its runs, its completion. */
const stepState = (located: Located, target: string, onLeave: ReadonlyArray<Action>): State => {
  const { step, ref } = located;
  const subSteps = step.subSteps.map((subStep) => {
    const subRef = `${ref}.${keyOf(subStep)}`;
    const sub = { step: subStep, isTop: false, ref: `${subRef}.open` };
    return {
      key: keyOf(subStep),
      completed: `${subRef}.completed`,
      state: {
        initial: "open",
        states: { open: stepState(sub, "completed", []), completed: { type: "final" } },
      } satisfies State,
    };
  });
  const slots = slotsOf(located);
  const isThisStep = payloadIs("step", step.id);
  const isWorking: Guard = { and: [isThisStep, { in: `${ref}.status.working` }] };
  const isCompletable: Guard = {
    and: [isWorking, ...subSteps.map(({ completed }) => ({ in: completed }))],
  };
  const stopAll = slots.map(({ slot }): Action => ({ type: "stop", id: slot }));
  const complete = effect("complete", read("event", "payload"));
  const done: Array<Transition> = [
    ...slots.map(({ slot }): Transition => ({
      guard: { and: [isCompletable, payloadIs("keep", slot)] },
      target,
      actions: [
        { type: "send", to: slot, event: FINISH },
        ...stopAll.filter((action) => action.type === "stop" && action.id !== slot),
        complete,
        ...onLeave,
      ],
    })),
    { guard: isCompletable, target, actions: [...stopAll, complete, ...onLeave] },
  ];
  const run = step.automationIds.map((automation): Transition => ({
    guard: { and: [isWorking, payloadIs("automation", automation)] },
    actions: [effect("startRun", read("event", "payload"))],
  }));
  const startRun = slots.map(({ automation, isMention, slot }): Transition => ({
    guard: {
      and: [isWorking, payloadIs("automation", automation), payloadIs("isMention", isMention)],
    },
    actions: [
      { type: "stop", id: slot },
      {
        type: "spawn",
        id: slot,
        program: { program: automation },
        input: read("event", "payload"),
        onDone: runEndedHandler(located, automation, isMention),
        onError: runEndedHandler(located, automation, isMention),
      },
    ],
  }));
  const stopRun = step.automationIds.map((automation): Transition => ({
    guard: { and: [isWorking, payloadIs("automation", automation)] },
    actions: [
      effect("stopRun", read("event", "payload")),
      { type: "stop", id: runSlot(step, automation, false) },
      { type: "stop", id: runSlot(step, automation, true) },
    ],
  }));
  const reviews = Object.fromEntries(
    Object.entries(REVIEWS).map(([event, command]) => [
      event,
      { guard: isThisStep, actions: [effect(command, read("event", "payload", "input"))] },
    ]),
  );
  const calculator = located.isTop ? step.calculator : undefined;
  return {
    type: "parallel",
    view: step.id,
    entry: [effect("enter", { object: { step: value(step.id) } })],
    states: {
      ...(calculator?.kind === "script"
        ? { calculation: calculationState(step, calculator.id, calculationSlot(step)) }
        : {}),
      status: {
        initial: "working",
        states: {
          working: {
            on: {
              BLOCK: {
                guard: isThisStep,
                target: "blocked",
                actions: [...stopAll, effect("block", read("event", "payload"))],
              },
              ...reviews,
            },
          },
          blocked: {
            on: {
              UNBLOCK: {
                guard: isThisStep,
                target: "working",
                actions: [effect("unblock", read("event", "payload"))],
              },
            },
          },
        },
      },
      ...Object.fromEntries(subSteps.map(({ key, state }) => [key, state])),
    },
    on: {
      DONE: done,
      ...(run.length === 0 ? {} : { RUN: run, [START_RUN]: startRun, STOP_RUN: stopRun }),
    },
  };
};

const outcome = (name: TicketOutcome["outcome"]): Action => ({
  type: "assign",
  path: ["outcome"],
  value: value(name),
});

/** The program a workflow version publishes, the same for every version with the same structure. */
export const workflowProgram = (
  steps: ReadonlyArray<StepDefinition>,
): {
  readonly protocol: ProgramProtocol;
  readonly implementation: { readonly kind: "workflow"; readonly chart: Chart };
} => {
  const located = locate(steps);
  const states: Record<string, State> = {};
  const cancel: Transition = {
    target: "#cancelled",
    actions: [effect("cancel", read("event", "payload")), outcome("cancelled")],
  };
  steps.forEach((step, index) => {
    const following = steps[index + 1];
    const state = stepState(
      located.find((each) => each.step === step)!,
      following === undefined ? "#closing" : keyOf(following),
      following === undefined ? [outcome("done")] : [],
    );
    states[keyOf(step)] = { ...state, on: { ...state.on, CANCEL: cancel } };
  });
  const chart: Chart = {
    initial: keyOf(steps[0]!),
    entry: [effect("open")],
    on: {
      UPDATE: { actions: [effect("update", read("event", "payload"))] },
      [INPUTS_CHANGED]: { actions: [effect("refresh")] },
    },
    states: {
      ...states,
      closing: { entry: [effect("close")], on: { [CLOSED]: { target: "done" } } },
      done: { type: "final" },
      cancelled: { type: "final" },
    },
    output: { object: { outcome: read("data", "outcome") } },
  };
  return {
    protocol: {
      input: valueSchemaOf(TicketInput),
      events: {
        DONE: valueSchemaOf(DoneEvent),
        BLOCK: valueSchemaOf(BlockEvent),
        UNBLOCK: valueSchemaOf(StepEvent),
        CANCEL: valueSchemaOf(CancelEvent),
        RUN: valueSchemaOf(RunEvent),
        STOP_RUN: valueSchemaOf(StopRunEvent),
        UPDATE: valueSchemaOf(UpdateEvent),
        ...Object.fromEntries(
          Object.keys(REVIEWS).map((event) => [event, valueSchemaOf(ReviewEvent)]),
        ),
        [INPUTS_CHANGED]: valueSchemaOf(Schema.Null),
      },
      emits: {},
      output: valueSchemaOf(TicketOutcome),
    },
    implementation: { kind: "workflow", chart },
  };
};

/** Where a step's runs are in the chart, by step definition and automation: their slots. */
export const runSlotOf = (
  steps: ReadonlyArray<StepDefinition>,
  stepId: string,
  automationId: string,
  isMention: boolean,
) => {
  const found = locate(steps).find(({ step }) => step.id === stepId);
  return found === undefined || !found.step.automationIds.includes(automationId as never)
    ? null
    : runSlot(found.step, automationId, isMention);
};

/**
 * Where an open ticket stands in its workflow's chart, from its steps: the top step it is on, each
 * step working or blocked, each sub-step open or completed. Null for a closed ticket or one whose
 * steps its version no longer holds.
 */
export const ticketStateOf = (
  steps: ReadonlyArray<StepDefinition>,
  ticket: {
    readonly status: { readonly type: string };
    readonly steps: ReadonlyArray<{
      readonly stepDefinitionId: string;
      readonly status: { readonly type: string };
    }>;
  },
): StateValue | null => {
  if (ticket.status.type !== "open") return null;
  const located = locate(steps);
  const valueOf = (each: Located): StateValue | null => {
    const instance = ticket.steps.find((step) => step.stepDefinitionId === each.step.id);
    if (instance === undefined || instance.status.type === "completed") return null;
    const subSteps: Record<string, StateValue> = {};
    for (const subStep of each.step.subSteps) {
      const sub = located.find(({ step }) => step.id === subStep.id)!;
      const subInstance = ticket.steps.find((step) => step.stepDefinitionId === subStep.id);
      if (subInstance?.status.type === "completed") subSteps[keyOf(subStep)] = "completed";
      else {
        const open = valueOf(sub);
        if (open === null) return null;
        subSteps[keyOf(subStep)] = { open };
      }
    }
    return {
      status: instance.status.type === "blocked" ? "blocked" : "working",
      ...subSteps,
      ...(each.isTop && each.step.calculator?.kind === "script" ? { calculation: "idle" } : {}),
    };
  };
  for (const each of located) {
    if (!each.isTop) continue;
    const state = valueOf(each);
    if (state !== null) return { [keyOf(each.step)]: state };
  }
  return null;
};

/** Why an open ticket can't move to another version of its workflow, so it stays on its own. */
export type TicketStay = "step_removed" | "step_reentered" | "sub_steps_added";

/**
 * Where an open ticket would stand in another version of its workflow, by its steps' authored
 * ids, or why it can't move there: the version lost a step the ticket entered, whose page the
 * ticket would no longer show; it puts a step the ticket entered after the one it stands on; or
 * the ticket's step holds sub-steps there it never entered.
 */
export const ticketStateIn = (
  steps: ReadonlyArray<StepDefinition>,
  ticket: Parameters<typeof ticketStateOf>[1],
): Result.Result<StateValue, TicketStay> => {
  const ids = new Set(locate(steps).map(({ step }) => step.id));
  if (ticket.steps.some(({ stepDefinitionId }) => !ids.has(stepDefinitionId)))
    return Result.fail("step_removed");
  // A ticket enters each step once, since its host finds a step's visit by the step's definition:
  // a step it went through may not come after the one it stands on, which would enter it again.
  const order = steps.map(({ id }) => id);
  const standing = order.findIndex((id) =>
    ticket.steps.some((step) => step.stepDefinitionId === id && step.status.type !== "completed"),
  );
  if (ticket.steps.some(({ stepDefinitionId }) => order.indexOf(stepDefinitionId) > standing))
    return Result.fail("step_reentered");
  const value = ticketStateOf(steps, ticket);
  return value === null ? Result.fail("sub_steps_added") : Result.succeed(value);
};
