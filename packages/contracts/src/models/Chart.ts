/**
 * The one executable chart format. Workflows and chart programs are both written in it, checked
 * here when a version is saved, and compiled to an XState machine that uses XState's own actor
 * actions (`invoke`, `spawnChild`, `stopChild`, `emit`, delayed `raise`, `cancel`, `output`). The
 * runtime runs the machine with XState's pure `transition` and turns the actions it returns into
 * rows; nothing else interprets a transition.
 */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  and,
  type AnyMachineSnapshot,
  type AnyStateMachine,
  assign,
  cancel,
  emit,
  fromCallback,
  not,
  or,
  raise,
  setup,
  spawnChild,
  type StateValue,
  stateIn,
  stopChild,
} from "xstate";

import { checkValue, findDialectProblems, ValueSchema } from "./ValueSchema.ts";

/** A turn that takes more microsteps than this is refused: a cycle of eventless transitions. */
const MAX_MICROSTEPS = 1000;

/**
 * What a `send` compiles to; the runtime delivers it to the child in the slot, or drops it when the
 * slot holds none. XState's own `sendTo` throws for a child it no longer holds, which would refuse
 * the whole turn for a message to a child that has ended.
 */
export const SEND_ACTION = "t45.send";

const isOwnName = Schema.makeFilter((name: string) => !Object.hasOwn(Object.prototype, name), {
  expected: "a name",
});
/** State keys and slots: authored, stable across compiler versions, never containing a path separator. */
export const ChartKey = Schema.String.check(
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]*$/u),
  isOwnName,
);
/** Event names; `xstate.` events belong to the engine and cannot be authored. */
export const EventName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9_.:-]*$/u),
  isOwnName,
  Schema.makeFilter((name: string) => !name.startsWith("xstate."), {
    expected: "an event name outside xstate.",
  }),
);

/** What a value is computed from: the execution's input, its data, the current event, or a literal. */
export type Selector =
  | { readonly value: Schema.Json }
  | { readonly read: "input" | "data" | "event"; readonly path?: ReadonlyArray<string> }
  | { readonly object: { readonly [key: string]: Selector } }
  | { readonly append: Selector; readonly to: Selector }
  | { readonly add: Selector; readonly to: Selector };
export const Selector: Schema.Codec<Selector> = Schema.Union([
  Schema.Struct({ value: Schema.Json }),
  Schema.Struct({
    read: Schema.Literals(["input", "data", "event"]),
    path: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    object: Schema.Record(
      Schema.String,
      Schema.suspend(() => Selector),
    ),
  }),
  Schema.Struct({ append: Schema.suspend(() => Selector), to: Schema.suspend(() => Selector) }),
  Schema.Struct({ add: Schema.suspend(() => Selector), to: Schema.suspend(() => Selector) }),
]);

export type Guard =
  | { readonly equals: readonly [Selector, Selector] }
  | { readonly exists: Selector }
  | { readonly matches: Selector; readonly schema: ValueSchema }
  | { readonly in: string }
  | { readonly and: ReadonlyArray<Guard> }
  | { readonly or: ReadonlyArray<Guard> }
  | { readonly not: Guard }
  | { readonly named: string; readonly params?: Schema.Json };
export const Guard: Schema.Codec<Guard> = Schema.Union([
  Schema.Struct({ equals: Schema.Tuple([Selector, Selector]) }),
  Schema.Struct({ exists: Selector }),
  Schema.Struct({ matches: Selector, schema: ValueSchema }),
  Schema.Struct({ in: Schema.String }),
  Schema.Struct({ and: Schema.Array(Schema.suspend(() => Guard)) }),
  Schema.Struct({ or: Schema.Array(Schema.suspend(() => Guard)) }),
  Schema.Struct({ not: Schema.suspend(() => Guard) }),
  Schema.Struct({ named: ChartKey, params: Schema.optionalKey(Schema.Json) }),
]);

/**
 * What a chart starts: a program, at its head version when the child starts unless one is pinned.
 * The child keeps that version for its whole run.
 */
export const ProgramRef = Schema.Struct({
  program: Schema.String,
  version: Schema.optionalKey(Schema.Int),
});
export type ProgramRef = typeof ProgramRef.Type;

const Payload = Schema.optionalKey(Selector);

export type Transition = {
  readonly target?: string | ReadonlyArray<string>;
  readonly guard?: Guard;
  readonly actions?: ReadonlyArray<Action>;
  readonly reenter?: boolean;
};
export type Transitions = Transition | ReadonlyArray<Transition>;

