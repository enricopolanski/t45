import {
  activeStates,
  initialActorState,
  type State,
  type Statechart,
  type TransitionEdge,
} from "@t45/execution-engine/core";

import { indexStatePaths } from "../model/readBlueprint.ts";

/** Which actor an event is about: the programs that lead to it from the root actor. */
export type ActorPath = string;
export const rootActor: ActorPath = "";
const getChildActor = (actor: ActorPath, program: string) =>
  actor === rootActor ? program : `${actor}/${program}`;

/** The values of the states an actor is in, by their path as in a blueprint. */
type Active = Readonly<Record<string, unknown>>;

/** Something an actor did. */
export type TraceEvent = { readonly actor: ActorPath } & (
  | { readonly type: "started"; readonly active: Active }
  | {
      readonly type: "moved";
      readonly from: string;
      readonly tag: string;
      readonly to: string;
      readonly payload: unknown;
      readonly active: Active;
      /** The programs the message started, by the path of their state. */
      readonly started: Readonly<Record<string, string>>;
      /** The program that stopped, when that's why the actor moved. */
      readonly stopped?: string;
      /** New data in the same state, which keeps its timers and its program going. */
      readonly isUpdate: boolean;
    }
  | {
      readonly type: "ignored";
      readonly tag: string;
      readonly payload: unknown;
      /** The running program that got the message instead. */
      readonly forwardedTo?: string;
    }
);

const isChart = (implementation: unknown): implementation is Statechart =>
  typeof implementation === "object" && implementation !== null && "reduce" in implementation;

export const describeError = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function readActive({ definition }: Statechart, current: unknown): Active {
  const paths = indexStatePaths(definition.state);
  return Object.fromEntries(
    [...activeStates(current)].map(({ state, value }) => [
      paths.get(state) ?? state.definition.id,
      value,
    ]),
  );
}

/** The first event of an actor, which the engine starts without a message. */
export const describeStart = (
  chart: Statechart,
  current: unknown,
  actor: ActorPath = rootActor,
): TraceEvent => ({ type: "started", actor, active: readActive(chart, current) });

/**
 * The same implementation, reporting what it does. The engine calls `reduce` once per message an
 * actor takes, with the edges it followed, so wrapping it is enough to follow a running actor.
 */
export function traceChart(
  chart: Statechart,
  record: (event: TraceEvent) => void,
  actor: ActorPath = rootActor,
): Statechart {
  const paths = indexStatePaths(chart.definition.state);
  const getPath = (state: State) => paths.get(state) ?? state.definition.id;
  const running = new Map<State, TransitionEdge["triggers"]>();

  return {
    ...chart,
    ...(chart.programs && {
      programs: Object.fromEntries(
        Object.entries(chart.programs).map(([program, implementation]) => [
          program,
          isChart(implementation)
            ? traceChart(implementation, record, getChildActor(actor, program))
            : implementation,
        ]),
      ),
    }),
    reduce(state, tag, payload, source) {
      const result = chart.reduce(state, tag, payload, source);
      if (!result) {
        // A timer that changes nothing isn't worth a step: the engine fires it, nobody sent it.
        if (source) return result;
        const receiver = [...activeStates(state)]
          .map(({ state }) => running.get(state))
          .find((program) => program?.forward?.includes(tag));
        record({
          type: "ignored",
          actor,
          tag,
          payload,
          ...(receiver && { forwardedTo: receiver.definition.id }),
        });
        return result;
      }
      const active = readActive(chart, result.next);
      const started = Object.fromEntries(
        result.steps.flatMap(({ rule: { to, triggers } }) =>
          triggers ? [[getPath(to), triggers.definition.id]] : [],
        ),
      );
      for (const { rule } of result.steps) {
        const starts = rule.triggers?.definition.id;
        const isUpdate = rule.from === rule.to && starts === undefined;
        if (!isUpdate || rule.when) running.set(rule.to, rule.triggers);
        record({
          type: "moved",
          actor,
          from: getPath(rule.from),
          tag: rule.tag,
          to: getPath(rule.to),
          payload,
          active,
          started,
          ...(rule.when && { stopped: rule.when.program }),
          isUpdate,
        });
        const child = starts === undefined ? undefined : chart.programs?.[starts];
        if (starts !== undefined && isChart(child)) {
          const initial = initialActorState(child.definition);
          record(describeStart(child, initial, getChildActor(actor, starts)));
        }
      }
      return result;
    },
  };
}

export type StateView = {
  readonly value: unknown;
  /** When the actor entered the state, which is when its timers started. */
  readonly enteredAt: number;
  /** The program running in it. */
  readonly program?: string;
};

export type ActorView = {
  /** The states the actor is in, outermost first: several when they are parallel. */
  readonly states: Readonly<Record<string, StateView>>;
  readonly lastMove?: { readonly from: string; readonly tag: string; readonly to: string };
};

/** One step of a run: what happened, and how every actor stood right after. */
export type Frame = {
  readonly number: number;
  readonly at: number;
  readonly event: TraceEvent;
  readonly actors: Readonly<Record<ActorPath, ActorView>>;
};

function applyEvent(
  view: ActorView | undefined,
  event: TraceEvent,
  at: number,
): ActorView | undefined {
  if (event.type === "ignored") return view;
  const isMove = event.type === "moved";
  const states = Object.entries(event.active).map(([path, value]): [string, StateView] => {
    const known = view?.states[path];
    const isEntered =
      !isMove || (!event.isUpdate && (path === event.to || path.startsWith(`${event.to}/`)));
    const program = isMove ? event.started[path] : undefined;
    if (!known || isEntered)
      return [path, { value, enteredAt: at, ...(program !== undefined && { program }) }];
    const { program: stopped, ...rest } = known;
    const hasStopped = isMove && path === event.to && event.stopped === stopped;
    return [path, { ...(hasStopped ? rest : known), value }];
  });
  return {
    states: Object.fromEntries(states),
    ...(isMove && { lastMove: { from: event.from, tag: event.tag, to: event.to } }),
  };
}

export function appendFrame(frames: readonly Frame[], event: TraceEvent, at: number) {
  const { number = -1, actors = {} } = frames.at(-1) ?? {};
  const view = applyEvent(actors[event.actor], event, at);
  return [
    ...frames,
    { number: number + 1, at, event, actors: view ? { ...actors, [event.actor]: view } : actors },
  ] satisfies readonly Frame[];
}
