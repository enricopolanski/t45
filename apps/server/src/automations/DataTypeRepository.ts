import { DataType, findReferences, Refused } from "@t45/contracts/models/DataType";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const encodeRow = Schema.encodeEffect(
  Schema.Struct({ ...DataType.fields, schema: Schema.fromJsonString(DataType.fields.schema) }),
);
const decodeDataTypes = Schema.decodeUnknownEffect(Schema.Array(DataType));

export class DataTypeRepository extends Context.Service<
  DataTypeRepository,
  {
    readonly list: Effect.Effect<ReadonlyArray<DataType>>;
    /** Refused when it is made of a data type that isn't there. */
    readonly save: (dataType: DataType) => Effect.Effect<void, Refused>;
    /** Refused while another data type is made of it. */
    readonly remove: (name: string) => Effect.Effect<void, Refused>;
  }
>()("t45/automations/DataTypeRepository") {}

export const layer = Layer.effect(
  DataTypeRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const list = sql`SELECT name, description, schema FROM data_types ORDER BY name`.pipe(
      Effect.flatMap(decodeDataTypes),
      Effect.orDie,
    );
    /** One change at a time, so that no reference loses its data type meanwhile. */
    const change = <E>(make: Effect.Effect<void, E>) =>
      sql`LOCK TABLE data_types IN SHARE ROW EXCLUSIVE MODE`.pipe(
        Effect.orDie,
        Effect.andThen(make),
        sql.withTransaction,
        Effect.catchTags({ SqlError: Effect.die }),
      );

    return DataTypeRepository.of({
      list,
      save: (dataType) =>
        change(
          Effect.gen(function* () {
            const known = new Set([dataType, ...(yield* list)].map(({ name }) => name));
            if (![...findReferences(dataType.schema)].every((reference) => known.has(reference)))
              return yield* new Refused({ reason: "unknown_data_type" });
            const row = yield* encodeRow(dataType).pipe(Effect.orDie);
            yield* sql`INSERT INTO data_types (name, description, schema)
              VALUES (${row.name}, ${row.description}, ${row.schema}::jsonb)
              ON CONFLICT (name) DO UPDATE SET description = excluded.description,
                schema = excluded.schema`.pipe(Effect.orDie);
          }),
        ),
      remove: (name) =>
        change(
          Effect.gen(function* () {
            const isUsed = (yield* list).some(
              (other) => other.name !== name && findReferences(other.schema).has(name),
            );
            if (isUsed) return yield* new Refused({ reason: "in_use" });
            yield* sql`DELETE FROM data_types WHERE name = ${name}`.pipe(Effect.orDie);
          }),
        ),
    });
  }),
);
