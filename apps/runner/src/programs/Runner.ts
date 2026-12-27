// @effect-diagnostics anyUnknownInErrorContext:off - A tool's own schema types what it fails with.
import type { CapabilityAnswer, RunEvent, RunRequest } from "@t45/contracts/resources/Runner";
import { needsOf, type Tool } from "@t45/execution-engine/core";
import { errorText } from "@t45/execution-engine/guest";
import { AlreadyStarted, LineIn, LineOut, NotRunning } from "@t45/execution-engine/protocol";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { isNotUndefined } from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { CapabilityRun, Implementation } from "./Capabilities.ts";
import { MAX_LINE_LENGTH, type Place } from "./Place.ts";

const encodeLine = Schema.encodeEffect(Schema.fromJsonString(LineIn));
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(LineOut));
const jsonOf = (schema: Schema.Top) =>
  Schema.toCodecJson(schema) as unknown as Schema.Codec<unknown, Schema.Json>;

type Stop = Extract<RunEvent, { _tag: "Ended" | "Failed" | "Cancelled" | "Lost" }>;
const failed = (error: string): Stop => ({ _tag: "Failed", error });

/** How many calls of one program are worked on at once, and how many may be unanswered. */
const MAX_CALLS = 16;
const MAX_UNANSWERED = 1000;

type Implemented = Effect.Success<ReturnType<Implementation["make"]>>;

type Run = {
  readonly inbox: Queue.Queue<LineIn>;
  readonly received: Set<string>;
  /** What the server was asked and hasn't answered, by the call's id. */
  readonly asked: Map<string, Deferred.Deferred<CapabilityAnswer>>;
  readonly cancelled: Deferred.Deferred<Stop>;
  /** The place is gone. */
  readonly freed: Deferred.Deferred<void>;
};

/**
 * Runs programs: each in the first place that offers what its capabilities need, for as long as its
 * `runProgram` call lasts. It knows neither charts nor programs.
 */
