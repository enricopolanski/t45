import { Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { Programs } from "@t45/contracts/resources/Programs";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { ProgramRuntime } from "./ProgramRuntime.ts";

export const layer = Programs.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const programs = yield* ProgramRuntime;
    return Programs.of({
      "programs.create": (definition) =>
        Effect.flatMap(CurrentActor, (actor) => programs.create(actor, definition)),
      "programs.list": () => Effect.flatMap(CurrentActor, programs.list),
      "programs.start": ({ programId, input }) =>
        Effect.flatMap(CurrentActor, (actor) => programs.start(actor, programId, input ?? null)),
      "programs.getExecution": ({ executionId }) =>
        Effect.flatMap(CurrentActor, (actor) => programs.getExecution(actor, executionId)),
      "programs.watchExecution": ({ executionId }) =>
        Stream.unwrap(
          Effect.map(CurrentActor, (actor) => programs.watchExecution(actor, executionId)),
        ),
      "programs.send": ({ executionId, event }) =>
        Effect.flatMap(CurrentActor, (actor) => programs.send(actor, executionId, event)),
      "programs.stop": ({ executionId }) =>
        Effect.flatMap(CurrentActor, (actor) => programs.stop(actor, executionId)),
    });
  }),
);
