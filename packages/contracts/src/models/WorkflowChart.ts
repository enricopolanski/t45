/**
 * The chart a workflow is authored as, and how it reads as steps. A workflow is a chart in the one
 * chart format: its states show views, one state a view, and name the events that lead from one to
 * another. A state that names no event of its own that completes it is completed by DONE, which
 * leads to the state after it; a state's order among its siblings is the order of its key. Nested
 * states are the state's sub-steps: side by side when it is parallel, else one after another.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  type Chart,
  ChartKey,
  EventName,
  findProblems,
  type Guard,
  resolveRef,
  type State,
  stateAt,
  targetsOf,
  type Transition,
  type Transitions,
  transitionsOf,
} from "./Chart.ts";
import { TrimmedNonEmptyString } from "./primitives.ts";

/** What completes a state that names no completing event of its own. */
export const DONE = "DONE";

/** An event a workflow takes, as whoever works on its tickets sees it. */
export const WorkflowEvent = Schema.Struct({
  label: TrimmedNonEmptyString,
  /** Whether the step must be complete to send it, as for DONE; otherwise it leaves it as it is. */
  isCompletion: Schema.optionalKey(Schema.Boolean),
  /** Whether its sender says why; whoever works on the step it leads to reads it. */
  isReasonRequired: Schema.optionalKey(Schema.Boolean),
});
export type WorkflowEvent = typeof WorkflowEvent.Type;
export const WorkflowEvents = Schema.Record(EventName, WorkflowEvent);
export type WorkflowEvents = typeof WorkflowEvents.Type;

/** What its host sends and raises itself; no workflow names an event so. */
const HOST_EVENTS = new Set([
  "BLOCK",
  "UNBLOCK",
  "CANCEL",
  "RUN",
  "START_RUN",
  "STOP_RUN",
  "UPDATE",
  "PROPOSE_FIELD",
  "APPROVE_PROPOSAL",
  "DISCARD_PROPOSAL",
  "REVIEW_PROPOSALS",
  "CONFIRM_RECORD",
  "APPROVE_CALCULATION",
  "CLOSED",
  "CALCULATE",
  "INPUTS_CHANGED",
  "FIELDS",
]);
/** Whether an event's name is taken by the host, so no workflow names one so. */
export const isReservedEvent = (event: string) => HOST_EVENTS.has(event) || event === DONE;

/** Where its host keeps its own data in the chart's. */
const HOST_DATA = new Set(["outcome", "fields", "runs"]);

type States = { readonly [key: string]: State };
type Path = ReadonlyArray<string>;

const decodeKey = Schema.decodeOption(ChartKey);
/** A view's key, as its state, and where its fields are in the chart's data (`fields.<key>`). */
export const viewKey = (viewId: string) =>
  Option.isSome(decodeKey(viewId)) ? viewId : `s_${viewId}`;

const entriesOf = (states: States | undefined) => Object.entries(states ?? {});
const isSamePath = (left: Path, right: Path) =>
  left.length === right.length && left.every((key, index) => key === right[index]);
const startsWith = (path: Path, prefix: Path) =>
  prefix.length <= path.length && isSamePath(path.slice(0, prefix.length), prefix);
/** An absolute reference, the same from wherever it is used. */
const refOfPath = (path: Path) => `#${path.join(".")}`;

/** A state that shows a view, with where it is and the view of the state it sits in. */
export interface ViewState {
  readonly viewId: string;
  readonly path: Path;
  readonly parentId: string | null;
  readonly state: State;
}

/** The states under `states` that show a view, a parent before those in it, in order. */
const viewStatesIn = (
  states: States | undefined,
  path: Path,
  parentId: string | null,
): ReadonlyArray<ViewState> =>
  entriesOf(states).flatMap(([key, state]) => {
    const own = [...path, key];
    return state.view === undefined
      ? viewStatesIn(state.states, own, parentId)
      : [
          { viewId: state.view, path: own, parentId, state },
          ...viewStatesIn(state.states, own, state.view),
        ];
  });
