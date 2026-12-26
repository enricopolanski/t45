// @effect-diagnostics anyUnknownInErrorContext:off - What a program fails with is its own.
/** Runs a chart, its timers and its programs in this process, for as long as the scope lives. */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import {
  type ActorState,
  Cancelled,
  type Code,
  createActorHandle,
  Ended,
  Failed,
  type ProgramEvent,
  type Reply,
  type SendOptions,
  type State,
  type Statechart,
  stopTag,
} from "./core.ts";
import { errorText } from "./guest.ts";
import { makeHost } from "./host.ts";
import { makeMemoryStorage } from "./memory.ts";
import type { Programs, Report } from "./programs.ts";
import { encodeJson } from "./saved.ts";
import { checkDeclared } from "./step.ts";

type Requirements<Implementation> = Implementation extends (args: never) => infer Result
  ? Effect.Services<Result>
  : Implementation extends { readonly run: infer Run }
    ? Requirements<Run>
    : Implementation extends { readonly programs: infer Bindings }
      ? Requirements<Bindings[keyof Bindings]>
      : never;

type LocalRun = {
  fiber?: Fiber.Fiber<unknown>;
  readonly inbox: Queue.Queue<Parameters<Programs["send"]>[1]>;
};

/** Runs programs in this process. */
const makeLocalPrograms = Effect.fnUntraced(function* <R>(report: Report) {
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<R>();
  const runs = new Map<string, LocalRun>();
  const programs: Programs = {
    start: ({ id, version, definition: { id: program, outgoing }, implementation, input }) =>
      Effect.gen(function* () {
        const inbox = yield* Queue.unbounded<Parameters<Programs["send"]>[1]>();
        const own: LocalRun = { inbox };
        runs.set(id, own);
        let said = 0;
        let after: string | undefined;
        const receive = Effect.map(Queue.take(inbox), ({ id, ...message }) => {
          after = id;
          return message;
        });
        const say = (tag: string, payload: Schema.Json) =>
          report(id, {
            id: `${id}/${++said}`,
            version,
            tag,
            payload,
            hasStopped: false,
            ...(after !== undefined && { after }),
          });
        const emit =
          outgoing &&
          Object.fromEntries(
            outgoing.messages.map(({ type, payload: schema }) => [
              type,
              (payload: unknown) =>
                Effect.suspend(() => {
                  checkDeclared(outgoing, { tag: type, payload }, "program");
                  return say(type, encodeJson(schema, payload));
                }),
            ]),
          );
        const run = (
          typeof implementation === "function"
            ? implementation
            : (implementation as Code | undefined)?.run
        ) as
          | ((args: {
              readonly input: unknown;
              readonly receive: Effect.Effect<ProgramEvent>;
              readonly emit: typeof emit;
            }) => Effect.Effect<unknown, unknown, R>)
          | undefined;
        const stopped = (state: State, stop: object) =>
          Effect.suspend(() => {
            // The host stopped it, so nobody asks how it stopped.
            if (runs.get(id) !== own) return Effect.void;
            runs.delete(id);
            return report(id, {
              id: `${id}/stopped`,
              version,
              tag: stopTag(program, state),
              payload: encodeJson(state, stop),
              hasStopped: true,
            });
          });
        const work = Effect.suspend(() =>
          run
            ? run({ input, receive, emit })
            : Effect.die(`Missing implementation for program "${program}".`),
        ).pipe(
          Effect.matchCauseEffect({
            onSuccess: () => stopped(Ended, new Ended()),
            onFailure: (cause) =>
              Cause.hasInterruptsOnly(cause)
                ? stopped(Cancelled, new Cancelled())
                : stopped(Failed, new Failed({ error: errorText(Cause.squash(cause)) })),
          }),
          Effect.provideContext(context),
        );
        own.fiber = yield* Effect.forkIn(work, scope);
      }),
    send: (run, message) =>
      Effect.sync(() => {
        const own = runs.get(run);
        if (own) Queue.offerUnsafe(own.inbox, message);
      }),
    stop: (run) =>
      Effect.suspend(() => {
        const fiber = runs.get(run)?.fiber;
        runs.delete(run);
        // Not awaited: the program may be the one reporting what stops it.
        return fiber ? Effect.asVoid(Effect.forkIn(Fiber.interrupt(fiber), scope)) : Effect.void;
      }),
  };
  return programs;
});

const id = "actor";
const ownVersion = "in-process";

const startActor = Effect.fnUntraced(function* <R>(
  chart: Statechart,
  state: unknown,
  input: unknown,
) {
  const services = yield* Effect.context<R>();
  const host = yield* makeHost({
    storage: makeMemoryStorage(),
    programs: (report) => Effect.provideContext(makeLocalPrograms<R>(report), services),
    resolve: () => Effect.succeed(chart),
  });
  yield* host.start({
    id,
    chart: chart.definition.id,
    version: ownVersion,
    ...(state !== undefined && { state: { version: ownVersion, value: state } }),
    input,
  });
  yield* Effect.forkScoped(host.watchTimers, { startImmediately: true });
  return host;
});

type ActorOptions<Chart extends Statechart> = {
  readonly initial?: ActorState<Chart["definition"]["state"]>;
};

export function createActor<const Chart extends Statechart>(
  implementation: Chart,
  ...[options]: Chart["definition"] extends { readonly input: infer Input extends Schema.Top }
    ? [options: ActorOptions<Chart> & { readonly input: Input["Type"] }]
    : [options?: ActorOptions<Chart> & { readonly input?: never }]
) {
  type Current = ActorState<Chart["definition"]["state"]>;
  const messages = implementation.definition.messages as Chart["definition"]["messages"];
  return Effect.gen(function* () {
    const host = yield* startActor<Requirements<Chart>>(
      implementation,
      options?.initial,
      options?.input,
    );
    const payloads = new Map(messages.messages.map(({ type, payload }) => [type, payload]));
    let sent = 0;
    return createActorHandle(
      messages,
      {
        state: host.state(id) as Effect.Effect<Current>,
        states: host.states(id) as Stream.Stream<Current>,
      },
      (tag, payload, options?: SendOptions) =>
        Effect.suspend(() =>
          host.send({
            actor: id,
            id: options?.id ?? `send-${++sent}`,
            version: options?.version ?? ownVersion,
            tag,
            payload: encodeJson(payloads.get(tag)!, payload),
          }),
        ) as Effect.Effect<Reply<Current>>,
    );
  });
}
