// @effect-diagnostics nodeBuiltinImport:off - A process of its own, for a test to kill.
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { makePrograms } from "../src/programs/Runner.ts";
import { workerdPlace } from "../src/programs/WorkerdPlace.ts";
import { bundle, findTitles, requestOf, titles } from "./runs.testkit.ts";

/** A runner whose only program loops for ever. It says so, and waits to be killed. */
await Effect.runPromise(
  Effect.gen(function* () {
    const programs = yield* makePrograms({
      places: [workerdPlace],
      implementations: [
        findTitles(() =>
          Effect.sync(() => void process.stdout.write("looping\n")).pipe(Effect.as([])),
        ),
      ],
    });
    yield* programs
      .runProgram(requestOf({ code: yield* bundle("loop"), capabilities: [titles] }))
      .pipe(Stream.runDrain);
  }),
);
