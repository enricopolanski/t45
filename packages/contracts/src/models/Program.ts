import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Struct from "effect/Struct";
import * as Equal from "effect/Equal";
import { initialTransition, setup, transition } from "xstate";

import { checkValue, ValueSchema } from "./Protocol.ts";
import { StringId, Title, TrimmedNonEmptyString } from "./primitives.ts";
import { restoreSnapshot, snapshotOf } from "./Statechart.ts";

const Name = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]*$/u),
  Schema.makeFilter((name) => !Object.hasOwn(Object.prototype, name), {
    expected: "a state or event name",
  }),
);
const Events = Schema.Record(Name, ValueSchema).check(Schema.isPropertyNames(Name));

/** Absence of an input or output means that the program takes or returns no value. */
export const ProgramProtocol = Schema.Struct({
  input: Schema.optionalKey(ValueSchema),
  incoming: Events,
  outgoing: Events,
  output: Schema.optionalKey(ValueSchema),
});
export type ProgramProtocol = typeof ProgramProtocol.Type;

export const ProgramEvent = Schema.Struct({ type: Name, data: Schema.Json });
export type ProgramEvent = typeof ProgramEvent.Type;

/** A public program definition. Its implementation can change independently of its callers. */
export const Program = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Title,
  protocol: ProgramProtocol,
});
export type Program = typeof Program.Type;

export const Execution = Schema.Struct({
  id: StringId,
  programId: TrimmedNonEmptyString,
  status: Schema.Literals(["running", "completed", "failed", "stopped"]),
  events: Schema.Array(ProgramEvent),
  output: Schema.optionalKey(Schema.Json),
});
export type Execution = typeof Execution.Type;

export const WorkflowTarget = Schema.Struct({
  ticketId: StringId,
  stepId: StringId,
  slot: TrimmedNonEmptyString,
  isSpawned: Schema.optionalKey(Schema.Boolean),
});
export type WorkflowTarget = typeof WorkflowTarget.Type;

const REFUSALS = {
  unavailable: "This program is unavailable to this participant.",
  invalid_chart: "The chart needs valid states, targets, events and actions.",
  invalid_input: "The input does not match the program's protocol.",
  invalid_output: "The output does not match the program's protocol.",
  invalid_event: "This event does not match the program's protocol.",
  not_running: "This execution no longer accepts events.",
  unhandled: "The execution cannot handle this event in its current state.",
  slot_taken: "A child is already running in this slot.",
  recursive_invocation: "A program cannot invoke itself through a chain of children.",
};
export class Refused extends Schema.TaggedError<Refused>()("ProgramRefused", {
  reason: Schema.Literals(Struct.keys(REFUSALS)),
}) {
  override get message(): string {
    return REFUSALS[this.reason];
  }
}

export const acceptsValue = (schema: ProgramProtocol["input"], value: Schema.Json) =>
  schema === undefined ? value === null : Result.isSuccess(checkValue(schema, value));

export const acceptsEvent = (events: ProgramProtocol["incoming"], event: ProgramEvent) =>
  Object.hasOwn(events, event.type) && acceptsValue(events[event.type], event.data);

