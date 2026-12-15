/**
 * A workflow version as a program: the chart it is authored as, with what its host adds to every
 * state that shows a view. Such a state works or is blocked, and holds the runs of its automations
 * as children: a run on the step is a child the step's state starts and stops. Leaving it, whatever
 * event leads out, stops the runs of every step it leaves and ends their visits; once the last of
 * its entry automations ends, the ones waiting for them start. A workflow step with a script
 * calculator also holds its calculation, a child that runs the script whenever the host finds the
 * step's inputs changed. What a step shows and asks for stays in its view, so editing fields never
 * changes running tickets. States and slots are named by the views' ids, so reordering steps keeps
 * them across versions.
 */
import * as Schema from "effect/Schema";
import type { StateValue } from "xstate";

import {
  type Action,
  type Chart,
  type Guard,
  resolveRef,
  type Selector,
  type State,
  stateAt,
  targetsOf,
  type Transition,
  type Transitions,
  transitionsOf,
} from "./Chart.ts";
import { FINISH, MentionRequest } from "./AutomationProgram.ts";
import type { ProgramProtocol } from "./Program.ts";
import { scriptProgramId } from "./StepCalculator.ts";
import { valueSchemaOf } from "./ValueSchema.ts";
import {
  automationTriggerOf,
  type StepDefinition,
  stepNodes,
  stepsOf,
  type WorkflowDefinition,
} from "./Workflow.ts";
import { DONE, isCompletedByDone, leftPath, viewKey, viewStates } from "./WorkflowChart.ts";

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
const DoneEvent = Schema.Struct({ step: Schema.String, keep: Schema.NullOr(Schema.String) });
/** One of the workflow's own events, sent from a step, with why when its sender says. */
const WorkflowEventSent = Schema.Struct({
  ...DoneEvent.fields,
  reason: Schema.NullOr(Schema.String),
});
/**
 * A step the ticket leaves, with every step left with it: `step` sent `event`, or nobody did, when
 * time or the chart itself leads on. A completing event completes `step` first; the last one
 * finishes the ticket.
 */
export const LeaveStep = Schema.Struct({
  step: Schema.NullOr(Schema.String),
  event: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  left: Schema.Array(Schema.String),
  isFinishing: Schema.Boolean,
});
/** A step the ticket enters, with the event that led there and the step it was sent from, if any. */
export const EnterStep = Schema.Struct({
  step: Schema.String,
  event: Schema.NullOr(Schema.String),
  from: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
});
/** The step whose entry automations all ended, and the run that ended last; null when it was stopped. */
export const FollowUps = Schema.Struct({ step: Schema.String, slot: Schema.NullOr(Schema.String) });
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

/**
 * The host's own event: the values of a step some condition of the chart reads changed, as
 * `{step, values}`; the chart keeps them under `fields.<the view's key>`.
 */
export const FIELDS = "FIELDS";