export type Action =
  | { readonly type: "assign"; readonly path: ReadonlyArray<string>; readonly value: Selector }
  | { readonly type: "emit"; readonly event: string; readonly payload?: Selector }
  | {
      readonly type: "send";
      readonly to: string;
      readonly event: string;
      readonly payload?: Selector;
    }
  | {
      readonly type: "spawn";
      readonly id: string;
      readonly program: ProgramRef;
      readonly input?: Selector;
      readonly onDone?: Transitions;
      readonly onError: Transitions;
      readonly onUncertain?: Transitions;
    }
  | { readonly type: "stop"; readonly id: string }
  | {
      readonly type: "raise";
      readonly event: string;
      readonly payload?: Selector;
      readonly delay?: number;
      readonly id?: string;
    }
  | { readonly type: "cancel"; readonly id: string }
  | { readonly type: "effect"; readonly name: string; readonly params?: Selector };

const TransitionSchema: Schema.Codec<Transition> = Schema.Struct({
  target: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  guard: Schema.optionalKey(Guard),
  actions: Schema.optionalKey(Schema.Array(Schema.suspend(() => ActionSchema))),
  reenter: Schema.optionalKey(Schema.Boolean),
});
const TransitionsSchema: Schema.Codec<Transitions> = Schema.Union([
  TransitionSchema,
  Schema.Array(TransitionSchema),
]);
const ActionSchema: Schema.Codec<Action> = Schema.Union([
  Schema.Struct({ type: Schema.Literal("assign"), path: Schema.Array(ChartKey), value: Selector }),
  Schema.Struct({ type: Schema.Literal("emit"), event: EventName, payload: Payload }),
  Schema.Struct({ type: Schema.Literal("send"), to: ChartKey, event: EventName, payload: Payload }),
  Schema.Struct({
    type: Schema.Literal("spawn"),
    id: ChartKey,
    program: ProgramRef,
    input: Payload,
    onDone: Schema.optionalKey(Schema.suspend(() => TransitionsSchema)),
    onError: Schema.suspend(() => TransitionsSchema),
    onUncertain: Schema.optionalKey(Schema.suspend(() => TransitionsSchema)),
  }),
  Schema.Struct({ type: Schema.Literal("stop"), id: ChartKey }),
  Schema.Struct({
    type: Schema.Literal("raise"),
    event: EventName,
    payload: Payload,
    delay: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    id: Schema.optionalKey(ChartKey),
  }),
  Schema.Struct({ type: Schema.Literal("cancel"), id: ChartKey }),
  Schema.Struct({ type: Schema.Literal("effect"), name: ChartKey, params: Payload }),
]);
export const Action = ActionSchema;

/** A child bound to the state that starts it: started on entry, stopped on exit. */
const Invoke = Schema.Struct({
  id: ChartKey,
  program: ProgramRef,
  input: Payload,
  onDone: Schema.optionalKey(TransitionsSchema),
  /**
   * Required, and its last transition has no guard: a failure no transition takes would be
   * dropped, and this execution would wait for good.
   */
  onError: TransitionsSchema,
  /**
   * Where the chart goes when the child's outcome is uncertain: a non-idempotent leaf whose
   * worker was lost may have acted. Without it the runtime holds the child until someone
   * reconciles it; with it the child ends failed with reason `uncertain`, and these transitions
   * are tried before `onError`'s. A spawn takes it too.
   */
  onUncertain: Schema.optionalKey(TransitionsSchema),
});
export type Invoke = typeof Invoke.Type;
type Spawn = Extract<Action, { type: "spawn" }>;

/** What a state does on each event. */
const StateEvents = Schema.Record(EventName, TransitionsSchema);

export interface State {
  readonly type?: "parallel" | "final" | "history";
  readonly history?: "shallow" | "deep";
  /** Where a history state leads before its parent was ever left. */
  readonly default?: string;
  readonly initial?: string;
  readonly states?: { readonly [key: string]: State };
  /** The view participants see while this state is active (workflows). */
  readonly view?: string;
  readonly entry?: ReadonlyArray<Action>;
  readonly exit?: ReadonlyArray<Action>;
  readonly on?: { readonly [event: string]: Transitions };
  readonly always?: Transitions;
  /** Keys are delays in milliseconds. */
  readonly after?: { readonly [delay: string]: Transitions };
  readonly invoke?: ReadonlyArray<Invoke>;
  readonly onDone?: Transitions;
  /** On a top-level final state: reaching it ends the execution failed, with this as its message. */
  readonly failure?: Selector;
}
export const State: Schema.Codec<State> = Schema.Struct({
  type: Schema.optionalKey(Schema.Literals(["parallel", "final", "history"])),
  history: Schema.optionalKey(Schema.Literals(["shallow", "deep"])),
  default: Schema.optionalKey(Schema.String),
  initial: Schema.optionalKey(ChartKey),
  states: Schema.optionalKey(
    Schema.Record(
      ChartKey,
      Schema.suspend(() => State),
    ),
  ),
  view: Schema.optionalKey(Schema.String),
  entry: Schema.optionalKey(Schema.Array(ActionSchema)),
  exit: Schema.optionalKey(Schema.Array(ActionSchema)),
  on: Schema.optionalKey(StateEvents),
  always: Schema.optionalKey(TransitionsSchema),
  after: Schema.optionalKey(
    Schema.Record(Schema.String.check(Schema.isPattern(/^\d+$/u)), TransitionsSchema),
  ),
  invoke: Schema.optionalKey(Schema.Array(Invoke)),
  onDone: Schema.optionalKey(TransitionsSchema),
  failure: Payload,
});

