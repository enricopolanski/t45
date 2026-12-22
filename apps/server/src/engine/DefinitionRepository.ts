import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** The part of an actor's version that names its definition, if its chart reads one. */
export const definitionVersionOf = (version: string) => version.split("/")[1];

const Content = Schema.fromJsonString(Schema.Json);
const encode = Schema.encodeSync(Content);
const decode = Schema.decodeSync(Content);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const get = (version: string) =>
    sql<{ readonly content: string }>`
      SELECT content FROM chart_definitions WHERE version = ${version}`.pipe(
      Effect.map(([row]) => (row === undefined ? null : decode(row.content))),
    );
  return {
    /** The version is made from the content, so one that is already there is the same. */
    save: Effect.fnUntraced(function* (version: string, content: Schema.Json) {
      if ((yield* get(version)) !== null) return;
      // Two transactions that save the same new versions in another order would deadlock.
      yield* sql`SELECT pg_advisory_xact_lock(hashtextextended('chart_definitions', 0))`;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO chart_definitions (version, content, created_at)
        VALUES (${version}, ${encode(content)}, ${now})
        ON CONFLICT (version) DO NOTHING`;
    }, Effect.orDie),
    get: (version: string) => Effect.orDie(get(version)),
  };
});

/** What people edited in T45, kept as it was when an actor started on it. */
export class DefinitionRepository extends Context.Service<
  DefinitionRepository,
  Effect.Success<typeof make>
>()("t45/engine/DefinitionRepository") {}
export const layer = Layer.effect(DefinitionRepository, make);