/** A selector can only read the execution's input, its own memory, or the event it received. */
const Value = Schema.Union([
  Schema.Struct({ value: Schema.Json }),
  Schema.Struct({
    from: Schema.Literals(["input", "memory", "event"]),
    path: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
]);
type Value = typeof Value.Type;

const Child = Schema.Struct({
  slot: Name,
  programId: TrimmedNonEmptyString,
  input: Schema.optionalKey(Value),
});
const Action = Schema.Union([
  Schema.Struct({ type: Schema.Literal("assign"), key: Name, data: Value }),
  Schema.Struct({ type: Schema.Literal("emit"), event: Name, data: Value }),
  Schema.Struct({ type: Schema.Literal("spawn"), ...Child.fields }),
  Schema.Struct({ type: Schema.Literal("send"), slot: Name, event: Name, data: Value }),
  Schema.Struct({ type: Schema.Literal("stop"), slot: Name }),
]);
type Action = typeof Action.Type;

/** Absolute path from the chart's root, e.g. "reviews.legal". */
const Target = Schema.String.check(Schema.isPattern(/^[\w-]+(?:\.[\w-]+)*$/u));
const Transition = Schema.Struct({
  target: Schema.optionalKey(Target),
  guard: Schema.optionalKey(Schema.Struct({ read: Value, equals: Schema.Json })),
  actions: Schema.optionalKey(Schema.Array(Action)),
});
const Behavior = Schema.Struct({
  type: Schema.optionalKey(Schema.Literals(["parallel", "final", "history"])),
  initial: Schema.optionalKey(Name),
  entry: Schema.optionalKey(Schema.Array(Action)),
  exit: Schema.optionalKey(Schema.Array(Action)),
  invoke: Schema.optionalKey(Schema.Array(Child)),
  /** A compound state joins when its child finishes, a parallel state after all regions finish. */
  onDone: Schema.optionalKey(Schema.Struct({ target: Target })),
  /** A child in slot "review" posts "$review.done", "$review.failed" or "$review.event.NAME". */
  on: Schema.optionalKey(Schema.Record(Schema.String, Schema.NonEmptyArray(Transition))),
});
interface State extends Schema.Schema.Type<typeof Behavior> {
  readonly states?: Readonly<Record<string, State>>;
}
const State: Schema.Codec<State> = Schema.Struct({
  ...Behavior.fields,
  states: Schema.optionalKey(
    Schema.Record(
      Name,
      Schema.suspend(() => State),
    ).check(Schema.isPropertyNames(Name)),
  ),
});
export const ProgramChart = Schema.Struct({
  initial: Name,
  states: Schema.Record(Name, State).check(Schema.isPropertyNames(Name)),
  /** Read once the chart reaches a top-level final state. */
  output: Schema.optionalKey(Value),
});
export type ProgramChart = typeof ProgramChart.Type;

type Memory = {
  readonly input: Schema.Json;
  readonly memory: Readonly<Record<string, Schema.Json>>;
};
type Frame = { readonly context: Memory; readonly event: ProgramEvent };
const read = (value: Value | undefined, { context, event }: Frame): Schema.Json => {
  if (value === undefined) return null;
  if ("value" in value) return value.value;
  let current = value.from === "event" ? event.data : context[value.from];
  for (const key of value.path ?? []) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, key))
      return null;
    current = (current as Record<string, Schema.Json>)[key]!;
  }
  return current ?? null;
};

export type ProgramEffect =
  | { readonly type: "emit"; readonly event: ProgramEvent }
  | {
      readonly type: "start";
      readonly slot: string;
      readonly programId: string;
      readonly input: Schema.Json;
    }
  | { readonly type: "send"; readonly slot: string; readonly event: ProgramEvent }
  | { readonly type: "stop"; readonly slot: string };

const machine = setup({
  types: {} as { context: Memory; events: ProgramEvent; input: Schema.Json },
  // XState returns these descriptors from pure transitions. Only the server interprets them.
  actions: { effect: (_frame, _effect: ProgramEffect) => {} },
});
const actionOf = (action: Action) => {
  if (action.type === "assign")
    return machine.assign({
      memory: (frame) => ({ ...frame.context.memory, [action.key]: read(action.data, frame) }),
    });
  return {
    type: "effect" as const,
    params: (frame: Frame): ProgramEffect => {
      switch (action.type) {
        case "spawn":
          return {
            type: "start",
            slot: action.slot,
            programId: action.programId,
            input: read(action.input, frame),
          };
        case "stop":
          return action;
        case "send":
          return {
            type: "send",
            slot: action.slot,
            event: { type: action.event, data: read(action.data, frame) },
          };
        case "emit":
          return { type: "emit", event: { type: action.event, data: read(action.data, frame) } };
      }
    },
  };
};

type StateConfig = Parameters<typeof machine.createStateConfig>[0];
const compile = (states: ProgramChart["states"]): Record<string, StateConfig> =>
  Object.fromEntries(
    Object.entries(states).map(([name, state]) => {
      const { initial, type, states: nested, entry = [], exit = [], invoke = [], on = {} } = state;
      const node: StateConfig = {
        ...(initial === undefined ? {} : { initial }),
        ...(type === undefined ? {} : { type }),
        ...(type === "history" ? { history: "deep" as const } : {}),
        ...(nested === undefined ? {} : { states: compile(nested) }),
        ...(state.onDone ? { onDone: { target: "#program." + state.onDone.target } } : {}),
        entry: [
          ...entry.map(actionOf),
          ...invoke.map((child) => actionOf({ type: "spawn", ...child })),
        ],
        exit: [
          ...invoke.map(({ slot }) => actionOf({ type: "stop", slot })),
          ...exit.map(actionOf),
        ],
        on: Object.fromEntries(
          Object.entries(on).map(([event, branches]) => [
            event,
            branches.map(({ target, guard, actions = [] }) => ({
              ...(target === undefined ? {} : { target: "#program." + target, reenter: true }),
              ...(guard === undefined
                ? {}
                : { guard: (frame: Frame) => Equal.equals(read(guard.read, frame), guard.equals) }),
              actions: actions.map(actionOf),
            })),
          ]),
        ),
      };
      return [name, node];
    }),
  );

