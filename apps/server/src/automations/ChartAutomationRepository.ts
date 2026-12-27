import {
  ChartAutomation,
  type ChartAutomationId,
  Refused,
} from "@t45/contracts/models/ChartAutomation";
import { ChartAutomationSummary } from "@t45/contracts/resources/ChartAutomations";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

const check = Schema.NullOr(Schema.fromJsonString(ChartAutomation.fields.check.members[0]));
const Row = Schema.Struct({
  ...ChartAutomation.fields,
  blueprint: Schema.fromJsonString(ChartAutomation.fields.blueprint),
  files: Schema.fromJsonString(ChartAutomation.fields.files),
  check,
});
const encodeRow = Schema.encodeEffect(Row);
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const decodeSummaries = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...ChartAutomationSummary.fields, check })),
);
const SUMMARY_COLUMNS = `id, title, last_check AS "check", revision, is_archived AS "isArchived",
  created_at AS "createdAt", updated_at AS "updatedAt"`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const summaryColumns = sql.unsafe(SUMMARY_COLUMNS);
  const changes = yield* PubSub.sliding<void>(1);
  const publish = PubSub.publish(changes, undefined);
  /** An archived automation is as good as missing. */
  const get = (id: ChartAutomationId) =>
    sql`SELECT ${summaryColumns}, blueprint, files FROM chart_automations
        WHERE id = ${id} AND NOT is_archived`.pipe(
      Effect.flatMap(decodeRows),
      Effect.map(([automation]) => automation ?? null),
      Effect.orDie,
    );

  return {
    /** Without the archived ones. */
    list: sql`SELECT ${summaryColumns} FROM chart_automations
        WHERE NOT is_archived ORDER BY created_at, id`.pipe(
      Effect.flatMap(decodeSummaries),
      Effect.orDie,
    ),
    /** Those of `ids`, archived ones included so that earlier activity can still name them. */
    listByIds: (ids: ReadonlyArray<string>) =>
      ids.length === 0
        ? Effect.succeed([])
        : sql`SELECT ${summaryColumns} FROM chart_automations WHERE ${sql.in("id", ids)}`.pipe(
            Effect.flatMap(decodeSummaries),
            Effect.orDie,
          ),
    /** With their drawings and code, without the archived ones. */
    listWhole: sql`SELECT ${summaryColumns}, blueprint, files FROM chart_automations
        WHERE NOT is_archived ORDER BY created_at, id`.pipe(
      Effect.flatMap(decodeRows),
      Effect.orDie,
    ),
    get,
    /** With its code as one module, if that passed its check since the last save. */
    getRunnable: (id: ChartAutomationId) =>
      Effect.gen(function* () {
        const automation = yield* get(id);
        if (automation === null) return null;
        const [row] = yield* sql<{ readonly bundle: string | null }>`
          SELECT bundle FROM chart_automations WHERE id = ${id}`;
        return { ...automation, bundle: row?.bundle ?? null };
      }).pipe(Effect.orDie),
    /** The automation, then again after each change to it; null once it is archived. */
    watch: (id: ChartAutomationId) =>
      Stream.unwrap(
        Effect.map(PubSub.subscribe(changes), (subscription) =>
          Stream.concat(Stream.succeed(undefined), Stream.fromSubscription(subscription)).pipe(
            Stream.mapEffect(() => get(id)),
            // A check changes the automation without a new revision.
            Stream.changesWith(
              (one, other) => one?.revision === other?.revision && !one?.check === !other?.check,
            ),
          ),
        ),
      ),
    insert: (automation: ChartAutomation) =>
      Effect.gen(function* () {
        const row = yield* encodeRow(automation);
        yield* sql`INSERT INTO chart_automations (id, title, blueprint, files, last_check, revision,
            is_archived, created_at, updated_at)
          VALUES (${row.id}, ${row.title}, ${row.blueprint}, ${row.files}, ${row.check},
            ${row.revision}, ${row.isArchived}, ${row.createdAt}, ${row.updatedAt})`;
      }).pipe(Effect.orDie),
    /** Replaces the automation, unless someone saved it since `revision`. `bundle` is its code's. */
    update: (automation: ChartAutomation, revision: number, bundle: string | null = null) =>
      Effect.gen(function* () {
        const row = yield* encodeRow(automation);
        return yield* sql`UPDATE chart_automations SET title = ${row.title},
            blueprint = ${row.blueprint}, files = ${row.files}, last_check = ${row.check},
            bundle = ${bundle}, revision = ${row.revision}, updated_at = ${row.updatedAt}
          WHERE id = ${row.id} AND revision = ${revision} AND NOT is_archived
          RETURNING id`;
      }).pipe(
        Effect.orDie,
        Effect.filterOrFail(
          (rows) => rows.length > 0,
          () => new Refused({ reason: "stale_revision" }),
        ),
        Effect.andThen(publish),
        Effect.asVoid,
      ),
    /** Whether there was one to archive. */
    archive: (id: ChartAutomationId) =>
      sql`UPDATE chart_automations SET is_archived = TRUE
          WHERE id = ${id} AND NOT is_archived RETURNING id`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.tap(publish),
        Effect.orDie,
      ),
  };
});

export class ChartAutomationRepository extends Context.Service<
  ChartAutomationRepository,
  Effect.Success<typeof make>
>()("t45/automations/ChartAutomationRepository") {}
export const layer = Layer.effect(ChartAutomationRepository, make);
