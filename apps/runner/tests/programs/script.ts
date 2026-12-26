import { Scripts } from "@t45/charts/capabilities/Scripts";
import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

class Script extends Core.Program<Script>()("Script", {
  outgoing: Core.MessageGroup.make(
    Core.Message.make("PRINTED", { payload: Schema.Record(Schema.String, Schema.Json) }),
  ),
}) {}

/** Runs the script in its settings, and tells what it printed. */
export const program = Script.implement({
  capabilities: [Scripts],
  run: ({ emit }) =>
    Effect.flatMap(
      Scripts.use(({ run }) => run()),
      emit.PRINTED,
    ),
});