export const makePrograms = ({
  places,
  implementations,
}: {
  /** Lightest first. */
  readonly places: readonly Place[];
  readonly implementations: readonly Implementation[];
}) =>
  Effect.sync(() => {
    /** Every id this runner was given; null once its run is over, or if it was stopped before it came. */
    const runs = new Map<string, Run | null>();

    /** Runs the code until it stopped or its place died. The caller's scope is the place's. */
    const work = Effect.fnUntraced(function* (
      { runId, code, input, capabilities }: RunRequest,
      { inbox, asked }: Run,
      publish: (event: RunEvent) => Effect.Effect<void>,
    ) {
      const listed = [];
      for (const { id, settings } of capabilities) {
        const implementation = implementations.find(({ capability }) => capability.key === id);
        if (implementation === undefined) return failed(`This runner has no capability "${id}".`);
        listed.push({ ...implementation, settings });
      }
      const needs = needsOf(listed.map(({ capability }) => capability));
      const place = places.find(({ offer }) => needs.every((need) => offer.includes(need)));
      if (place === undefined) return failed(`No place has ${needs.join(" and ")}.`);

      const { lines, write, machine } = yield* place.open({ runId });
      const scope = yield* Effect.scope;
      const decided = yield* Deferred.make<Stop>();
      const lose = (reason: string) =>
        Effect.andThen(Deferred.succeed(decided, { _tag: "Lost", reason }), Effect.never);
      const update: CapabilityRun["update"] = (update) => publish({ _tag: "Update", update });
      let calledServer = 0;
      const ask: CapabilityRun["ask"] = Effect.fnUntraced(function* (call) {
        const callId = String(++calledServer);
        const answer = yield* Deferred.make<CapabilityAnswer>();
        asked.set(callId, answer);
        yield* publish({ _tag: "Update", update: { _tag: "capabilityCall", callId, ...call } });
        return yield* Deferred.await(answer).pipe(
          Effect.ensuring(Effect.sync(() => asked.delete(callId))),
        );
      });
      const tools = new Map(
        yield* Effect.forEach(listed, ({ capability, settings, make }) =>
          Effect.map(
            make({ settings, machine, update, ask, lose }),
            (implemented) => [capability.key, { schemas: capability.tools, implemented }] as const,
          ),
        ),
      );
      const writeLine = (line: LineIn) =>
        encodeLine(line).pipe(Effect.orDie, Effect.flatMap(write));

      const answer = Effect.fnUntraced(function* (
        { id, input }: Extract<LineOut, { type: "call" }>,
        schema: Tool,
        tool: Implemented[string],
      ) {
        const decoded = yield* Schema.decodeEffect(jsonOf(schema.input))(input);
        const answer = yield* tool(decoded as never).pipe(
          Effect.matchEffect({
            onSuccess: (output) =>
              Effect.map(Schema.encodeEffect(jsonOf(schema.output))(output), (output) => ({
                output,
              })),
            onFailure: (error) =>
              Effect.map(Schema.encodeEffect(jsonOf(schema.error))(error), (error) => ({ error })),
          }),
        );
        yield* writeLine({ type: "result", id, answer });
      });

      const calls = yield* Semaphore.make(MAX_CALLS);
      let unanswered = 0;
      const handle = (text: string): Effect.Effect<Stop | undefined> => {
        if (text.length > MAX_LINE_LENGTH)
          return Effect.succeed(failed("The program sent more than 4 MiB at once."));
        const decoded = decodeLine(text);
        if (Option.isNone(decoded))
          return Effect.succeed(failed("The program wrote a line the runner can't read."));
        const line = decoded.value;
        switch (line.type) {
          case "message":
            return publish({
              _tag: "Message",
              tag: line.tag,
              payload: line.payload,
              after: line.after,
            }).pipe(Effect.as(undefined));
          case "call": {
            // Checked here, because the program's code can write any line.
            const held = tools.get(line.capability);
            const schema =
              held && Object.hasOwn(held.schemas, line.tool) ? held.schemas[line.tool] : undefined;
            const tool = held?.implemented[line.tool];
            if (schema === undefined || tool === undefined)
              return Effect.succeed(
                failed(
                  `The program called "${line.tool}" of "${line.capability}", which it doesn't list.`,
                ),
              );
            if (unanswered === MAX_UNANSWERED)
              return Effect.succeed(
                failed(`The program has more than ${MAX_UNANSWERED} calls without an answer.`),
              );
            unanswered++;
            // Waits here and not before the next line, which may say that the program stopped.
            return answer(line, schema, tool).pipe(
              calls.withPermit,
              Effect.catchCause((cause) =>
                Deferred.succeed(decided, failed(errorText(Cause.squash(cause)))),
              ),
              Effect.ensuring(Effect.sync(() => void unanswered--)),
              Effect.forkIn(scope),
              Effect.as(undefined),
            );
          }
          case "stopped":
            return Effect.succeed(
              line.isCancelled === true
                ? { _tag: "Cancelled" }
                : line.error === undefined
                  ? { _tag: "Ended" }
                  : failed(line.error),
            );
        }
      };

      yield* writeLine({ type: "start", code, input });
      yield* Queue.take(inbox).pipe(Effect.flatMap(writeLine), Effect.forever, Effect.forkScoped);
      return yield* Effect.raceFirst(
        Deferred.await(decided),
        lines.pipe(
          Stream.mapEffect(handle),
          Stream.filter(isNotUndefined),
          Stream.runHead,
          Effect.map(Option.getOrElse((): Stop => ({ _tag: "Lost" }))),
        ),
      );
    });

    const runProgram = (request: RunRequest) =>
      Stream.callback<RunEvent, AlreadyStarted>(
        (events) =>
          Effect.gen(function* () {
            const run: Run = {
              inbox: yield* Queue.unbounded<LineIn>(),
              received: new Set(),
              asked: new Map(),
              cancelled: yield* Deferred.make<Stop>(),
              freed: yield* Deferred.make<void>(),
            };
            const publish = (event: RunEvent) => Effect.asVoid(Queue.offer(events, event));
            const stop = yield* Effect.suspend(() => {
              if (runs.has(request.runId)) return Effect.fail(new AlreadyStarted());
              runs.set(request.runId, run);
              return Effect.raceAllFirst([
                work(request, run, publish).pipe(
                  Effect.scoped,
                  Effect.catchTags({
                    PlaceError: ({ reason }) => Effect.succeed(failed(reason)),
                  }),
                  Effect.catchDefect((defect) => Effect.succeed(failed(errorText(defect)))),
                ),
                Deferred.await(run.cancelled),
                publish({ _tag: "Heartbeat" }).pipe(
                  Effect.repeat(Schedule.spaced("15 seconds")),
                  Effect.andThen(Effect.never),
                ),
              ]).pipe(
                Effect.ensuring(
                  Effect.suspend(() => {
                    runs.set(request.runId, null);
                    return Deferred.succeed(run.freed, undefined);
                  }),
                ),
              );
            });
            yield* publish(stop);
            yield* Queue.end(events);
          }),
        // A program that says more than the server takes in has to wait.
        { bufferSize: 16 },
      );

    return {
      runProgram,
      sendToProgram: ({
        runId,
        messageId,
        tag,
        payload,
      }: {
        readonly runId: string;
        readonly messageId: string;
        readonly tag: string;
        readonly payload: Schema.Json;
      }) =>
        Effect.suspend(() => {
          const run = runs.get(runId);
          if (!run) return Effect.fail(new NotRunning());
          if (!run.received.has(messageId)) {
            run.received.add(messageId);
            Queue.offerUnsafe(run.inbox, { type: "message", id: messageId, tag, payload });
          }
          return Effect.void;
        }),
      /** Of a call that is over or unknown, the answer is dropped. */
      answerCall: ({
        runId,
        callId,
        answer,
      }: {
        readonly runId: string;
        readonly callId: string;
        readonly answer: CapabilityAnswer;
      }) =>
        Effect.suspend(() => {
          const call = runs.get(runId)?.asked.get(callId);
          return call ? Effect.asVoid(Deferred.succeed(call, answer)) : Effect.void;
        }),
      /** Returns once the place is gone. */
      stopProgram: ({ runId }: { readonly runId: string }) =>
        Effect.suspend(() => {
          const run = runs.get(runId);
          // A start that this stop overtook must not run.
          if (run === undefined) runs.set(runId, null);
          if (!run) return Effect.void;
          return Deferred.succeed(run.cancelled, { _tag: "Cancelled" }).pipe(
            Effect.andThen(Deferred.await(run.freed)),
          );
        }),
    };
  });
