import * as Core from "@t45/execution-engine/core";
import * as Schema from "effect/Schema";

/** Runs a step's script without network. The script and its inputs are in the run's settings. */
export class Scripts extends Core.Capability<Scripts>()("@t45/Scripts", {
  needs: ["shell"],
  tools: {
    run: {
      input: Schema.Void,
      output: Schema.Record(Schema.String, Schema.Json),
      error: Schema.String,
    },
  },
}) {}
