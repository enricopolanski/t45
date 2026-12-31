import { CheckFailed } from "@t45/contracts/models/ChartAutomation";
import {
  AnswerInvalid,
  ExecutionFailed,
  QuestionGone,
  RunnerRpcs,
} from "@t45/contracts/resources/Runner";
import { AlreadyStarted, NotRunning } from "@t45/execution-engine/protocol";
import { env } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";

import { NO_BROWSER } from "./execution.ts";
import { execute, executionOf, scripts } from "./machine.ts";
import { decodeEvent, RunRequestJson } from "./program-run.ts";

export { Calculation } from "./calculation.ts";
export { Execution, Outbound } from "./execution.ts";
export { ProgramRun } from "./program-run.ts";

/** Room for a message's attachments, each up to the attachment limit. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;

const encodeRun = Schema.encodeSync(RunRequestJson);

const runOf = (runId: string) => env.PROGRAM_RUN.getByName(runId);

/** A run's events, one JSON line each. When its Durable Object dies, nobody knows how far it got. */
const eventsOf = (body: ReadableStream<Uint8Array>) =>
  Stream.fromReadableStream({ evaluate: () => body, onError: () => "gone" }).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.mapEffect((line) => Effect.orDie(decodeEvent(line))),
    Stream.catch(() => Stream.succeed({ _tag: "Lost" as const })),
  );

const noBrowser = () => Effect.fail(new ExecutionFailed({ reason: NO_BROWSER }));

const handlers = RunnerRpcs.toLayer(
  Effect.map(scripts, ({ runScriptForFile }) =>
    RunnerRpcs.of({
      runScriptForFile,
      checkImplementation: () =>
        Effect.fail(new CheckFailed({ reason: "This runner can't check code yet." })),
      execute,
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
      runProgram: (request) =>
        Stream.unwrap(
          Effect.tryPromise({
            try: (): Promise<ReadableStream<Uint8Array> | null> =>
              runOf(request.runId).run(encodeRun(request)),
            catch: (error) => `The run didn't start: ${String(error)}`,
          }).pipe(
            Effect.map((events) =>
              events === null ? Stream.fail(new AlreadyStarted()) : eventsOf(events),
            ),
            Effect.catch((error) =>
              Effect.succeed(Stream.succeed({ _tag: "Failed" as const, error })),
            ),
          ),
        ),
      sendToProgram: (message) =>
        Effect.promise(() => runOf(message.runId).send(message)).pipe(
          Effect.flatMap((isTaken) => (isTaken ? Effect.void : Effect.fail(new NotRunning()))),
        ),
      answerCall: (call) => Effect.promise(() => runOf(call.runId).answer(call)),
      stopProgram: (run) => Effect.promise(() => runOf(run.runId).stop(run)),
      runBrowserCommand: noBrowser,
      tryBrowserStep: noBrowser,
      closeBrowser: () => Effect.succeed([]),
    }),
  ),
);

/** Only T45 calls the runner, with its bearer token; the body is read after the check. */
const routes = Layer.unwrap(
  Effect.gen(function* () {
    const rpc = yield* RpcServer.toHttpEffect(RunnerRpcs, {
      disableTracing: true,
      disableFatalDefects: true,
    });
    return HttpRouter.add(
      "POST",
      "/rpc",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (
          !env.T45_RUNNER_TOKEN ||
          request.headers.authorization !== `Bearer ${env.T45_RUNNER_TOKEN}`
        )
          return HttpServerResponse.empty({ status: 401 });
        if (!(Number(request.headers["content-length"]) <= MAX_BODY_BYTES))
          return HttpServerResponse.empty({ status: 413 });
        return yield* rpc;
      }),
    );
  }),
);

// Built at module scope with the sync scheduler, as Effect advises for Workers.
const app = HttpRouter.toWebHandler(
  routes.pipe(
    Layer.provide(handlers),
    Layer.provide(RpcSerialization.layerSchemaBinary({ maxFrameSize: MAX_BODY_BYTES })),
    Layer.provide(HttpServer.layerServices),
    Layer.provideMerge(Layer.succeed(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync"))),
  ),
  { disableLogger: true },
);

export default {
  fetch: (request) => app.handler(request),
} satisfies ExportedHandler<Env>;
