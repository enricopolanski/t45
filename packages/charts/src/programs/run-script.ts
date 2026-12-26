import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Scripts } from "../capabilities/Scripts.ts";

/** Runs a step's script once. The revision says which files and inputs the run's settings hold. */
export class RunScript extends Core.Program<RunScript>()("RunScript", {
  input: Schema.Struct({ revision: Schema.String }),
  outgoing: Core.MessageGroup.make(
    Core.Message.make("CALCULATED", {
      payload: { output: Schema.Record(Schema.String, Schema.Json) },
    }),
  ),
}) {}

export const program = RunScript.implement({
  capabilities: [Scripts],
  run: ({ emit }) =>
    Effect.gen(function* () {
      const scripts = yield* Scripts;
      yield* emit.CALCULATED({ output: yield* scripts.run() });
    }),
});