export const Chart = Schema.Struct({
  type: Schema.optionalKey(Schema.Literal("parallel")),
  initial: Schema.optionalKey(ChartKey),
  states: Schema.Record(ChartKey, State),
  /** Run when an execution starts and when it ends: children spawned here live as long as it does. */
  entry: Schema.optionalKey(Schema.Array(ActionSchema)),
  exit: Schema.optionalKey(Schema.Array(ActionSchema)),
  on: Schema.optionalKey(StateEvents),
  /** The data an execution starts with, besides its input. */
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  /** Read when the chart reaches a top-level final state. */
  output: Payload,
});
export type Chart = typeof Chart.Type;

/** What a chart reads: the execution's input and data are one JSON string in XState's context. */
export type ChartData = { readonly input: Schema.Json; readonly data: Schema.Json };
export type ChartEvent = { readonly type: string } & { readonly [key: string]: unknown };
type Frame = { readonly chart: ChartData; readonly event: ChartEvent };

/** The value at a path, or undefined when the data doesn't have it. */
const readPath = (value: unknown, path: ReadonlyArray<string>): Schema.Json | undefined => {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, key))
      return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current as Schema.Json | undefined;
};

/**
 * Evaluates a selector against the chart's data and the event being handled. A path the data
 * doesn't have reads as absent (undefined), never as null: `exists` holds only for a value that
 * is there, a stored null included; `append` starts a list on an absent one and `add` counts it
 * as 0, while a present value of the wrong type refuses the turn. Where a value is written or
 * sent (data, payloads, inputs, output), absent is written as null.
 */
const evaluate = (selector: Selector, frame: Frame): Schema.Json | undefined => {
  if ("value" in selector) return selector.value;
  if ("read" in selector) {
    const root =
      selector.read === "event"
        ? frame.event
        : selector.read === "input"
          ? frame.chart.input
          : frame.chart.data;
    return readPath(root, selector.path ?? []);
  }
  if ("object" in selector)
    return Object.fromEntries(
      Object.entries(selector.object).map(([key, nested]) => [key, valueOf(nested, frame)]),
    );
  if ("append" in selector) {
    const list = evaluate(selector.to, frame);
    if (list !== undefined && !Array.isArray(list))
      throw new Error(`append adds to a list, not to ${JSON.stringify(list)}`);
    return [...(list ?? []), valueOf(selector.append, frame)];
  }
  return numberOf(selector.to, frame) + numberOf(selector.add, frame);
};

/** A selector's value where it is written or sent: absent is null there. */
const valueOf = (selector: Selector, frame: Frame): Schema.Json =>
  evaluate(selector, frame) ?? null;

/** An operand of `add`: absent counts as 0. */
const numberOf = (selector: Selector, frame: Frame) => {
  const value = evaluate(selector, frame);
  if (value === undefined) return 0;
  if (typeof value !== "number") throw new Error(`add adds numbers, not ${JSON.stringify(value)}`);
  return value;
};

const setPath = (
  value: Schema.Json,
  path: ReadonlyArray<string>,
  next: Schema.Json,
): Schema.Json => {
  const [key, ...rest] = path;
  if (key === undefined) return next;
  const record =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, Schema.Json>)
      : {};
  return { ...record, [key]: setPath(record[key] ?? null, rest, next) };
};

/** A predicate a host adds for its own kind of chart, such as whether a view's fields are complete. */
export type NamedGuard = (frame: Frame, params: Schema.Json | undefined) => boolean;

export type ChartHost = {
  /** Named guards the chart may use. */
  readonly guards?: { readonly [name: string]: NamedGuard };
  /** Effects the host performs inside the turn's transaction, in the order the chart lists them. */
  readonly effects?: ReadonlyArray<string>;
};

/** Where a chart is wrong, by the path of the offending node. */
export type ChartProblem = { readonly path: string; readonly problem: string };

type Node = { readonly path: ReadonlyArray<string>; readonly state: State };

const childrenOf = (state: Pick<State, "states">) => Object.entries(state.states ?? {});

const nodesOf = (chart: Chart): ReadonlyArray<Node> => {
  const walk = (path: ReadonlyArray<string>, state: State): ReadonlyArray<Node> => [
    { path, state },
    ...childrenOf(state).flatMap(([key, child]) => walk([...path, key], child)),
  ];
  return childrenOf(chart).flatMap(([key, state]) => walk([key], state));
};

/** The state at a path; undefined for the root and for a path the chart doesn't have. */
export const stateAt = (chart: Pick<Chart, "states">, path: ReadonlyArray<string>) => {
  let states: State["states"] = chart.states;
  let state: State | undefined;
  for (const key of path) {
    state = states?.[key];
    states = state?.states;
  }
  return state;
};

