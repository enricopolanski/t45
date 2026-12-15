import {
  AnswerInvalid,
  ExecutionFailed,
  ExecutionUnreachable,
  QuestionGone,
  RUNNER_REQUEST_MAX_BYTES,
  RunnerRpcs,
  SandboxUnavailable,
} from "@t45/contracts/resources/Runner";
import { env } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";

import { makeScripts, ScriptSandbox } from "../src/Scripts.ts";
import type { ScriptResult } from "./calculation.ts";
import { ExecutionRequestJson, readLine } from "./execution.ts";
import { runInIsolate, runsInIsolate } from "./isolate.ts";

export { Calculation } from "./calculation.ts";
export { Execution, Outbound } from "./execution.ts";

const encodeRequest = Schema.encodeSync(ExecutionRequestJson);
/** The most Cloudflare takes as the arguments of a Durable Object call, less room for what it adds. */
const CALL_MAX_BYTES = 32 * 1024 * 1024 - 1024;

/**
 * Each script in a new isolate when it only prints, else in a new container; the binding's type
 * refers back to this module, so it is annotated.
 */
const calculationSandbox = Layer.succeed(ScriptSandbox, {
  run: (script) =>
    Effect.tryPromise({
      try: (): Promise<ScriptResult> =>
        runsInIsolate(script)
          ? runInIsolate(env.LOADER, script)
          : env.CALCULATION.get(env.CALCULATION.newUniqueId()).run(script),
      // The sandbox failed, before the script ran or under it, rather than the script: T45 runs it again.
      catch: (error) => new SandboxUnavailable({ reason: `The sandbox failed: ${String(error)}` }),
    }).pipe(
      Effect.flatMap((result) => {
        if (!("reason" in result)) return Effect.succeed(result);
        return Effect.fail(
          result.isSandboxUnavailable === true
            ? new SandboxUnavailable({ reason: result.reason })
            : new ExecutionFailed({ reason: result.reason }),
        );
      }),
    ),
});

const executionOf = (rootId: string) => env.EXECUTION.getByName(rootId);

/**
 * An execution's updates, one JSON line each, ending at the failure line if it failed. An object that
 * breaks cuts them short, while the container may run on.
 */
const updatesOf = (call: () => Promise<ReadableStream<Uint8Array>>) =>
  Stream.unwrap(
    Effect.tryPromise({
      try: call,
      catch: (error) =>
        new ExecutionUnreachable({ reason: `The sandbox failed: ${String(error)}` }),
    }).pipe(
      Effect.map((body) =>
        Stream.fromReadableStream({
          evaluate: () => body,
          onError: (error) =>
            new ExecutionUnreachable({ reason: `The sandbox stopped: ${String(error)}` }),
        }).pipe(Stream.decodeText, Stream.splitLines, Stream.mapEffect(readLine)),
      ),
    ),
  );

const handlers = RunnerRpcs.toLayer(
  Effect.map(makeScripts, (scripts) =>
    RunnerRpcs.of({
      ...scripts,
      execute: (request) => {
        const encoded = encodeRequest(request);
        // A text takes two bytes a character once it holds one past Latin-1.
        const bytes = encoded.length * (/[\u{100}-\u{10ffff}]/u.test(encoded) ? 2 : 1);
        // Cloudflare would refuse the call on every try, which would read as losing touch.
        if (bytes > CALL_MAX_BYTES)
          return Stream.fail(
            new ExecutionFailed({
              reason: `The message's attachments and the agent's setup come to ${(bytes / 1024 / 1024).toFixed(1)} MiB as they are sent, more than the 32 MiB the runner takes at once. Send smaller files, or fewer at once.`,
            }),
          );
        return updatesOf(() => executionOf(request.rootId).execute(encoded)).pipe(
          // Only following an execution finds none.
          Stream.catchTag("ExecutionUnknown", Stream.die),
        );
      },
      attach: (payload) => updatesOf(() => executionOf(payload.rootId).attach(payload)),
      release: (payload) => Effect.promise(() => executionOf(payload.rootId).release(payload)),
      send: (payload) => Effect.promise(() => executionOf(payload.rootId).send(payload)),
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
      respond: (payload) => Effect.promise(() => executionOf(payload.rootId).respond(payload)),
    }),
  ),
).pipe(Layer.provide(calculationSandbox));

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
        if (!(Number(request.headers["content-length"]) <= RUNNER_REQUEST_MAX_BYTES))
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
    Layer.provide(RpcSerialization.layerSchemaBinary({ maxFrameSize: RUNNER_REQUEST_MAX_BYTES })),
    Layer.provide(HttpServer.layerServices),
    Layer.provideMerge(Layer.succeed(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync"))),
  ),
  { disableLogger: true },
);

export default {
  fetch: (request) => app.handler(request),
} satisfies ExportedHandler<Env>;
