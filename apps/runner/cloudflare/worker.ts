import {
  AnswerInvalid,
  ExecutionFailed,
  QuestionGone,
  RunnerRpcs,
} from "@t45/contracts/resources/Runner";
import { env } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer } from "effect/http";

import { makeRoutes } from "../src/RunnerRpc.ts";
import { makeScripts, type Script, ScriptSandbox } from "../src/Scripts.ts";
import type { ScriptResult } from "./script.ts";
import { decodeLine } from "./execution.ts";
import { encodeRequest } from "./protocol.ts";
import { runInIsolate, runsInIsolate } from "./isolate.ts";

export { Calculation } from "./calculation.ts";
export { Execution, Outbound } from "./execution.ts";

/** Room for a message's attachments, each up to the attachment limit. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;

const runInSandbox = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => new ExecutionFailed({ reason: `The sandbox failed: ${String(error)}` }),
  });

/**
 * Each script in a new isolate when it only prints, else in a new container; the binding's type
 * refers back to this module, so it is annotated.
 */
const calculationSandbox = Layer.succeed(ScriptSandbox, {
  run: Effect.fnUntraced(function* (script: Script) {
    const result = yield* runInSandbox((): Promise<ScriptResult> =>
      runsInIsolate(script)
        ? runInIsolate(env.LOADER, script)
        : env.CALCULATION.get(env.CALCULATION.newUniqueId()).run(script),
    );
    if ("reason" in result) return yield* new ExecutionFailed({ reason: result.reason });
    return result;
  }),
});

const executionOf = (rootId: string) => env.EXECUTION.getByName(rootId);

/** An execution's updates, one JSON line each, ending at the failure line if it failed. */
const updatesOf = (body: ReadableStream<Uint8Array>) =>
  Stream.fromReadableStream({
    evaluate: () => body,
    onError: (error) => new ExecutionFailed({ reason: `The sandbox stopped: ${String(error)}` }),
  }).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.mapEffect(
      Effect.fnUntraced(function* (line: string) {
        const update = yield* decodeLine(line).pipe(Effect.orDie);
        if (update._tag === "ExecutionFailed") return yield* update;
        return update;
      }),
    ),
  );

const handlers = RunnerRpcs.toLayer(
  Effect.map(makeScripts, (scripts) =>
    RunnerRpcs.of({
      ...scripts,
      execute: (request) =>
        Stream.unwrap(
          runInSandbox((): Promise<ReadableStream<Uint8Array>> =>
            executionOf(request.rootId).execute(encodeRequest(request)),
          ).pipe(Effect.map(updatesOf)),
        ),
      send: (payload) => Effect.promise(() => executionOf(payload.rootId).send(payload)),
      cancel: (payload) => Effect.promise(() => executionOf(payload.rootId).cancel(payload)),
      answer: (payload) =>
        Effect.promise(() => executionOf(payload.rootId).answer(payload)).pipe(
          Effect.flatMap((refusal) =>
            refusal === null
              ? Effect.void
              : Effect.fail(refusal === "AnswerInvalid" ? new AnswerInvalid() : new QuestionGone()),
          ),
        ),
      dismiss: (payload) =>
        Effect.promise(() => executionOf(payload.rootId).dismiss(payload)).pipe(
          Effect.flatMap((refusal) =>
            refusal === null ? Effect.void : Effect.fail(new QuestionGone()),
          ),
        ),
      respond: ({ rootId, ...response }) =>
        Effect.promise(() => executionOf(rootId).respond(response)),
    }),
  ),
).pipe(Layer.provide(calculationSandbox));

// Built at module scope with the sync scheduler, as Effect advises for Workers.
const app = HttpRouter.toWebHandler(
  makeRoutes(
    Effect.sync(() => env.T45_RUNNER_TOKEN),
    MAX_BODY_BYTES,
  ).pipe(
    Layer.provide(handlers),
    Layer.provide(HttpServer.layerServices),
    Layer.provideMerge(Layer.succeed(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync"))),
  ),
  { disableLogger: true },
);

export default {
  fetch: (request) => app.handler(request),
} satisfies ExportedHandler<Env>;