export const viewStates = (chart: Pick<Chart, "states">) => viewStatesIn(chart.states, [], null);

export type ViewTree<V> = V & { readonly subSteps: ReadonlyArray<ViewTree<V>> };
/** The views as the chart nests them: the workflow's steps, each with its sub-steps. */
export const viewTree = <V extends { readonly id: string }>(
  chart: Pick<Chart, "states">,
  views: ReadonlyArray<V>,
): ReadonlyArray<ViewTree<V>> => {
  const byId = new Map(views.map((view) => [view.id, view]));
  const states = viewStates(chart);
  const under = (parentId: string | null): ReadonlyArray<ViewTree<V>> =>
    states.flatMap((state) => {
      const view = byId.get(state.viewId);
      return state.parentId !== parentId || view === undefined
        ? []
        : [{ ...view, subSteps: under(state.viewId) }];
    });
  return under(null);
};

/** Whether a state's children run side by side. */
const isParallel = (state: Pick<State, "type"> | undefined) => state?.type === "parallel";

// A step entered only under a condition is a state of its own around the view's: it decides, then
// enters the view or skips it.
const DECIDING = "deciding";
const ENTERED = "entered";
const SKIPPED = "skipped";
const conditional = (state: State, when: Guard): State => ({
  initial: DECIDING,
  states: {
    [DECIDING]: { always: [{ guard: when, target: ENTERED }, { target: SKIPPED }] },
    [ENTERED]: state,
    [SKIPPED]: { type: "final" },
  },
});
const conditionOf = (state: State | undefined): Guard | null => {
  if (state === undefined || state.view !== undefined) return null;
  if (Object.keys(state.states ?? {}).join() !== [DECIDING, ENTERED, SKIPPED].join()) return null;
  const [entering] = transitionsOf(state.states![DECIDING]!.always);
  return entering?.target === ENTERED ? (entering.guard ?? null) : null;
};

/** A view's state with the condition around it, if any: what its siblings and targets name. */
const unitOf = (chart: Pick<Chart, "states">, viewId: string) => {
  const found = viewStates(chart).find((each) => each.viewId === viewId);
  if (found === undefined) return null;
  const around = found.path.slice(0, -1);
  const when = around.length === 0 ? null : conditionOf(stateAt(chart, around));
  return { ...found, unit: when === null ? found.path : around, when };
};

/** How a transition names the step as its target. */
export const stepRef = (chart: Pick<Chart, "states">, viewId: string) => {
  const found = unitOf(chart, viewId);
  return found === null ? null : refOfPath(found.unit);
};

/** The step a target names, if it names one. */
export const stepOfRef = (chart: Pick<Chart, "states">, from: string, ref: string) => {
  const source = viewStates(chart).find(({ viewId }) => viewId === from);
  const path = source === undefined ? null : resolveRef({ states: chart.states }, source.path, ref);
  return path === null
    ? null
    : (viewStates(chart).find(({ viewId }) => {
        const found = unitOf(chart, viewId)!;
        return isSamePath(found.unit, path) || isSamePath(found.path, path);
      })?.viewId ?? null);
};

/** How a step's state moves on, besides what it shows: its events, its condition and its sub-steps' order. */
export const stepBehavior = (chart: Pick<Chart, "states">, viewId: string) => {
  const found = unitOf(chart, viewId);
  return {
    on: found?.state.on ?? {},
    when: found?.when ?? null,
    isSequence: found !== null && found.state.states !== undefined && !isParallel(found.state),
  };
};

/** How much of their paths two states share. */
const sharedLength = (left: Path, right: Path) => {
  const index = left.findIndex((key, at) => key !== right[at]);
  return index < 0 ? left.length : index;
};

/**
 * Whether the state at `from` may lead to the one at `to`: back to itself or a step it sits in, or
 * to one that takes turns with those, or into it. A step beside another never leads to it, as both
 * are open at once, and one never leads into itself.
 */
