import {
  ExecutionFailed,
  type ExecutionRequest,
  ExecutionRequestJson,
} from "@t45/contracts/resources/Runner";
import { env } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { Machine } from "../src/programs/Place.ts";
import { makeScripts, ScriptSandbox } from "../src/Scripts.ts";
import type { ScriptResult } from "./calculation.ts";
import { decodeLine } from "./execution.ts";
import { runInIsolate, runsInIsolate } from "./isolate.ts";

const encodeRequest = Schema.encodeSync(ExecutionRequestJson);

/** Annotated, because the bindings' types refer back to this module. */
const attempt = (run: (signal: AbortSignal) => Promise<ScriptResult>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => new ExecutionFailed({ reason: `The sandbox failed: ${String(error)}` }),
  });

/** Each script in a new isolate when it only prints, else in a new container. */
export const scripts = Effect.provideService(makeScripts, ScriptSandbox, {
  run: (script) =>
    Effect.suspend(() => {
      if (runsInIsolate(script))
        return attempt((signal) => runInIsolate(env.LOADER, script, signal));
      const calculation = env.CALCULATION.get(env.CALCULATION.newUniqueId());
      return attempt(() => calculation.run(script)).pipe(
        Effect.onInterrupt(() => Effect.ignore(Effect.tryPromise(() => calculation.stop()))),
      );
    }).pipe(
      Effect.flatMap((result) =>
        "reason" in result ? Effect.fail(new ExecutionFailed(result)) : Effect.succeed(result),
      ),
    ),
});

export const executionOf = (rootId: string) => env.EXECUTION.getByName(rootId);

/** An execution's updates, one JSON line each, ending at the failure line if it failed. */
const updatesOf = (body: ReadableStream<Uint8Array>) =>
  Stream.fromReadableStream({
    evaluate: () => body,
    onError: (error) =>
      new ExecutionFailed({
        reason: `The sandbox stopped: ${String(error)}`,
        isSandboxGone: true,
      }),
  }).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.mapEffect((line) =>
      decodeLine(line).pipe(
        Effect.orDie,
        Effect.flatMap((update) =>
          update._tag === "ExecutionFailed" ? Effect.fail(update) : Effect.succeed(update),
        ),
      ),
    ),
  );

export const execute = (request: ExecutionRequest) =>
  Stream.unwrap(
    Effect.tryPromise({
      try: (): Promise<ReadableStream<Uint8Array>> =>
        executionOf(request.rootId).execute(encodeRequest(request)),
      catch: (error) => new ExecutionFailed({ reason: `The sandbox failed: ${String(error)}` }),
    }).pipe(Effect.map(updatesOf)),
  );

/** What a program's capabilities work on: the containers, beside the program's isolate. */
export const machine = Effect.map(scripts, ({ runScript }): Machine => ({
  runScript,
  execute: (request) =>
    execute(request).pipe(
      // Cancelling the stream doesn't wait for the container to be gone.
      Stream.ensuring(Effect.ignore(Effect.tryPromise(() => executionOf(request.rootId).stop()))),
    ),
}));
