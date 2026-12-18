import { createActor } from "@t45/execution-engine/adapter";
import { isAtEnd, type Statechart } from "@t45/execution-engine/core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { Blueprint } from "../model/blueprint.ts";
import { compileBlueprint } from "../model/compileBlueprint.ts";
import { describeError, describeStart, traceChart, type TraceEvent } from "./trace.ts";

export type RunOptions = {
  readonly initial: Readonly<Record<string, unknown>>;
  readonly services?: Context.Context<never> | undefined;
  readonly onEvent: (event: TraceEvent) => void;
  /** The actor finished, was stopped, or crashed with this error. */
  readonly onEnd: (error: string | undefined) => void;
};

export type ActorRun = {
  /** Resolves to what's wrong with the payload, if anything. */
  readonly send: (tag: string, payload: unknown) => Promise<string | undefined>;
  readonly stop: () => void;
};

type Send = Readonly<Record<string, (payload: unknown) => Effect.Effect<void>>>;

/** Runs an implementation with the engine's own adapter and reports everything it does. */
export function startRun(chart: Statechart, options: RunOptions): ActorRun {
  const { definition } = chart;
  let send: Send = {};
  const run = Effect.gen(function* () {
    const initial = definition.initial.make(options.initial);
    options.onEvent(describeStart(chart, initial));
    const actor = yield* createActor(traceChart(chart, options.onEvent), {
      initial: initial as never,
    });
    send = actor.send as Send;
    const programs = definition.transitions.flatMap(({ triggers }) => triggers ?? []);
    const end = yield* actor.changes.pipe(
      Stream.filter((state) => isAtEnd(definition, state, programs)),
      Stream.runHead,
    );
    if (Option.isSome(end)) return;
    // Nothing but a crash stops an actor before that, and only the actor knows why.
    return yield* actor
      .waitFor(...([] as unknown as [never]))
      .pipe(Effect.catch(({ snapshot }) => Effect.die(snapshot.error)));
  }).pipe(Effect.scoped, Effect.provideContext(options.services ?? Context.empty()));

  const stop = Effect.runCallback(run as Effect.Effect<void>, {
    onExit: (exit) =>
      options.onEnd(
        Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)
          ? undefined
          : describeError(Cause.squash(exit.cause)),
      ),
  });
  return {
    stop: () => stop(),
    send: async (tag, payload) => {
      const deliver = send[tag];
      if (!deliver) return `The actor doesn't take ${tag}.`;
      const exit = await Effect.runPromiseExit(deliver(payload));
      return Exit.isSuccess(exit) ? undefined : describeError(Cause.squash(exit.cause));
    },
  };
}

/** A program of a drafted chart has no code yet, so whoever watches the run plays its part. */
export type ProgramControls = {
  readonly program: string;
  readonly end: () => void;
  readonly fail: (message: string) => void;
  readonly emit: (tag: string, payload: unknown) => void;
};

export function compileDraft(
  blueprint: Blueprint,
  setControls: (run: number, controls: ProgramControls | undefined) => void,
  /** Whoever watches the run also answers the questions that have no code yet. */
  getAnswer: (question: string) => string | undefined,
) {
  // The same program can run in several regions at once.
  let runs = 0;
  return compileBlueprint(
    blueprint,
    (program) =>
      ({ emit }: { emit?: Send }) => {
        const run = ++runs;
        return Effect.callback<void, string>((resume) => {
          setControls(run, {
            program,
            end: () => resume(Effect.void),
            fail: (message) => resume(Effect.fail(message)),
            emit: (tag, payload) => {
              const publish = emit?.[tag];
              if (publish) Effect.runFork(publish(payload));
            },
          });
        }).pipe(Effect.ensuring(Effect.sync(() => setControls(run, undefined))));
      },
    getAnswer,
  );
}