const isReachable = (chart: Pick<Chart, "states">, from: Path, to: Path) => {
  const shared = sharedLength(from, to);
  if (shared === to.length) return true;
  return (
    shared < from.length && (shared === 0 || !isParallel(stateAt(chart, from.slice(0, shared))))
  );
};

/** What leading from the state at `from` to the one at `to` leaves: the state there, all within it. */
export const leftPath = (from: Path, to: Path) =>
  from.slice(0, Math.min(sharedLength(from, to), to.length - 1) + 1);

/** The steps an event of `viewId` may lead to: those that take turns with it or a step it sits in. */
export const targetableSteps = (chart: Pick<Chart, "states">, viewId: string) => {
  const source = viewStates(chart).find((each) => each.viewId === viewId);
  return source === undefined
    ? []
    : viewStates(chart).flatMap((each) => {
        const { unit } = unitOf(chart, each.viewId)!;
        return isReachable(chart, source.path, unit) && startsWith(source.path, unit.slice(0, -1))
          ? [each.viewId]
          : [];
      });
};

/** The events whoever works on the step may send besides DONE, its own and those of the steps it sits in. */
export const stepEvents = (
  { chart, events }: { readonly chart: Pick<Chart, "states">; readonly events: WorkflowEvents },
  viewId: string,
) => {
  const source = viewStates(chart).find((each) => each.viewId === viewId);
  if (source === undefined) return [];
  const taken = new Set(
    source.path.flatMap((_, index) => {
      const path = source.path.slice(0, source.path.length - index);
      return Object.keys(stateAt(chart, path)?.on ?? {}).filter(
        // A step is completed from its own page, not from a sub-step's.
        (event) => index === 0 || events[event]?.isCompletion !== true,
      );
    }),
  );
  return [...taken].flatMap((event) =>
    event === DONE || events[event] === undefined ? [] : [{ event, ...events[event] }],
  );
};

/** Whether DONE completes the state: it names DONE, or no completing event of its own. */
export const isCompletedByDone = (events: WorkflowEvents, state: Pick<State, "on">) =>
  state.on?.[DONE] !== undefined ||
  !Object.keys(state.on ?? {}).some((event) => events[event]?.isCompletion === true);

/** The event that completes the step: DONE, or the first of its own that does. */
export const completingEvent = (
  { chart, events }: { readonly chart: Pick<Chart, "states">; readonly events: WorkflowEvents },
  viewId: string,
) => {
  const { on } = stepBehavior(chart, viewId);
  return isCompletedByDone(events, { on })
    ? DONE
    : Object.keys(on).find((event) => events[event]?.isCompletion === true)!;
};

/** A state's transitions, each with the event it takes; null for one the chart takes by itself. */
const handlersOf = (state: State): ReadonlyArray<readonly [string | null, Transition]> => [
  ...Object.entries(state.on ?? {}).flatMap(([event, transitions]) =>
    transitionsOf(transitions).map((transition) => [event, transition] as const),
  ),
  ...[state.always, state.onDone, ...Object.values(state.after ?? {})]
    .flatMap(transitionsOf)
    .map((transition) => [null, transition] as const),
];

/**
 * Why a chart can't run as the workflow of these views, the first reason found; null when it can.
 * What a workflow's host can't serve is refused here: a chart that ends with its own output, runs
 * programs other than its steps' automations, or has two of the workflow's steps open at once.
 */
