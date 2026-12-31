/** The server's side of each run on the runner: to the host, the program works here. */
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import { isNotUndefined } from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { Cancelled, type Code, Ended, Failed, Lost, type State, stopTag } from "./core.ts";
import type { Programs, Report, StartedRun } from "./programs.ts";
import { type AlreadyStarted, NotRunning, type RunEvent } from "./protocol.ts";
import { encodeJson } from "./saved.ts";

export interface RunnerClient<Settings, Update, E> {
  readonly runProgram: (request: {
    readonly runId: string;
    readonly code: string;
    readonly input: Schema.Json;
    readonly capabilities: readonly { readonly id: string; readonly settings: Settings | null }[];
  }) => Stream.Stream<RunEvent | Update, AlreadyStarted | E>;
  readonly sendToProgram: (message: {
    readonly runId: string;
    readonly messageId: string;
    readonly tag: string;
    readonly payload: Schema.Json;
  }) => Effect.Effect<void, NotRunning | E>;
  readonly stopProgram: (run: { readonly runId: string }) => Effect.Effect<void, E>;
}

type Stop = { readonly state: State; readonly value: object };
const failed = (error: string): Stop => ({ state: Failed, value: new Failed({ error }) });
const lost = (reason?: string): Stop => ({
  state: Lost,
  value: new Lost(reason === undefined ? {} : { reason }),
});
/** Of a defect of the server's own, whose text isn't for people. */
const BROKEN = "the run stopped unexpectedly. The server log has the details.";

type Message = Parameters<Programs["send"]>[1];
type Relay = { readonly outbox: Queue.Queue<Message>; fiber?: Fiber.Fiber<unknown> };

const isNotRunning = Schema.is(NotRunning);
const growingPauses = Schedule.min([
  Schedule.exponential("100 millis"),
  Schedule.spaced("5 seconds"),
]);