/** The state a reference in the state at `from` names, by its path; null when there is none. */
export const resolveRef = (
  chart: Pick<Chart, "states">,
  from: ReadonlyArray<string>,
  ref: string,
): ReadonlyArray<string> | null => {
  // By id path, or a sibling (or a sibling's descendant), as XState resolves a relative target.
  const path = ref.startsWith("#")
    ? ref.slice(1).split(".")
    : [...from.slice(0, -1), ...ref.split(".")];
  return stateAt(chart, path) === undefined ? null : path;
};

const isTransitionList = (transitions: Transitions): transitions is ReadonlyArray<Transition> =>
  Array.isArray(transitions);

export const transitionsOf = (transitions: Transitions | undefined): ReadonlyArray<Transition> =>
  transitions === undefined ? [] : isTransitionList(transitions) ? transitions : [transitions];

const actionsOfTransitions = (transitions: Transitions | undefined) =>
  transitionsOf(transitions).flatMap((transition) => transition.actions ?? []);

export const targetsOf = (transition: Transition): ReadonlyArray<string> =>
  transition.target === undefined
    ? []
    : typeof transition.target === "string"
      ? [transition.target]
      : transition.target;

const allTransitions = (state: State): ReadonlyArray<Transitions | undefined> => [
  ...Object.values(state.on ?? {}),
  state.always,
  ...Object.values(state.after ?? {}),
  state.onDone,
  ...(state.invoke ?? []).flatMap((invoke) => [invoke.onDone, invoke.onError, invoke.onUncertain]),
];

/** What a state runs itself: its entry and exit actions and its transitions' actions. */
const actionsOfState = (state: State) => [
  ...(state.entry ?? []),
  ...(state.exit ?? []),
  ...allTransitions(state).flatMap(actionsOfTransitions),
];

const rootActionsOf = (chart: Chart) => [
  ...(chart.entry ?? []),
  ...(chart.exit ?? []),
  ...Object.values(chart.on ?? {}).flatMap(actionsOfTransitions),
];

/**
 * Actions, each spawn followed by the actions of its child's handlers, which run as the chart
 * hears that child.
 */
const expandSpawnHandlers = (actions: ReadonlyArray<Action>): ReadonlyArray<Action> =>
  actions.flatMap((action) =>
    action.type === "spawn"
      ? [
          action,
          ...expandSpawnHandlers(
            [action.onDone, action.onError, action.onUncertain].flatMap(actionsOfTransitions),
          ),
        ]
      : [action],
  );

const listSpawns = (actions: ReadonlyArray<Action>) =>
  expandSpawnHandlers(actions).filter((action): action is Spawn => action.type === "spawn");

/** Every action a chart runs, with the path of the state that runs it; the root's path is empty. */
export const listActions = (chart: Chart) => [
  ...expandSpawnHandlers(rootActionsOf(chart)).map((action) => ({
    path: [] as ReadonlyArray<string>,
    action,
  })),
  ...nodesOf(chart).flatMap(({ path, state }) =>
    expandSpawnHandlers(actionsOfState(state)).map((action) => ({ path, action })),
  ),
];

/** A child as the chart declares it (an invoke or a spawn), with the path of the state that does. */
export type ChildDeclaration = {
  readonly path: ReadonlyArray<string>;
  readonly child: Invoke | Spawn;
};

/** Every child a chart starts: each state's invocations, and every spawn, the root's included. */
export const listChildren = (chart: Chart): ReadonlyArray<ChildDeclaration> => [
  ...listSpawns(rootActionsOf(chart)).map((child) => ({ path: [], child })),
  ...nodesOf(chart).flatMap(({ path, state }) => [
    ...(state.invoke ?? []).map((child) => ({ path, child })),
    ...listSpawns(actionsOfState(state)).map((child) => ({ path, child })),
  ]),
];

/**
 * Whether the chart takes an uncertain end of the child in `slot` itself: its invoke or spawn
 * declares `onUncertain`. The runtime then ends that child failed with reason `uncertain` and
 * tells the chart; it holds any other uncertain child until someone reconciles it.
 */
export const routesUncertainty = (chart: Chart, slot: string) =>
  listChildren(chart).some(({ child }) => child.id === slot && child.onUncertain !== undefined);

/**
 * Everything wrong with a chart for a host: unknown targets, missing initial states, slots used
 * twice, child failures that could slip past every handler (an `onError` whose last transition
 * has a guard), sends to slots that are never running where the send happens, handlers for the
 * events of a slot no state starts, unknown named guards and effects, history states without a
 * default, guard schemas outside T45's dialect, and completion cycles.
 */