export const findWorkflowProblem = (
  chart: Chart,
  events: WorkflowEvents,
  viewIds: ReadonlyArray<string>,
): string | null => {
  const states = viewStates(chart);
  if (viewIds.length === 0 && states.length === 0) return null;
  const [problem] = findProblems(chart);
  if (problem !== undefined) return `${problem.path}: ${problem.problem}`;
  const shown = states.map(({ viewId }) => viewId);
  for (const id of shown)
    if (!viewIds.includes(id)) return `A state shows the view ${id}, which doesn't exist.`;
  if (new Set(shown).size !== shown.length) return "Two states show the same view.";
  for (const id of viewIds) if (!shown.includes(id)) return `No state shows the view ${id}.`;
  const { states: _states, initial, data: _data, ...rest } = chart;
  if (Object.keys(rest).length > 0)
    return `A workflow's chart has only states, an initial state and data, not ${Object.keys(rest).join(", ")}.`;
  if (initial !== Object.keys(chart.states)[0] || chart.states[initial!]?.view === undefined)
    return "A workflow starts in its first state, which shows a view.";
  for (const event of Object.keys(events))
    if (isReservedEvent(event) || event.includes("."))
      return `${event} can't be a workflow's event.`;
  const check = (path: Path, state: State, isInView: boolean): string | null => {
    const at = path.join(".");
    if (state.invoke !== undefined) return `${at}: a step's automations start its programs.`;
    if (state.failure !== undefined) return `${at}: a workflow doesn't fail.`;
    if (isParallel(state) && state.view === undefined && !isInView)
      return `${at}: steps run side by side within a step.`;
    if (state.view === undefined && Object.keys(state.on ?? {}).length > 0 && !isInView)
      return `${at}: only steps take events.`;
    const actions = [
      ...(state.entry ?? []),
      ...(state.exit ?? []),
      ...handlersOf(state).flatMap(([, transition]) => transition.actions ?? []),
    ];
    for (const action of actions) {
      if (action.type !== "assign") return `${at}: a workflow's chart only assigns data.`;
      if (HOST_DATA.has(action.path[0] ?? "") || action.path[0]?.startsWith("c_"))
        return `${at}: the workflow's host keeps ${action.path[0]}.`;
    }
    for (const [event, transition] of handlersOf(state)) {
      const targets = targetsOf(transition);
      if (event !== null && event !== DONE && events[event] === undefined)
        return `${at}: the workflow doesn't name the event ${event}.`;
      const isCompleting =
        event === DONE || (event !== null && events[event]?.isCompletion === true);
      if (isCompleting && (state.view === undefined || targets.length === 0))
        return `${at}: ${event} completes a step, so it leads from one to another.`;
      if (targets.length > 1) return `${at}: an event leads to one step.`;
      for (const target of targets) {
        const to = resolveRef(chart, path, target)!;
        if (!isReachable(chart, path, to)) return `${at}: ${to.join(".")} can't follow it.`;
      }
    }
    for (const [key, child] of entriesOf(state.states)) {
      const found = check([...path, key], child, isInView || state.view !== undefined);
      if (found !== null) return found;
    }
    return null;
  };
  for (const [key, state] of Object.entries(chart.states)) {
    const found = check([key], state, false);
    if (found !== null) return found;
  }
  return null;
};

// ---------------------------------------------------------------------------------------------
// Editing: each answers the chart with one thing changed, its references kept to what they named.