export const makeRelays =
  <Settings, Update extends { readonly _tag: "Update" }, E>({
    runner,
    codeOf,
    settingsOf,
    onUpdate,
  }: {
    readonly runner: RunnerClient<Settings, Update, E>;
    /** The bundle of a program's implementation. */
    readonly codeOf: (implementation: unknown) => string | undefined;
    /** Made when the run starts. Its failure is the run's failure, said to people. */
    readonly settingsOf: (run: StartedRun) => Effect.Effect<ReadonlyMap<string, Settings>, string>;
    readonly onUpdate: (run: StartedRun, update: Update) => Effect.Effect<void>;
  }) =>
  (report: Report): Effect.Effect<Programs, never, Scope.Scope> =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const relays = new Map<string, Relay>();

      /** Not awaited, and only logged: closing the run's stream ends it as well. */
      const stopOnRunner = (runId: string) =>
        runner.stopProgram({ runId }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Stopping a program on the runner failed", { runId, cause }),
          ),
          Effect.forkIn(scope),
        );

      const passOn = ({ id: runId, definition }: StartedRun, { id, tag, payload }: Message) =>
        Effect.suspend(() => {
          const schema = definition.incoming?.messages.find(({ type }) => type === tag)?.payload;
          const message = {
            runId,
            messageId: id,
            tag,
            payload: encodeJson(schema ?? Schema.Never, payload),
          };
          return runner.sendToProgram(message).pipe(
            // Its stop is on its way.
            Effect.catchIf(isNotRunning, () => Effect.void),
            Effect.tapCause((cause) =>
              Effect.logWarning("Passing a message to a program failed", { runId, tag, cause }),
            ),
            // The Cloudflare runner has no typed error for a connection it lost on its side.
            Effect.sandbox,
            Effect.retry(growingPauses),
          );
        }).pipe(Effect.orDie);

      /** Until the program stopped, as far as the server can tell. */
      const work = Effect.fnUntraced(function* (run: StartedRun, outbox: Relay["outbox"]) {
        const { id: runId, version, definition, implementation } = run;
        const code = codeOf(implementation);
        if (code === undefined) return failed("This program has no code to send.");
        const settings = yield* settingsOf(run);
        const isKnownToRunner = yield* Latch.make();
        let said = 0;

        const handle = (event: RunEvent | Update): Effect.Effect<Stop | undefined> => {
          switch (event._tag) {
            case "Heartbeat":
              return Effect.undefined;
            case "Update":
              return Effect.as(onUpdate(run, event as Update), undefined);
            case "Message":
              return report(runId, {
                id: `${runId}/${++said}`,
                version,
                tag: event.tag,
                payload: event.payload,
                hasStopped: false,
                ...(event.after !== null && { after: event.after }),
              }).pipe(Effect.uninterruptible, Effect.as(undefined));
            case "Ended":
              return Effect.succeed({ state: Ended, value: new Ended() });
            case "Failed":
              return Effect.succeed(failed(event.error));
            case "Cancelled":
              return Effect.succeed({ state: Cancelled, value: new Cancelled() });
            case "Lost":
              return Effect.succeed(lost(event.reason));
          }
        };

        const stop = yield* Effect.raceFirst(
          runner
            .runProgram({
              runId,
              code,
              input: definition.input ? encodeJson(definition.input, run.input) : null,
              capabilities: (implementation as Code).capabilities.map(({ key }) => ({
                id: key,
                settings: settings.get(key) ?? null,
              })),
            })
            .pipe(
              // The runner sends a heartbeat every 15 seconds.
              Stream.timeout("45 seconds"),
              Stream.catchCause((cause) =>
                Stream.fromEffectDrain(
                  Effect.logWarning("The connection to a program broke", { runId, cause }),
                ),
              ),
              Stream.tap(() => isKnownToRunner.open),
              Stream.mapEffect(handle),
              Stream.filter(isNotUndefined),
              Stream.runHead,
            ),
          isKnownToRunner.await.pipe(
            Effect.andThen(
              Effect.forever(Effect.flatMap(Queue.take(outbox), (message) => passOn(run, message))),
            ),
          ),
        );
        const last = Option.getOrElse(stop, () => lost());
        // Nothing may work on for a chart that hears its program is lost.
        if (last.state === Lost) yield* stopOnRunner(runId);
        return last;
      });

      const reportStop = ({ id, version, definition }: StartedRun, { state, value }: Stop) =>
        Effect.suspend(() =>
          report(id, {
            id: `${id}/stopped`,
            version,
            tag: stopTag(definition.id, state),
            payload: encodeJson(state, value),
            hasStopped: true,
          }),
        ).pipe(
          Effect.tapCause((cause) =>
            Effect.logError("Saving how a program stopped failed", { run: id, cause }),
          ),
          // Until it's saved: otherwise the chart waits for a program that is over.
          Effect.sandbox,
          Effect.retry(growingPauses),
          Effect.orDie,
        );

      return {
        start: (run) =>
          Effect.gen(function* () {
            const own: Relay = { outbox: yield* Queue.unbounded<Message>() };
            relays.set(run.id, own);
            // An interrupted relay reports nothing: the chart left the program, or the server stops.
            own.fiber = yield* work(run, own.outbox).pipe(
              Effect.catch((error) => Effect.succeed(failed(error))),
              Effect.catchCause((cause) =>
                Effect.logError("A run stopped because the server failed", {
                  run: run.id,
                  cause,
                }).pipe(Effect.andThen(stopOnRunner(run.id)), Effect.as(failed(BROKEN))),
              ),
              Effect.flatMap((stop) => reportStop(run, stop)),
              Effect.ensuring(
                Effect.sync(() => {
                  if (relays.get(run.id) === own) relays.delete(run.id);
                }),
              ),
              Effect.forkIn(scope),
            );
          }),
        send: (run, message) =>
          Effect.sync(() => {
            const own = relays.get(run);
            if (own) Queue.offerUnsafe(own.outbox, message);
          }),
        stop: (run) =>
          Effect.gen(function* () {
            const fiber = relays.get(run)?.fiber;
            relays.delete(run);
            // Not awaited: the relay may be reporting the message that led to this stop.
            if (fiber) yield* Effect.forkIn(Fiber.interrupt(fiber), scope);
            // Also of a run that an earlier process started.
            yield* stopOnRunner(run);
          }),
      };
    });
