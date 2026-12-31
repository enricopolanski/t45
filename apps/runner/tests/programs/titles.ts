import * as Core from "@t45/execution-engine/core";
import * as Schema from "effect/Schema";

export class Titles extends Core.Capability<Titles>()("@t45/runner/tests/programs/titles/Titles", {
  needs: [],
  tools: {
    find: { input: Schema.String, output: Schema.Array(Schema.String), error: Schema.String },
  },
}) {}