export const findProblems = (chart: Chart, host: ChartHost = {}): ReadonlyArray<ChartProblem> => {
  const problems: Array<ChartProblem> = [];
  const nodes = nodesOf(chart);
  const report = (path: ReadonlyArray<string>, problem: string) =>
    problems.push({ path: path.join(".") || "(root)", problem });

  const checkStates = (
    path: ReadonlyArray<string>,
    state: Pick<State, "states" | "initial" | "type">,
  ) => {
    const keys = Object.keys(state.states ?? {});
    if (keys.length === 0) return;
    if (state.type === "parallel") return;
    if (state.initial === undefined) report(path, "a compound state needs an initial state");
    else if (!keys.includes(state.initial))
      report(path, `initial state ${state.initial} does not exist`);
  };
  checkStates([], chart);
  if (Object.keys(chart.states).length === 0) report([], "a chart needs at least one state");

  // Slots: an invoke id or a spawn id names one child slot in the whole chart.
  const invokedAt = new Map<string, ReadonlyArray<string>>();
  const spawned = new Set<string>();
  for (const { path, child } of listChildren(chart)) {
    if (invokedAt.has(child.id) || spawned.has(child.id))
      report(path, `slot ${child.id} is used twice`);
    if ("type" in child) spawned.add(child.id);
    else invokedAt.set(child.id, path);
    // The runtime drops a failure no transition takes, and the chart would wait for good.
    const last = transitionsOf(child.onError).at(-1);
    if (last === undefined || last.guard !== undefined)
      report(path, `slot ${child.id} needs an onError whose last transition has no guard`);
  }
  // A child's events reach the chart as `<slot>.<EVENT>`. A handler for a slot no state starts, as
  // after the slot was renamed, never hears one: the event is dropped unhandled. Any state may
  // handle a slot's events, the root one invoked deeper included.
  const checkChildEventHandlers = (path: ReadonlyArray<string>, on: State["on"]) => {
    for (const event of Object.keys(on ?? {})) {
      if (!event.includes(".")) continue;
      const slot = event.slice(0, event.indexOf("."));
      if (!invokedAt.has(slot) && !spawned.has(slot))
        report(path, `handles ${event}, but no state starts slot ${slot}`);
    }
  };

  const checkGuard = (path: ReadonlyArray<string>, guard: Guard) => {
    if ("named" in guard && host.guards?.[guard.named] === undefined)
      report(path, `guard ${guard.named} is unknown here`);
    if ("in" in guard && resolveRef(chart, path, guard.in) === null)
      report(path, `guard state ${guard.in} does not exist`);
    if ("matches" in guard)
      for (const problem of findDialectProblems(guard.schema))
        report(path, `guard schema: ${problem}`);
    if ("and" in guard) guard.and.forEach((nested) => checkGuard(path, nested));
    if ("or" in guard) guard.or.forEach((nested) => checkGuard(path, nested));
    if ("not" in guard) checkGuard(path, guard.not);
  };
  const isUnder = (path: ReadonlyArray<string>, ancestor: ReadonlyArray<string>) =>
    ancestor.every((key, index) => path[index] === key);
  const checkActions = (path: ReadonlyArray<string>, actions: ReadonlyArray<Action>) => {
    for (const action of actions) {
      if (action.type === "send" || action.type === "stop") {
        const slot = action.type === "send" ? action.to : action.id;
        const invokedPath = invokedAt.get(slot);
        const isInvokedHere = invokedPath !== undefined && isUnder(path, invokedPath);
        if (!spawned.has(slot) && !isInvokedHere)
          report(
            path,
            invokedPath === undefined
              ? `slot ${slot} is never started`
              : `slot ${slot} is not running where this action happens`,
          );
      }
      if (action.type === "effect" && !(host.effects ?? []).includes(action.name))
        report(path, `effect ${action.name} is unknown here`);
      // A spawned child reports its end to the root, so its handlers resolve targets from there.
      if (action.type === "spawn")
        for (const handlers of [action.onDone, action.onError, action.onUncertain])
          checkTransitions([], handlers);
    }
  };
  const checkTransitions = (path: ReadonlyArray<string>, transitions: Transitions | undefined) => {
    for (const transition of transitionsOf(transitions)) {
      for (const target of targetsOf(transition))
        if (resolveRef(chart, path.length === 0 ? [""] : path, target) === null)
          report(path, `target ${target} does not exist`);
      if (transition.guard) checkGuard(path, transition.guard);
      checkActions(path, transition.actions ?? []);
    }
  };
  for (const transitions of Object.values(chart.on ?? {})) checkTransitions([], transitions);
  checkActions([], [...(chart.entry ?? []), ...(chart.exit ?? [])]);
  checkChildEventHandlers([], chart.on);

  for (const { path, state } of nodes) {
    checkStates(path, state);
    checkChildEventHandlers(path, state.on);
    if (state.type === "history") {
      if (childrenOf(state).length > 0) report(path, "a history state has no children");
      if (state.default === undefined) report(path, "a history state needs a default target");
      else if (resolveRef(chart, path, state.default) === null)
        report(path, `history default ${state.default} does not exist`);
    }
    if (state.type === "final" && (childrenOf(state).length > 0 || state.invoke?.length))
      report(path, "a final state has no children or invocations");
    if (state.failure !== undefined && (state.type !== "final" || path.length !== 1))
      report(path, "only a top-level final state ends the execution failed");
    checkActions(path, [...(state.entry ?? []), ...(state.exit ?? [])]);
    for (const transitions of allTransitions(state)) checkTransitions(path, transitions);
  }

  // Completion cycles: a done transition entering states that complete again before any event,
  // and so on round to itself, would loop within one turn.
  const finalsUnder = (path: ReadonlyArray<string>) =>
    nodes.flatMap((node) =>
      node.state.type === "final" && node.path.length > path.length && isUnder(node.path, path)
        ? [node.path]
        : [],
    );
  /** The final states entering a state may reach before any event. */
  const finalsOnEntry = (
    path: ReadonlyArray<string>,
    seen: Set<string>,
  ): ReadonlyArray<ReadonlyArray<string>> => {
    const state = stateAt(chart, path);
    if (state === undefined || seen.has(path.join("."))) return [];
    seen.add(path.join("."));
    if (state.type === "final") return [path];
    if (state.type === "parallel")
      return childrenOf(state).flatMap(([key]) => finalsOnEntry([...path, key], seen));
    if (state.type !== "history")
      return state.initial === undefined ? [] : finalsOnEntry([...path, state.initial], seen);
    // History resumes whatever its parent was left in, a final state included, or its default.
    const parent = path.slice(0, -1);
    const resumed =
      state.history === "deep"
        ? finalsUnder(parent)
        : childrenOf(stateAt(chart, parent) ?? chart).flatMap(([key]) =>
            finalsOnEntry([...parent, key], seen),
          );
    const fallback = state.default === undefined ? null : resolveRef(chart, path, state.default);
    return [...resumed, ...(fallback === null ? [] : finalsOnEntry(fallback, seen))];
  };
  /** What reaching a final state completes: its parent, and the parallel states above it. */
  const completedBy = (final: ReadonlyArray<string>) => {
    const completed: Array<string> = [];
    for (let path = final.slice(0, -1); path.length > 0; path = path.slice(0, -1)) {
      completed.push(path.join("."));
      // A region's completion completes its parallel parent once the other regions are done.
      if (stateAt(chart, path.slice(0, -1))?.type !== "parallel") break;
    }
    return completed;
  };
  const completions = new Map(
    nodes.flatMap(({ path, state }) =>
      state.onDone === undefined
        ? []
        : [
            [
              path.join("."),
              transitionsOf(state.onDone)
                .flatMap(targetsOf)
                .flatMap((target) => {
                  const entered = resolveRef(chart, path, target);
                  return entered === null
                    ? []
                    : finalsOnEntry(entered, new Set()).flatMap(completedBy);
                }),
            ] as const,
          ],
    ),
  );
  const reaches = (from: string, to: string, seen: Set<string>): boolean =>
    (completions.get(from) ?? []).some((next) => {
      if (next === to) return true;
      if (seen.has(next)) return false;
      seen.add(next);
      return reaches(next, to, seen);
    });
  for (const key of completions.keys())
    if (reaches(key, key, new Set()))
      report(
        key.split("."),
        "its done transition enters states that complete again at once, round to it: a completion cycle",
      );
  return problems;
};