/** The chart with every reference moved as `move` says; a transition whose target is gone goes too. */
const moveRefs = (chart: Chart, move: (path: Path) => Path | null): Chart => {
  const moved = (path: Path, ref: string) => {
    const named = resolveRef(chart, path, ref);
    const next = named === null ? null : move(named);
    return next === null ? null : refOfPath(next);
  };
  const guardOf = (path: Path, guard: Guard): Guard | null => {
    if ("in" in guard) {
      const state = moved(path, guard.in);
      return state === null ? null : { in: state };
    }
    if ("not" in guard) {
      const inner = guardOf(path, guard.not);
      return inner === null ? null : { not: inner };
    }
    const all = (guards: ReadonlyArray<Guard>) => {
      const next = guards.map((each) => guardOf(path, each));
      return next.some((each) => each === null) ? null : (next as ReadonlyArray<Guard>);
    };
    if ("and" in guard) {
      const and = all(guard.and);
      return and === null ? null : { and };
    }
    if ("or" in guard) {
      const or = all(guard.or);
      return or === null ? null : { or };
    }
    return guard;
  };
  const ofTransitions = (path: Path, transitions: Transitions) =>
    transitionsOf(transitions).flatMap((transition): ReadonlyArray<Transition> => {
      const targets = targetsOf(transition).map((target) => moved(path, target));
      const guard = transition.guard === undefined ? undefined : guardOf(path, transition.guard);
      if (targets.some((target) => target === null) || guard === null) return [];
      return [
        {
          ...transition,
          ...(targets.length === 0 ? {} : { target: targets[0]! }),
          ...(guard === undefined ? {} : { guard }),
        },
      ];
    });
  const ofRecord = (path: Path, record: State["on"]) =>
    record === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(record).flatMap(([key, transitions]) => {
            const kept = ofTransitions(path, transitions);
            return kept.length === 0 ? [] : [[key, kept.length === 1 ? kept[0]! : kept]];
          }),
        );
  const ofState = (path: Path, state: State): State => {
    const on = ofRecord(path, state.on);
    const after = ofRecord(path, state.after);
    // A decision names its own two ways by key, which never move.
    const always =
      state.always === undefined || path.at(-1) === DECIDING
        ? state.always
        : ofTransitions(path, state.always);
    const { on: _on, after: _after, always: _always, ...rest } = state;
    return {
      ...rest,
      ...(on === undefined || Object.keys(on).length === 0 ? {} : { on }),
      ...(after === undefined || Object.keys(after).length === 0 ? {} : { after }),
      ...(always === undefined ? {} : { always }),
      ...(state.onDone === undefined ? {} : { onDone: ofTransitions(path, state.onDone) }),
      ...(state.states === undefined
        ? {}
        : {
            states: Object.fromEntries(
              Object.entries(state.states).map(([key, child]) => [
                key,
                ofState([...path, key], child),
              ]),
            ),
          }),
    };
  };
  return {
    ...chart,
    states: Object.fromEntries(
      Object.entries(chart.states).map(([key, state]) => [key, ofState([key], state)]),
    ),
  };
};

type Siblings = ReadonlyArray<readonly [string, State]>;

/** The chart with the states in the one at `container` changed; the first one always starts. */
const changeStates = (
  chart: Chart,
  container: Path,
  change: (siblings: Siblings) => Siblings,
): Chart => {
  const place = <S extends Pick<State, "states" | "initial" | "type">>(holder: S): S => {
    const siblings = change(entriesOf(holder.states));
    const { states: _states, initial: _initial, type: _type, ...rest } = holder;
    if (siblings.length === 0)
      return (container.length === 0 ? { ...rest, states: {} } : rest) as unknown as S;
    const type = holder.type ?? (holder.states === undefined ? "parallel" : undefined);
    return {
      ...rest,
      ...(type === "parallel" ? { type } : { initial: siblings[0]![0] }),
      states: Object.fromEntries(siblings),
    } as unknown as S;
  };
  const within = (states: States, path: Path): States => {
    const [key, ...rest] = path;
    const state = states[key!]!;
    return {
      ...states,
      [key!]: rest.length === 0 ? place(state) : { ...state, states: within(state.states!, rest) },
    };
  };
  return container.length === 0
    ? place(chart)
    : { ...chart, states: within(chart.states, container) };
};

const holdsView = ([, state]: readonly [string, State]) =>
  state.view !== undefined || conditionOf(state) !== null;

/** Places a state among the steps of its container, before any state that ends them. */
const insertAt = (siblings: Siblings, index: number, entry: readonly [string, State]) => {
  const steps = siblings.flatMap((each, at) => (holdsView(each) ? [at] : []));
  if (index > steps.length) return null;
  return siblings.toSpliced(steps[index] ?? (steps.at(-1) ?? -1) + 1, 0, entry);
};

export const addStep = (
  chart: Chart,
  parentId: string | null,
  index: number,
  viewId: string,
): Chart | null => {
  const container = parentId === null ? [] : unitOf(chart, parentId)?.path;
  if (container === undefined) return null;
  const siblings = entriesOf(
    container.length === 0 ? chart.states : stateAt(chart, container)?.states,
  );
  const placed = insertAt(siblings, index, [viewKey(viewId), { view: viewId }]);
  return placed === null || siblings.some(([key]) => key === viewKey(viewId))
    ? null
    : changeStates(chart, container, () => placed);
};

