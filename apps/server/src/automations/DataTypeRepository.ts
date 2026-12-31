import { DataType, findReferences, Refused } from "@t45/contracts/models/DataType";
import { NotFound } from "@t45/contracts/resources/errors";
import { findLinks, readDataTypes } from "@t45/dynamic-renderer/model/dataTypes";
import { findFieldProblems } from "@t45/dynamic-renderer/model/findFieldProblems";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const encodeRow = Schema.encodeEffect(
  Schema.Struct({ ...DataType.fields, schema: Schema.fromJsonString(DataType.fields.schema) }),
);
const decodeDataTypes = Schema.decodeUnknownEffect(Schema.Array(DataType));

/** Its data has names of its own, and the data types and collections in it are there. */
const requireComplete = Effect.fnUntraced(function* (
  dataType: DataType,
  others: ReadonlyArray<DataType>,
  collectionIds: ReadonlySet<string>,
) {
  const known = [dataType, ...others];
  for (const reference of findReferences(dataType.schema))
    if (!known.some(({ name }) => name === reference))
      return yield* new Refused({ reason: "unknown_data_type" });
  const { fields } = readDataTypes(known)[0]!;
  if (findLinks(fields).some((id) => !collectionIds.has(id)))
    return yield* new Refused({ reason: "unknown_collection" });
  const [problem] = findFieldProblems(fields, dataType.name);
  if (problem !== undefined)
    return yield* new Refused({ reason: "invalid_fields", detail: problem });
});

export class DataTypeRepository extends Context.Service<
  DataTypeRepository,
  {
    readonly list: Effect.Effect<ReadonlyArray<DataType>>;
    /** Refused when the name is taken, whatever its upper and lower case. */
    readonly create: (dataType: DataType) => Effect.Effect<void, Refused>;
    readonly update: (dataType: DataType) => Effect.Effect<void, Refused | NotFound>;
    /** Refused while another data type is made of it, or a collection has it. */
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
    const collectionIds = sql<{ readonly id: string }>`SELECT id FROM collections`.pipe(
      Effect.map((rows) => new Set(rows.map(({ id }) => id))),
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
      create: (dataType) =>
        change(
          Effect.gen(function* () {
            const others = yield* list;
            const name = dataType.name.toLowerCase();
            if (others.some((other) => other.name.toLowerCase() === name))
              return yield* new Refused({ reason: "name_taken" });
            yield* requireComplete(dataType, others, yield* collectionIds);
            const row = yield* encodeRow(dataType).pipe(Effect.orDie);
            yield* sql`INSERT INTO data_types (name, description, schema)
              VALUES (${row.name}, ${row.description}, ${row.schema}::jsonb)`.pipe(Effect.orDie);
          }),
        ),
      update: (dataType) =>
        change(
          Effect.gen(function* () {
            const all = yield* list;
            const others = all.filter(({ name }) => name !== dataType.name);
            if (others.length === all.length) return yield* new NotFound();
            yield* requireComplete(dataType, others, yield* collectionIds);
            const row = yield* encodeRow(dataType).pipe(Effect.orDie);
            yield* sql`UPDATE data_types SET description = ${row.description},
              schema = ${row.schema}::jsonb WHERE name = ${row.name}`.pipe(Effect.orDie);
          }),
        ),
      remove: (name) =>
        change(
          Effect.gen(function* () {
            const isUsed = (yield* list).some(
              (other) => other.name !== name && findReferences(other.schema).has(name),
            );
            if (isUsed) return yield* new Refused({ reason: "in_use" });
            const collections =
              yield* sql`SELECT id FROM collections WHERE data_type = ${name}`.pipe(Effect.orDie);
            if (collections.length > 0) return yield* new Refused({ reason: "has_collection" });
            yield* sql`DELETE FROM data_types WHERE name = ${name}`.pipe(Effect.orDie);
          }),
        ),
    });
  }),
);