const encode = (value: Schema.Json) => JSON.stringify(value);
const decodeContext = (context: { readonly data: string }): ChartData => JSON.parse(context.data);

/** Never started: the runtime runs every child; XState only names it and governs its lifetime. */
const childLogic = fromCallback(() => {
  throw new Error("Chart children are run by the runtime, never by XState");
});

/** The XState actor source a program reference compiles to; the runtime reads it back. */
const sourceOf = (ref: ProgramRef) =>
  `program:${ref.program}${ref.version === undefined ? "" : `@${ref.version}`}`;

/** An uncertain end of a child: its failure's reason is `uncertain`. */
const isUncertain: Guard = {
  equals: [{ read: "event", path: ["error", "reason"] }, { value: "uncertain" }],
};

/** A child's failure handlers as XState tries them: `onUncertain`'s first, then `onError`'s. */
const failureTransitions = (child: Invoke | Spawn): ReadonlyArray<Transition> => [
  ...transitionsOf(child.onUncertain).map(({ guard, ...transition }) => ({
    ...transition,
    guard: guard === undefined ? isUncertain : { and: [isUncertain, guard] },
  })),
  ...transitionsOf(child.onError),
];

export const refOfSource = (source: string): ProgramRef | null => {
  const program = /^program:([^@]+)(?:@(\d+))?$/u.exec(source);
  if (program === null) return null;
  return program[2] === undefined
    ? { program: program[1]! }
    : { program: program[1]!, version: Number(program[2]) };
};

