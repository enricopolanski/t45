import * as Core from "@t45/execution-engine/core";
import * as Schema from "effect/Schema";

const Values = Schema.Record(Schema.String, Schema.Json);

/** T45's collections, with the rights of the person that the run works for. Data goes by field id. */
export class Collections extends Core.Capability<Collections>()("@t45/Collections", {
  needs: [],
  tools: {
    /** The records with exactly these values. */
    find: {
      input: Schema.Struct({
        /** The collection's id. */
        collection: Schema.String,
        where: Schema.Record(
          Schema.String,
          Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
        ),
      }),
      output: Schema.Array(Schema.Struct({ key: Schema.String, values: Values })),
      error: Schema.String,
    },
    /** Adds a record, or replaces all that the one with its key holds. */
    save: {
      input: Schema.Struct({
        collection: Schema.String,
        /** What the primary key holds. Without it, `values` has it. */
        key: Schema.optionalKey(Schema.String),
        values: Values,
      }),
      output: Schema.Struct({ key: Schema.String }),
      error: Schema.String,
    },
  },
}) {}