const chartMachine = (chart: ProgramChart) =>
  machine.createMachine({
    id: "program",
    context: ({ input }) => ({ input, memory: {} }),
    initial: chart.initial,
    states: compile(chart.states),
  });

/** Public events cannot impersonate children or XState's internal completion events. */
export const isValidChart = (protocol: ProgramProtocol, chart: ProgramChart) => {
  const targetOf = (path: string) => {
    let current: State | undefined = chart;
    for (const segment of path.split(".")) {
      if (!current?.states || !Object.hasOwn(current.states, segment)) return undefined;
      current = current.states[segment];
    }
    return current;
  };
  const valid = (state: State, depth = 0): boolean => {
    const states = state.states ?? {};
    const hasStates = Object.keys(states).length > 0;
    if (state.type === "parallel" && (!hasStates || state.initial !== undefined)) return false;
    // Joining must either wait for another event or move completion towards the root.
    if (state.type === "parallel" && Object.values(states).some((child) => child.type === "final"))
      return false;
    if (depth && state.initial && states[state.initial]?.type === "final") return false;
    if (state.onDone) {
      const target = targetOf(state.onDone.target);
      if (!hasStates || !target || target.type === "history") return false;
      if (target.type === "final" && state.onDone.target.split(".").length > depth) return false;
    }
    if (
      (state.type === "history" || state.type === "final") &&
      (hasStates || state.on || state.invoke)
    )
      return false;
    if (state.type === undefined && hasStates !== (state.initial !== undefined)) return false;
    if (
      state.initial !== undefined &&
      (!Object.hasOwn(states, state.initial) || states[state.initial]?.type === "history")
    )
      return false;
    for (const [event, branches] of Object.entries(state.on ?? {})) {
      if (
        !Object.hasOwn(protocol.incoming, event) &&
        !/^\$[\w-]+\.(?:done|failed|event\.[\w-]+)$/u.test(event)
      )
        return false;
      for (const branch of branches) {
        if (branch.target === undefined && !branch.actions?.length) return false;
        if (branch.target !== undefined && !targetOf(branch.target)) return false;
      }
    }
    const actions = [
      ...(state.entry ?? []),
      ...(state.exit ?? []),
      ...Object.values(state.on ?? {}).flatMap((branches) =>
        branches.flatMap((branch) => branch.actions ?? []),
      ),
    ];
    return (
      actions.every(
        (action) => action.type !== "emit" || Object.hasOwn(protocol.outgoing, action.event),
      ) && Object.values(states).every((child) => valid(child, depth + 1))
    );
  };
  return (
    (chart.output === undefined) === (protocol.output === undefined) &&
    valid(chart) &&
    Result.isSuccess(Result.try(() => chartMachine(chart)))
  );
};

export type ProgramTurn =
  | { readonly input: Schema.Json }
  | { readonly snapshot: string; readonly event: ProgramEvent };

/** A single macrostep. Restoring a suspended actor never runs entry actions again. */
export const advanceProgram = (chart: ProgramChart, turn: ProgramTurn) => {
  const logic = chartMachine(chart);
  const previous = "snapshot" in turn ? restoreSnapshot(logic, turn.snapshot) : null;
  if (previous !== null && "event" in turn && !previous.can(turn.event)) return null;
  const [next, actions] =
    "input" in turn
      ? initialTransition(logic, turn.input)
      : transition(logic, previous!, turn.event);
  const effects = actions.flatMap((action: { type: string; params: ProgramEffect }) =>
    action.type === "effect" ? [action.params] : [],
  );
  const event = "event" in turn ? turn.event : { type: "init", data: turn.input };
  return {
    snapshot: snapshotOf(logic, next),
    effects,
    isDone: next.status === "done",
    ...(next.status === "done" && chart.output !== undefined
      ? { output: read(chart.output, { context: next.context, event }) }
      : {}),
  };
};