/**
 * Compiles a checked chart to an XState machine. Context is `{ data }`, one JSON string with the
 * input and data, so XState never walks public values; child inputs and outputs are JSON strings
 * too. Paths in targets are authored keys, so recompiling an unchanged chart keeps old snapshots.
 */
export const compile = (chart: Chart, host: ChartHost = {}): AnyStateMachine => {
  const sources = new Set<string>();
  const frameOf = ({
    context,
    event,
  }: {
    context: { data: string };
    event: ChartEvent;
  }): Frame => ({
    chart: decodeContext(context),
    event,
  });
  const targetOf = (ref: string) => (ref.startsWith("#") ? `#root.${ref.slice(1)}` : ref);
  const compileGuard = (guard: Guard): unknown => {
    if ("in" in guard) return stateIn(targetOf(guard.in));
    if ("and" in guard) return and(guard.and.map(compileGuard) as Array<never>);
    if ("or" in guard) return or(guard.or.map(compileGuard) as Array<never>);
    if ("not" in guard) return not(compileGuard(guard.not) as never);
    const check = checkOf(guard);
    return (args: { context: { data: string }; event: ChartEvent }) => check(frameOf(args));
  };
  const checkOf = (guard: Guard): ((frame: Frame) => boolean) => {
    if ("equals" in guard)
      return (frame) =>
        JSON.stringify(evaluate(guard.equals[0], frame)) ===
        JSON.stringify(evaluate(guard.equals[1], frame));
    if ("exists" in guard) return (frame) => evaluate(guard.exists, frame) !== undefined;
    if ("matches" in guard)
      return (frame) => {
        const value = evaluate(guard.matches, frame);
        return value !== undefined && Result.isSuccess(checkValue(guard.schema, value));
      };
    if ("named" in guard) {
      const named = host.guards?.[guard.named];
      return (frame) => named !== undefined && named(frame, guard.params);
    }
    throw new Error("Combinators and state guards compile through compileGuard");
  };
  const compileAction = (action: Action): unknown => {
    switch (action.type) {
      case "assign":
        return assign({
          data: (args: { context: { data: string }; event: ChartEvent }) => {
            const frame = frameOf(args);
            return encode({
              ...frame.chart,
              data: setPath(frame.chart.data, action.path, valueOf(action.value, frame)),
            });
          },
        });
      case "emit":
        return emit((args: { context: { data: string }; event: ChartEvent }) => ({
          type: action.event,
          payload: action.payload === undefined ? null : valueOf(action.payload, frameOf(args)),
        }));
      case "send":
        return {
          type: SEND_ACTION,
          params: (args: { context: { data: string }; event: ChartEvent }) => ({
            to: action.to,
            event: {
              type: action.event,
              payload: action.payload === undefined ? null : valueOf(action.payload, frameOf(args)),
            },
          }),
        };
      case "spawn": {
        const source = sourceOf(action.program);
        sources.add(source);
        return spawnChild(source, {
          id: action.id,
          input: (args: { context: { data: string }; event: ChartEvent }) =>
            encode(action.input === undefined ? null : valueOf(action.input, frameOf(args))),
        });
      }
      case "stop":
        return stopChild(action.id);
      case "raise": {
        const event = (args: { context: { data: string }; event: ChartEvent }) => ({
          type: action.event,
          payload: action.payload === undefined ? null : valueOf(action.payload, frameOf(args)),
        });
        return action.delay === undefined
          ? raise(event)
          : raise(event, {
              delay: action.delay,
              ...(action.id === undefined ? {} : { id: action.id }),
            });
      }
      case "cancel":
        return cancel(action.id);
      case "effect":
        return {
          type: action.name,
          params: (args: { context: { data: string }; event: ChartEvent }) =>
            action.params === undefined ? null : valueOf(action.params, frameOf(args)),
        };
    }
  };
  const compileTransitions = (transitions: Transitions | undefined) =>
    transitionsOf(transitions).map((transition) => ({
      ...(transition.target === undefined
        ? {}
        : {
            target:
              typeof transition.target === "string"
                ? targetOf(transition.target)
                : transition.target.map(targetOf),
          }),
      ...(transition.guard === undefined ? {} : { guard: compileGuard(transition.guard) }),
      actions: (transition.actions ?? []).map(compileAction),
      ...(transition.reenter === undefined ? {} : { reenter: transition.reenter }),
    }));
  // Children a state spawns report their end to the root: their handlers live there.
  const childHandlers: Record<string, unknown> = {};
  const registerSpawns = (actions: ReadonlyArray<Action>) => {
    for (const action of listSpawns(actions)) {
      if (action.onDone !== undefined)
        childHandlers[`xstate.done.actor.${action.id}`] = compileTransitions(action.onDone);
      childHandlers[`xstate.error.actor.${action.id}`] = compileTransitions(
        failureTransitions(action),
      );
    }
  };
  const compileState = (state: State): Record<string, unknown> => {
    registerSpawns(actionsOfState(state));
    if (state.type === "history")
      return {
        type: "history",
        history: state.history ?? "shallow",
        target: targetOf(state.default ?? ""),
      };
    return {
      ...(state.type === undefined ? {} : { type: state.type }),
      ...(state.initial === undefined ? {} : { initial: state.initial }),
      ...(state.view === undefined && state.failure === undefined
        ? {}
        : {
            meta: {
              ...(state.view === undefined ? {} : { view: state.view }),
              ...(state.failure === undefined ? {} : { failure: state.failure }),
            },
          }),
      ...(state.states === undefined
        ? {}
        : {
            states: Object.fromEntries(
              Object.entries(state.states).map(([key, child]) => [key, compileState(child)]),
            ),
          }),
      ...(state.entry === undefined ? {} : { entry: state.entry.map(compileAction) }),
      ...(state.exit === undefined ? {} : { exit: state.exit.map(compileAction) }),
      ...(state.on === undefined
        ? {}
        : {
            on: Object.fromEntries(
              Object.entries(state.on).map(([event, transitions]) => [
                event,
                compileTransitions(transitions),
              ]),
            ),
          }),
      ...(state.always === undefined ? {} : { always: compileTransitions(state.always) }),
      ...(state.after === undefined
        ? {}
        : {
            after: Object.fromEntries(
              Object.entries(state.after).map(([delay, transitions]) => [
                delay,
                compileTransitions(transitions),
              ]),
            ),
          }),
      ...(state.onDone === undefined ? {} : { onDone: compileTransitions(state.onDone) }),
      ...(state.invoke === undefined
        ? {}
        : {
            invoke: state.invoke.map((invoke) => {
              const source = sourceOf(invoke.program);
              sources.add(source);
              return {
                id: invoke.id,
                src: source,
                input: (args: { context: { data: string }; event: ChartEvent }) =>
                  encode(invoke.input === undefined ? null : valueOf(invoke.input, frameOf(args))),
                ...(invoke.onDone === undefined
                  ? {}
                  : { onDone: compileTransitions(invoke.onDone) }),
                onError: compileTransitions(failureTransitions(invoke)),
              };
            }),
          }),
    };
  };
  registerSpawns(rootActionsOf(chart));
  const states = Object.fromEntries(
    Object.entries(chart.states).map(([key, state]) => [key, compileState(state)]),
  );
  const rootOn = Object.fromEntries(
    Object.entries(chart.on ?? {}).map(([event, transitions]) => [
      event,
      compileTransitions(transitions),
    ]),
  );
  const config = {
    id: "root",
    options: { maxIterations: MAX_MICROSTEPS },
    context: ({ input }: { input: Schema.Json | undefined }) => ({
      data: encode({ input: input ?? null, data: chart.data ?? {} }),
    }),
    ...(chart.type === undefined ? {} : { type: chart.type }),
    ...(chart.initial === undefined ? {} : { initial: chart.initial }),
    ...(chart.entry === undefined ? {} : { entry: chart.entry.map(compileAction) }),
    ...(chart.exit === undefined ? {} : { exit: chart.exit.map(compileAction) }),
    states,
    on: { ...childHandlers, ...rootOn },
    ...(chart.output === undefined
      ? {}
      : {
          output: ({ context }: { context: { data: string } }) =>
            encode(
              valueOf(chart.output!, {
                chart: decodeContext(context),
                event: { type: "xstate.output" },
              }),
            ),
        }),
  };
  const implementations = {
    actors: Object.fromEntries([...sources].map((source) => [source, childLogic])),
    actions: Object.fromEntries(
      [SEND_ACTION, ...(host.effects ?? [])].map((name) => [name, () => {}]),
    ),
  };
  // XState's types describe machines written in TypeScript; this one is built from data.
  return (
    setup as (implementations: unknown) => { createMachine: (config: unknown) => AnyStateMachine }
  )(implementations).createMachine(config);
};

/**
 * A machine's persisted snapshot at `value`, as if it had arrived there: no entry action runs and
 * no child starts. For work carried over or replayed mid-way, whose earlier effects already happened.
 */
export const snapshotAt = (
  machine: AnyStateMachine,
  chart: Chart,
  value: StateValue,
  input: Schema.Json,
): unknown =>
  machine.getPersistedSnapshot(
    machine.resolveState({
      value,
      context: { data: encode({ input, data: chart.data ?? {} }) },
    }),
  );

/**
 * Why an execution that reached a top-level final state failed: the message of that state's
 * `failure`, or null when it ended well.
 */
export const failureOf = (snapshot: AnyMachineSnapshot): string | null => {
  const metas = Object.values(
    snapshot.getMeta() as Record<string, { readonly failure?: Selector }>,
  );
  const failure = metas.find((meta) => meta?.failure !== undefined)?.failure;
  if (failure === undefined) return null;
  const message = valueOf(failure, {
    chart: decodeContext(snapshot.context as { data: string }),
    event: { type: "xstate.output" },
  });
  return typeof message === "string" ? message : JSON.stringify(message);
};
