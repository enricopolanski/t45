import type { Statechart, TransitionEdge } from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";

import { indexStatePaths } from "../model/readBlueprint.ts";

/** Which actor an event is about: the programs that lead to it from the root actor. */
export type ActorPath = string;
export const rootActor: ActorPath = "";
export const getChildActor = (actor: ActorPath, program: string) =>
  actor === rootActor ? program : `${actor}/${program}`;

export type ProgramStatus = "running" | "succeeded" | "failed" | "interrupted";

/** Something an actor did. States are named by their path, as in a blueprint. */
export type TraceEvent = { readonly actor: ActorPath } & (
  | { readonly type: "started"; readonly state: string; readonly value: unknown }
  | {
      readonly type: "moved";
      readonly from: string;
      readonly tag: string;
      readonly to: string;
      readonly payload: unknown;
      readonly value: unknown;
      readonly starts?: string;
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
  | {
      readonly type: "programEnded";
      readonly program: string;
      readonly status: Exclude<ProgramStatus, "running">;
      /** The actor has already started a program since, maybe this one again. */
      readonly isReplaced: boolean;
      readonly error?: string;
    }
);

type ProgramArgs = { readonly input: unknown };
type ProgramEffect = (args: ProgramArgs) => Effect.Effect<unknown>;

export const describeError = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The first event of an actor, which the engine starts without a message. */
export function describeStart(
  { definition }: Statechart,
  value: unknown,
  actor: ActorPath = rootActor,
): TraceEvent {
  const { state, initial } = definition;
  const path = indexStatePaths(state).get(initial) ?? initial.definition.id;
  return { type: "started", actor, state: path, value };
}

/**
 * The same implementation, reporting what it does. The engine calls `reduce` once per message an
 * actor takes, with the edge it followed, so wrapping it is enough to follow a running actor.
 */
export function traceChart(
  chart: Statechart,
  record: (event: TraceEvent) => void,
  actor: ActorPath = rootActor,
): Statechart {
  const { definition } = chart;
  const paths = indexStatePaths(definition.state);
  const getPath = (state: unknown) => paths.get(state) ?? definition.state.definition.id;
  const messages = new Set<string>(definition.messages.messages.map(({ type }) => type));
  const programs = chart.programs as Readonly<Record<string, ProgramEffect | Statechart>>;

  let running: TransitionEdge["triggers"];
  let startCount = 0;

  const traceProgram =
    (program: string, run: ProgramEffect): ProgramEffect =>
    (args) => {
      const start = startCount;
      return run(args).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            const status = Exit.isSuccess(exit)
              ? "succeeded"
              : Cause.hasInterruptsOnly(exit.cause)
                ? "interrupted"
                : "failed";
            record({
              type: "programEnded",
              actor,
              program,
              status,
              isReplaced: start !== startCount,
              ...(Exit.isFailure(exit) &&
                status === "failed" && { error: describeError(Cause.squash(exit.cause)) }),
            });
          }),
        ),
      );
    };

  return {
    ...chart,
    ...(chart.programs && {
      programs: Object.fromEntries(
        Object.entries(programs).map(([program, run]) => [
          program,
          typeof run === "function"
            ? traceProgram(program, run)
            : traceChart(run, record, getChildActor(actor, program)),
        ]),
      ),
    }),
    reduce(state, tag, payload) {
      const result = chart.reduce(state, tag, payload);
      if (!result) {
        record({
          type: "ignored",
          actor,
          tag,
          payload,
          ...(running?.forward?.includes(tag) && { forwardedTo: running.definition.id }),
        });
        return result;
      }
      const { rule, next } = result;
      const starts = rule.triggers?.definition.id;
      if (starts !== undefined) startCount++;
      const isUpdate = rule.from === rule.to && starts === undefined && messages.has(tag);
      if (!isUpdate) running = rule.triggers;
      record({
        type: "moved",
        actor,
        from: getPath(rule.from),
        tag,
        to: getPath(rule.to),
        payload,
        value: next,
        ...(starts !== undefined && { starts }),
        isUpdate,
      });
      const child = starts === undefined ? undefined : programs[starts];
      if (starts !== undefined && typeof child === "object") {
        record(
          describeStart(child, child.definition.initial.make({}), getChildActor(actor, starts)),
        );
      }
      return result;
    },
  };
}

export type ActorView = {
  readonly state: string;
  readonly value: unknown;
  /** When the actor entered its state, which is when its timers started. */
  readonly enteredAt: number;
  readonly lastMove?: { readonly from: string; readonly tag: string; readonly to: string };
  readonly program?: { readonly name: string; readonly status: ProgramStatus };
};

/** One step of a run: what happened, and how every actor stood right after. */
export type Frame = {
  readonly number: number;
  readonly at: number;
  readonly event: TraceEvent;
  readonly actors: Readonly<Record<ActorPath, ActorView>>;
};

function applyEvent(view: ActorView | undefined, event: TraceEvent, at: number) {
  if (event.type === "started") return { state: event.state, value: event.value, enteredAt: at };
  if (!view) return undefined;
  switch (event.type) {
    case "ignored":
      return view;
    case "programEnded":
      // An interruption is reported after the actor has already moved on.
      return view.program?.name === event.program && !event.isReplaced
        ? { ...view, program: { name: event.program, status: event.status } }
        : view;
    case "moved": {
      const { from, tag, to, value, starts, isUpdate } = event;
      const { program } = view;
      return {
        state: to,
        value,
        enteredAt: isUpdate ? view.enteredAt : at,
        lastMove: { from, tag, to },
        ...(starts !== undefined
          ? { program: { name: starts, status: "running" as const } }
          : isUpdate && program && { program }),
      };
    }
  }
}

export function appendFrame(frames: readonly Frame[], event: TraceEvent, at: number) {
  const { number = -1, actors = {} } = frames.at(-1) ?? {};
  const view = applyEvent(actors[event.actor], event, at);
  return [
    ...frames,
    { number: number + 1, at, event, actors: view ? { ...actors, [event.actor]: view } : actors },
  ] satisfies readonly Frame[];
}
