import { createActor } from "@t45/execution-engine/adapter";
import type { Statechart } from "@t45/execution-engine/core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
    // `changes` ends the same way for a crash, so ask the actor how it ended.
    yield* Stream.runDrain(actor.changes);
    yield* actor
      .waitFor(...([] as unknown as [never]))
      .pipe(
        Effect.catch(({ snapshot }) =>
          snapshot.status === "error" ? Effect.die(snapshot.error) : Effect.void,
        ),
      );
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

class ProgramFailure extends Data.TaggedError("ProgramFailure")<{ readonly message: string }> {}

/** A program of a drafted chart has no code yet, so whoever watches the run plays its part. */
export type ProgramControls = {
  readonly complete: (outcome: string, fields: object) => void;
  readonly fail: (message: string) => void;
  readonly emit: (tag: string, payload: unknown) => void;
};

export function compileDraft(
  blueprint: Blueprint,
  setControls: (program: string, controls: ProgramControls | undefined) => void,
) {
  return compileBlueprint(
    blueprint,
    (program, makeOutcome) =>
      ({ emit }: { emit?: Send }) =>
        Effect.callback<unknown, ProgramFailure>((resume) => {
          setControls(program, {
            complete: (outcome, fields) => resume(Effect.sync(() => makeOutcome(outcome, fields))),
            fail: (message) => resume(Effect.fail(new ProgramFailure({ message }))),
            emit: (tag, payload) => {
              const publish = emit?.[tag];
              if (publish) Effect.runFork(publish(payload));
            },
          });
        }).pipe(Effect.ensuring(Effect.sync(() => setControls(program, undefined)))),
  );
}