export const removeStep = (chart: Chart, viewId: string): Chart | null => {
  const found = unitOf(chart, viewId);
  if (found === null) return null;
  const kept = moveRefs(chart, (path) => (startsWith(path, found.unit) ? null : path));
  return changeStates(kept, found.unit.slice(0, -1), (siblings) =>
    siblings.filter(([key]) => key !== found.unit.at(-1)),
  );
};

export const moveStep = (chart: Chart, viewId: string, index: number): Chart | null => {
  const found = unitOf(chart, viewId);
  if (found === null) return null;
  const container = found.unit.slice(0, -1);
  const siblings = entriesOf(
    container.length === 0 ? chart.states : stateAt(chart, container)?.states,
  );
  const entry = siblings.find(([key]) => key === found.unit.at(-1))!;
  const placed = insertAt(
    siblings.filter((each) => each !== entry),
    index,
    entry,
  );
  return placed === null ? null : changeStates(chart, container, () => placed);
};

const changeState = (chart: Chart, path: Path, change: (state: State) => State): Chart =>
  changeStates(chart, path.slice(0, -1), (siblings) =>
    siblings.map(([key, state]) => [key, key === path.at(-1) ? change(state) : state]),
  );

/** Sets what the step's own events do; none, and DONE leads to the step after it. */
export const setStepEvents = (
  chart: Chart,
  viewId: string,
  on: NonNullable<State["on"]>,
): Chart | null => {
  const found = unitOf(chart, viewId);
  if (found === null) return null;
  return changeState(chart, found.path, ({ on: _on, ...state }) =>
    Object.keys(on).length === 0 ? state : { ...state, on },
  );
};

/** Sets when the step is entered; null, and it always is. */
export const setStepCondition = (
  chart: Chart,
  viewId: string,
  when: Guard | null,
): Chart | null => {
  const found = unitOf(chart, viewId);
  if (found === null) return null;
  const { unit, state } = found;
  const moved = moveRefs(chart, (path) => {
    if (!startsWith(path, unit) || isSamePath(path, unit)) return path;
    const inner = path.slice(unit.length);
    if (found.when === null) return when === null ? path : [...unit, ENTERED, ...inner];
    if (when !== null) return path;
    return inner[0] === ENTERED ? [...unit, ...inner.slice(1)] : unit;
  });
  const current = stateAt(moved, found.path) ?? state;
  return changeState(moved, unit, () => (when === null ? current : conditional(current, when)));
};

/** Sets whether the step's sub-steps run one after another or side by side. */
export const setSubStepOrder = (
  chart: Chart,
  viewId: string,
  isSequence: boolean,
): Chart | null => {
  const found = unitOf(chart, viewId);
  if (found === null || found.state.states === undefined) return null;
  return changeState(chart, found.path, ({ type: _type, initial: _initial, ...state }) =>
    isSequence
      ? { ...state, initial: Object.keys(state.states!)[0]! }
      : { ...state, type: "parallel" },
  );
};

/** The chart of steps that follow one another, each one's sub-steps side by side. */
export const linearChart = <S extends { readonly id: string; readonly subSteps: ReadonlyArray<S> }>(
  steps: ReadonlyArray<S>,
): Chart => {
  const statesOf = (siblings: ReadonlyArray<S>): States =>
    Object.fromEntries(
      siblings.map((step) => [
        viewKey(step.id),
        {
          view: step.id,
          ...(step.subSteps.length === 0
            ? {}
            : { type: "parallel" as const, states: statesOf(step.subSteps) }),
        },
      ]),
    );
  return {
    ...(steps[0] === undefined ? {} : { initial: viewKey(steps[0].id) }),
    states: statesOf(steps),
  };
};