/** What the workflow host performs inside a ticket's turns. */
export const WORKFLOW_EFFECTS = [
  "open",
  "enter",
  "complete",
  "leave",
  "block",
  "unblock",
  "cancel",
  "update",
  ...Object.values(REVIEWS),
  "startRun",
  "stopRun",
  "runEnded",
  "startFollowUps",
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
/** The child slot of an automation's runs on a step: one for its started runs, one for mentions. */
const runSlot = (step: StepDefinition, automation: string, isMention: boolean) =>
  `${isMention ? "m" : "r"}_${step.id}_${automation}`;

/** Whether a ticket's child slot holds a run, whose input its host writes, or a calculation. */
export const isRunSlot = (slot: string) => slot.startsWith("r_") || slot.startsWith("m_");

/** The child slot of a top step's calculation; the chart keeps the revision it calculates under it. */
const calculationSlot = (step: StepDefinition) => `c_${step.id}`;

/** Where a state of the authored chart is in the program's, by the authored path. */
type Placed = {
  /** The absolute reference of the state itself. */
  readonly ref: string;
  /** Where completing it leads: the state after it, or the end of what holds it. */
  readonly next: string;
};
/** A step with where its state is: the state that holds its status, calculation and sub-steps. */
type Located = {
  readonly step: StepDefinition;
  readonly isTop: boolean;
  readonly path: ReadonlyArray<string>;
  readonly ref: string;
};

const COMPLETED = "completed";
const isRegionOfItsOwn = (state: State) =>
  state.view === undefined && state.states !== undefined && state.type !== "parallel";
/** Where a state's children are within it: one after another, a view's are a region beside its status. */
const childrenRef = (ref: string, state: State) =>
  state.view !== undefined && state.type !== "parallel" ? `${ref}.steps` : ref;
const isFinal = (state: State | undefined) => state?.type === "final";

/** Each authored state's place in the program's chart. */
const placeStates = (chart: Chart): ReadonlyMap<string, Placed> => {
  const places = new Map<string, Placed>();
  const place = (
    states: NonNullable<State["states"]>,
    path: ReadonlyArray<string>,
    holder: { readonly ref: string; readonly isParallel: boolean } | null,
  ) => {
    const entries = Object.entries(states);
    entries.forEach(([key, state], index) => {
      const own = [...path, key];
      const base = holder === null ? `#s_${key}` : `${holder.ref}.s_${key}`;
      // Side by side, a step stands open until it is completed; a state with an end of its own is
      // the region itself.
      const isWrapped =
        holder?.isParallel === true && state.type !== "history" && !isRegionOfItsOwn(state);
      const after = entries.slice(index + 1).find(([, each]) => each.type !== "history");
      const ref = isWrapped
        ? `${base}.open`
        : holder === null && isFinal(state)
          ? "#closing"
          : base;
      const next = isWrapped
        ? `${base}.${COMPLETED}`
        : after !== undefined && holder?.isParallel !== true
          ? holder === null && isFinal(after[1])
            ? "#closing"
            : `${holder === null ? "#" : `${holder.ref}.`}s_${after[0]}`
          : holder === null
            ? "#closing"
            : `${holder.ref}.${COMPLETED}`;
      places.set(own.join("."), { ref, next });
      if (state.states !== undefined)
        place(state.states, own, {
          ref: childrenRef(ref, state),
          isParallel: state.type === "parallel",
        });
    });
  };
  place(chart.states, [], null);
  return places;
};

/** Every step of the workflow, a parent before its sub-steps, with where its state is. */
const locate = (definition: WorkflowDefinition): ReadonlyArray<Located> => {
  const places = placeStates(definition.chart);
  const steps = new Map(stepNodes(stepsOf(definition)).map(({ step }) => [step.id, step]));
  return viewStates(definition.chart).map(({ viewId, path, parentId }) => ({
    step: steps.get(viewId)!,
    isTop: parentId === null,
    path,
    ref: places.get(path.join("."))!.ref,
  }));
};

const slotsOf = (step: StepDefinition) =>
  step.automationIds.flatMap((automation) => [
    { automation, isMention: false, slot: runSlot(step, automation, false) },
    { automation, isMention: true, slot: runSlot(step, automation, true) },
  ]);

// How a step's runs went, by slot, since the ticket last entered it: `{isLive, isFailed}`.
const runFlag = (slot: string, flag: "isLive" | "isFailed", is: boolean): Action => ({
  type: "assign",
  path: ["runs", slot, flag],
  value: value(is),
});
const isFlagged = (slot: string, flag: "isLive" | "isFailed", is: boolean): Guard => ({
  equals: [read("data", "runs", slot, flag), value(is)],
});
const stopRuns = (slots: ReadonlyArray<string>): ReadonlyArray<Action> =>
  slots.flatMap((slot) => [{ type: "stop", id: slot }, runFlag(slot, "isLive", false)]);

/**
 * Whether the step's entry automations are all done as the runs in `ended` end: no other run of the
 * step still goes, and each entry automation's latest run completed or was stopped.
 */
const isEntryOver = (step: StepDefinition, ended: ReadonlyArray<string>): Guard => ({
  and: slotsOf(step).flatMap(({ automation, isMention, slot }) => [
    ...(ended.includes(slot) ? [] : [{ not: isFlagged(slot, "isLive", true) }]),
    ...(isMention || automationTriggerOf(step, automation) !== "step_entry"
      ? []
      : [
          { exists: read("data", "runs", slot, "isLive") },
          { not: isFlagged(slot, "isFailed", true) },
        ]),
  ]),
});
const hasFollowUps = (step: StepDefinition, automation: string) =>
  automationTriggerOf(step, automation) === "step_entry" &&
  step.automationIds.some((id) => automationTriggerOf(step, id) === "entry_automations_finished");
const startFollowUps = (step: StepDefinition, slot: string | null) =>
  effect("startFollowUps", value({ step: step.id, slot }));

/** A run's end reaches the ticket wherever it is: a done ticket closes once its last run ends. */
const runEndedHandler = (
  { step, ref }: Located,
  { automation, isMention, slot }: ReturnType<typeof slotsOf>[number],
  isFailed: boolean,
) => {
  const ended = [
    runFlag(slot, "isLive", false),
    ...(isFailed ? [runFlag(slot, "isFailed", true)] : []),
    effect("runEnded", {
      object: {
        step: value(step.id),
        automation: value(automation),
        isMention: value(isMention),
        event: read("event"),
      },
    }),
  ];
  return [
    { guard: { in: "#closing" }, actions: [...ended, effect("close")] },
    // A started run that failed leaves its automation undone; one that answers a mention doesn't.
    ...(hasFollowUps(step, automation) && (isMention || !isFailed)
      ? [
          {
            guard: { and: [{ in: `${ref}.status.working` }, isEntryOver(step, [slot])] },
            actions: [...ended, startFollowUps(step, slot)],
          },
        ]
      : []),
    { actions: ended },
  ] satisfies ReadonlyArray<Transition>;
};

/**
 * A top step's calculation: idle until the host raises CALCULATE with inputs of a revision it isn't
 * already calculating, which restarts the script on them. The output reaches the host with the
 * revision it was calculated for; a failed script leaves the step's last result.
 */
const calculationState = (
  step: StepDefinition,
  automation: string,
  slot: string,
  ref: string,
): State => ({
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
      target: `${ref}.calculation.running`,
      actions: [{ type: "assign", path: [slot], value: read("event", "payload", "revision") }],
    },
  },
});

/** What of a step's own state its host adds: its status, its runs, its reviews and its calculation. */
const hostedState = (located: Located) => {
  const { step, ref } = located;
  const slots = slotsOf(step);
  const isThisStep = payloadIs("step", step.id);
  const isWorking: Guard = { and: [isThisStep, { in: `${ref}.status.working` }] };
  const run = step.automationIds.map((automation): Transition => ({
    guard: { and: [isWorking, payloadIs("automation", automation)] },
    actions: [effect("startRun", read("event", "payload"))],
  }));
  const startRun = slots.map((each): Transition => {
    const { automation, isMention, slot } = each;
    return {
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
          onDone: runEndedHandler(located, each, false),
          onError: runEndedHandler(located, each, true),
        },
        runFlag(slot, "isLive", true),
        runFlag(slot, "isFailed", false),
      ],
    };
  });
  const stopRun = step.automationIds.flatMap((automation): ReadonlyArray<Transition> => {
    const own = slots.flatMap((each) => (each.automation === automation ? [each.slot] : []));
    const guard: Guard = { and: [isWorking, payloadIs("automation", automation)] };
    const actions = [effect("stopRun", read("event", "payload")), ...stopRuns(own)];
    return [
      ...(hasFollowUps(step, automation)
        ? [
            {
              guard: {
                and: [
                  guard,
                  { or: own.map((slot) => isFlagged(slot, "isLive", true)) },
                  isEntryOver(step, own),
                ],
              },
              actions: [...actions, startFollowUps(step, null)],
            },
          ]
        : []),
      { guard, actions },
    ];
  });
  const reviews = Object.fromEntries(
    Object.entries(REVIEWS).map(([event, command]) => [
      event,
      { guard: isThisStep, actions: [effect(command, read("event", "payload", "input"))] },
    ]),
  );
  const calculator = located.isTop ? step.calculator : undefined;
  return {
    entry: [
      ...slots.map(({ slot }): Action => ({
        type: "assign",
        path: ["runs", slot],
        value: value(null),
      })),
      effect("enter", {
        object: {
          step: value(step.id),
          event: read("event", "type"),
          from: read("event", "payload", "step"),
          reason: read("event", "payload", "reason"),
        },
      }),
    ],
    states: {
      ...(calculator?.kind === "script"
        ? { calculation: calculationState(step, calculator.id, calculationSlot(step), ref) }
        : {}),
      status: {
        initial: "working",
        states: {
          working: {
            on: {
              BLOCK: {
                guard: isThisStep,
                target: "blocked",
                actions: [
                  ...stopRuns(slots.map(({ slot }) => slot)),
                  effect("block", read("event", "payload")),
                ],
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
    },
    on: run.length === 0 ? {} : { RUN: run, [START_RUN]: startRun, STOP_RUN: stopRun },
  } satisfies State;
};

/** The keys of the steps whose values the chart's conditions read, at `fields.<key>` of its data. */
export const keysOfReadFields = (chart: Pick<Chart, "states">): ReadonlySet<string> => {
  const found = new Set<string>();
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    const { read: root, path } = node as { readonly read?: unknown; readonly path?: unknown };
    if (root === "data" && Array.isArray(path) && path[0] === "fields" && path.length > 1)
      found.add(String(path[1]));
    Object.values(node).forEach(visit);
  };
  visit(chart.states);
  return found;
};

const outcome = (name: TicketOutcome["outcome"]): Action => ({
  type: "assign",
  path: ["outcome"],
  value: value(name),
});

/** The program a workflow version publishes, the same for every version with the same structure. */
export const workflowProgram = (
  definition: WorkflowDefinition,
): {
  readonly protocol: ProgramProtocol;
  readonly implementation: { readonly kind: "workflow"; readonly chart: Chart };
} => {
  const { chart, events } = definition;
  const places = placeStates(chart);
  const located = locate(definition);
  const placeOf = (path: ReadonlyArray<string>) => places.get(path.join("."))!;
  const guardOf = (path: ReadonlyArray<string>, guard: Guard): Guard => {
    if ("in" in guard) return { in: placeOf(resolveRef(chart, path, guard.in)!).ref };
    if ("and" in guard) return { and: guard.and.map((each) => guardOf(path, each)) };
    if ("or" in guard) return { or: guard.or.map((each) => guardOf(path, each)) };
    return "not" in guard ? { not: guardOf(path, guard.not) } : guard;
  };
  /** The ends of what runs one after another in the state at `path`. */
  const endsOf = (path: ReadonlyArray<string>): Guard => {
    const state = stateAt(chart, path)!;
    const holder = childrenRef(placeOf(path).ref, state);
    const finals = Object.entries(state.states!).filter(([, each]) => isFinal(each));
    const isLastFinal = isFinal(
      Object.values(state.states!).findLast(({ type }) => type !== "history"),
    );
    const ends = finals.map(([key]): Guard => ({ in: `${holder}.s_${key}` }));
    return { or: isLastFinal ? ends : [...ends, { in: `${holder}.${COMPLETED}` }] };
  };
  /** Whether everything within the step is over. */
  const isInsideOver = (path: ReadonlyArray<string>): ReadonlyArray<Guard> => {
    const state = stateAt(chart, path)!;
    if (state.states === undefined) return [];
    if (state.type !== "parallel") return [endsOf(path)];
    return Object.entries(state.states).flatMap(([key, child]): ReadonlyArray<Guard> =>
      child.type === "history"
        ? []
        : isRegionOfItsOwn(child)
          ? [endsOf([...path, key])]
          : [{ in: placeOf([...path, key]).next }],
    );
  };

  /**
   * An authored transition of the state at `path`, with what leaving does: it stops the runs of
   * every step left but the one whose agent asks, and the host ends those steps' visits. A state
   * that is over, as `next` leads on from it, leaves none: each in it ended by itself.
   */
  const moving = (
    path: ReadonlyArray<string>,
    event: string | null,
    { target, guard, actions = [] }: Transition,
    { next, isOver = false }: { readonly next?: string; readonly isOver?: boolean } = {},
  ): ReadonlyArray<Transition> => {
    const to = target === undefined ? null : resolveRef(chart, path, targetsOf({ target })[0]!)!;
    const ref = next ?? (to === null ? null : placeOf(to).ref);
    const from = to === null ? path : leftPath(path, to);
    const left =
      ref === null || isOver
        ? []
        : located.filter(({ path: each }) => from.every((key, index) => each[index] === key));
    const isCompleting = event !== null && (event === DONE || events[event]?.isCompletion === true);
    const here = located.filter(({ path: each }) =>
      path.every((key, index) => each[index] === key),
    );
    const senders = isCompleting ? here.filter((each) => each.path.length === path.length) : here;
    const guards: ReadonlyArray<Guard> = [
      ...(event === null
        ? []
        : [
            {
              or: senders.map((sender) => ({
                and: [payloadIs("step", sender.step.id), { in: `${sender.ref}.status.working` }],
              })),
            },
          ]),
      ...(isCompleting ? isInsideOver(path) : []),
      ...(guard === undefined ? [] : [guardOf(path, guard)]),
    ];
    const slots = left.flatMap(({ step }) => slotsOf(step).map(({ slot }) => slot));
    const leave = effect(isCompleting ? "complete" : "leave", {
      object: {
        step: event === null ? value(null) : read("event", "payload", "step"),
        event: value(event),
        reason: event === null ? value(null) : read("event", "payload", "reason"),
        left: value(left.map(({ step }) => step.id)),
        isFinishing: value(ref === "#closing"),
      },
    });
    const transition = (kept: string | null): Transition => ({
      ...(guards.length === 0 && kept === null
        ? {}
        : { guard: { and: kept === null ? guards : [...guards, payloadIs("keep", kept)] } }),
      ...(ref === null ? {} : { target: ref, reenter: true }),
      actions: [
        ...(kept === null ? [] : [{ type: "send", to: kept, event: FINISH } satisfies Action]),
        ...stopRuns(slots.filter((slot) => slot !== kept)),
        ...(left.length === 0 && ref !== "#closing" ? [] : [leave]),
        ...actions,
        ...(ref === "#closing" ? [outcome("done")] : []),
      ],
    });
    return [...(event === null ? [] : slots.map(transition)), transition(null)];
  };
  const movingAll = (
    path: ReadonlyArray<string>,
    event: string | null,
    all: Transitions,
    isOver = false,
  ) => transitionsOf(all).flatMap((each) => moving(path, event, each, { isOver }));

  const statesIn = (
    states: NonNullable<State["states"]>,
    path: ReadonlyArray<string>,
    isSideBySide: boolean,
  ): Record<string, State> => {
    const built = Object.fromEntries(
      Object.entries(states).map(([key, state]): readonly [string, State] => {
        const own = [...path, key];
        const child = build(state, own, isSideBySide);
        return [
          `s_${key}`,
          isSideBySide && state.type !== "history" && !isRegionOfItsOwn(state)
            ? { initial: "open", states: { open: child, [COMPLETED]: { type: "final" } } }
            : child,
        ];
      }),
    );
    const last = Object.values(states).findLast(({ type }) => type !== "history");
    return isSideBySide || isFinal(last) ? built : { ...built, [COMPLETED]: { type: "final" } };
  };
  const build = (state: State, path: ReadonlyArray<string>, isRegion: boolean): State => {
    if (isFinal(state)) return { type: "final" };
    const place = placeOf(path);
    if (state.type === "history")
      return {
        type: "history",
        history: "deep",
        default: placeOf(resolveRef(chart, path, state.default!)!).ref,
      };
    const isParallel = state.type === "parallel";
    const inside = state.states === undefined ? {} : statesIn(state.states, path, isParallel);
    const on: Record<string, Transitions> = Object.fromEntries(
      Object.entries(state.on ?? {}).map(([event, all]) => [event, movingAll(path, event, all)]),
    );
    const kept = {
      ...(state.exit === undefined ? {} : { exit: state.exit }),
      ...(state.always === undefined ? {} : { always: movingAll(path, null, state.always) }),
      ...(state.after === undefined
        ? {}
        : {
            after: Object.fromEntries(
              Object.entries(state.after).map(([delay, all]) => [
                delay,
                movingAll(path, null, all),
              ]),
            ),
          }),
    };
    const step = located.find(({ step: { id } }) => id === state.view);
    if (step === undefined)
      return {
        ...kept,
        ...(state.entry === undefined ? {} : { entry: state.entry }),
        ...(Object.keys(on).length === 0 ? {} : { on }),
        ...(isParallel
          ? { type: "parallel" as const }
          : state.initial === undefined
            ? {}
            : { initial: `s_${state.initial}` }),
        ...(state.states === undefined ? {} : { states: inside }),
        // Over, it leads on by itself, unless it is a region, whose end completes what holds it.
        ...(state.states === undefined || (isRegion && isRegionOfItsOwn(state))
          ? {}
          : {
              onDone:
                state.onDone === undefined
                  ? moving(path, null, {}, { next: place.next, isOver: true })
                  : movingAll(path, null, state.onDone, true),
            }),
      };
    const hosted = hostedState(step);
    return {
      ...kept,
      type: "parallel",
      view: state.view!,
      entry: [...hosted.entry, ...(state.entry ?? [])],
      states: {
        ...hosted.states,
        ...(state.states === undefined
          ? {}
          : isParallel
            ? inside
            : { steps: { initial: `s_${state.initial}`, states: inside } }),
      },
      on: {
        ...on,
        ...(state.on?.[DONE] === undefined && isCompletedByDone(events, state)
          ? { [DONE]: moving(path, DONE, {}, { next: place.next }) }
          : {}),
        ...hosted.on,
      },
    };
  };

  const cancel: Transition = {
    target: "#cancelled",
    actions: [effect("cancel", read("event", "payload")), outcome("cancelled")],
  };
  const states = Object.fromEntries(
    Object.entries(chart.states)
      .filter(([, state]) => !isFinal(state))
      .map(([key, state]): readonly [string, State] => {
        const built = build(state, [key], false);
        return [`s_${key}`, { ...built, on: { ...built.on, CANCEL: cancel } }];
      }),
  );
  const keys = keysOfReadFields(chart);
  const compiled: Chart = {
    initial: `s_${chart.initial}`,
    entry: [effect("open")],
    ...(chart.data === undefined ? {} : { data: chart.data }),
    on: {
      UPDATE: { actions: [effect("update", read("event", "payload"))] },
      [INPUTS_CHANGED]: { actions: [effect("refresh")] },
      ...(keys.size === 0
        ? {}
        : {
            [FIELDS]: located.flatMap(({ step }) =>
              keys.has(viewKey(step.id))
                ? [
                    {
                      guard: payloadIs("step", step.id),
                      actions: [
                        {
                          type: "assign" as const,
                          path: ["fields", viewKey(step.id)],
                          value: read("event", "payload", "values"),
                        },
                      ],
                    },
                  ]
                : [],
            ),
          }),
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
        ...Object.fromEntries(
          Object.keys(events).map((event) => [event, valueSchemaOf(WorkflowEventSent)]),
        ),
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
    implementation: { kind: "workflow", chart: compiled },
  };
};

/** Where a step's runs are in the chart, by step definition and automation: their slots. */
export const runSlotOf = (
  steps: ReadonlyArray<StepDefinition>,
  stepId: string,
  automationId: string,
  isMention: boolean,
) => {
  const step = stepNodes(steps).find(({ step }) => step.id === stepId)?.step;
  return step === undefined || !step.automationIds.includes(automationId as never)
    ? null
    : runSlot(step, automationId, isMention);
};

/**
 * Where an open ticket stands in its workflow's chart, from its steps' latest visits: the workflow
 * step it is on, each step working or blocked, each state within it where its open step is, or
 * over. Null for a closed ticket or one whose steps its version no longer holds.
 */
export const ticketStateOf = (
  definition: WorkflowDefinition,
  ticket: {
    readonly status: { readonly type: string };
    readonly steps: ReadonlyArray<{
      readonly stepDefinitionId: string;
      readonly status: { readonly type: string };
    }>;
  },
): StateValue | null => {
  if (ticket.status.type !== "open") return null;
  const located = locate(definition);
  const visitOf = (viewId: string) =>
    ticket.steps.findLast(({ stepDefinitionId }) => stepDefinitionId === viewId);
  const isOpenIn = (state: State): boolean =>
    state.view === undefined
      ? Object.values(state.states ?? {}).some(isOpenIn)
      : (visitOf(state.view)?.status.type ?? COMPLETED) !== COMPLETED;
  /** Where one of these, one after another, stands: at its open step, or over. */
  const oneOf = (states: NonNullable<State["states"]>): StateValue => {
    const open = Object.entries(states).find(([, state]) => isOpenIn(state));
    if (open !== undefined) return { [`s_${open[0]}`]: valueOf(open[1]) };
    const end = Object.entries(states).find(([, state]) => isFinal(state));
    return end === undefined ? COMPLETED : `s_${end[0]}`;
  };
  const eachOf = (states: NonNullable<State["states"]>): Record<string, StateValue> =>
    Object.fromEntries(
      Object.entries(states).flatMap(([key, state]) =>
        state.type === "history"
          ? []
          : [
              [
                `s_${key}`,
                isRegionOfItsOwn(state)
                  ? oneOf(state.states!)
                  : isOpenIn(state)
                    ? { open: valueOf(state) }
                    : COMPLETED,
              ],
            ],
      ),
    );
  const valueOf = (state: State): StateValue => {
    const step = located.find((each) => each.step.id === state.view);
    const inside =
      state.states === undefined
        ? {}
        : state.type === "parallel"
          ? eachOf(state.states)
          : oneOf(state.states);
    if (step === undefined) return inside;
    return {
      status: visitOf(step.step.id)?.status.type === "blocked" ? "blocked" : "working",
      ...(state.states === undefined
        ? {}
        : state.type === "parallel"
          ? (inside as Record<string, StateValue>)
          : { steps: inside }),
      ...(step.isTop && step.step.calculator?.kind === "script" ? { calculation: "idle" } : {}),
    };
  };
  const ids = new Set(located.map(({ step }) => step.id));
  if (ticket.steps.some(({ stepDefinitionId }) => !ids.has(stepDefinitionId))) return null;
  const standing = Object.values(definition.chart.states).some(isOpenIn);
  return standing ? oneOf(definition.chart.states) : null;
};
