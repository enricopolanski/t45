import {
  Automation,
  type AutomationId,
  Phase,
  ResultSchema,
  RunQueue,
  Schedule,
} from "@t45/contracts/models/Automation";
import { StringId, Title } from "@t45/contracts/models/primitives";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as SqlClient from "effect/sql/SqlClient";

import * as ReadCache from "../persistence/ReadCache.ts";

/** An optional value kept in a column that is null without it. */
const nullable = <S extends Schema.Top>(schema: S) =>
  Schema.NullOr(schema).pipe(
    Schema.decodeTo(
      Schema.optionalKey(Schema.toType(schema)),
      SchemaTransformation.transformOptional({
        decode: Option.flatMap(Option.fromNullishOr),
        encode: (value) => Option.some(Option.getOrNull(value)),
      }),
    ),
  );

const Row = Schema.Struct({
  ...Automation.fields,
  firstPhaseTitle: nullable(Title),
  schedule: nullable(Schema.fromJsonString(Schedule)),
  scheduleAuthority: nullable(StringId),
  nextRunAt: nullable(Schema.DateTimeUtcFromString),
  webhookToken: nullable(Schema.String),
  nextPhases: Schema.optionalKey(Schema.fromJsonString(Schema.Array(Phase))),
  requiresMembership: Schema.optionalKey(Schema.BooleanFromBit),
  isStartableByAgents: Schema.BooleanFromBit,
  resultSchema: nullable(Schema.fromJsonString(ResultSchema)),
  runQueue: nullable(Schema.fromJsonString(RunQueue)),
  isArchived: Schema.BooleanFromBit,
});
const encodeAutomation = Schema.encodeEffect(Row);
const decodeAutomations = Schema.decodeUnknownEffect(Schema.Array(Row));
const COLUMNS = `id, title, prompt, step_context AS "stepContext",
  agent_id AS "agentId", first_phase_title AS "firstPhaseTitle", COALESCE(next_phases, '[]') AS "nextPhases", schedule, schedule_authority AS "scheduleAuthority", next_run_at AS "nextRunAt",
  webhook_token AS "webhookToken", requires_membership AS "requiresMembership", is_startable_by_agents AS "isStartableByAgents",
  result_schema AS "resultSchema", run_queue AS "runQueue",
  is_archived AS "isArchived",
  created_at AS "createdAt", updated_at AS "updatedAt"`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = sql.literal(COLUMNS);

  const cache = ReadCache.make<"all", ReadonlyArray<Automation>>(sql);
  /** Every automation, archived ones included, oldest first. */
  const all = cache.get(
    "all",
    sql`SELECT ${columns} FROM automations ORDER BY created_at, id`.pipe(
      Effect.flatMap(decodeAutomations),
      Effect.orDie,
    ),
  );
  const live = all.pipe(Effect.map((automations) => automations.filter((a) => !a.isArchived)));
  /** An archived automation is as good as missing: nothing runs or changes it again. */
  const get = (id: AutomationId) =>
    live.pipe(Effect.map((automations) => automations.find((a) => a.id === id) ?? null));
  /** Inserts the automation, or replaces the one with its id. */
  const save = (automation: Automation) =>
    Effect.gen(function* () {
      const row = yield* encodeAutomation(automation);
      yield* sql`INSERT INTO automations (id, title, prompt, step_context, agent_id,
            first_phase_title, next_phases, schedule, schedule_authority, next_run_at, webhook_token,
            requires_membership, is_startable_by_agents, result_schema, run_queue, created_at, updated_at)
          VALUES (${row.id}, ${row.title}, ${row.prompt}, ${row.stepContext ?? "included"}, ${row.agentId},
            ${row.firstPhaseTitle}, ${row.nextPhases ?? null}, ${row.schedule}, ${row.scheduleAuthority}, ${row.nextRunAt},
            ${row.webhookToken}, ${row.requiresMembership ?? 0}, ${row.isStartableByAgents}, ${row.resultSchema}, ${row.runQueue}, ${row.createdAt},
            ${row.updatedAt})
          ON CONFLICT (id) DO UPDATE SET title = excluded.title, prompt = excluded.prompt,
            step_context = excluded.step_context, agent_id = excluded.agent_id,
            first_phase_title = excluded.first_phase_title, next_phases = excluded.next_phases,
            schedule = excluded.schedule, schedule_authority = excluded.schedule_authority, next_run_at = excluded.next_run_at,
            webhook_token = excluded.webhook_token,
            requires_membership = excluded.requires_membership,
            is_startable_by_agents = excluded.is_startable_by_agents,
            result_schema = excluded.result_schema, run_queue = excluded.run_queue,
            updated_at = excluded.updated_at`;
    }).pipe(cache.writing, Effect.orDie);

  /** Serializes settings changes and trigger deliveries for one automation. */
  const withLock = <A, E, R>(
    id: AutomationId,
    run: (current: Automation) => Effect.Effect<A, E, R>,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [current] = yield* sql`SELECT ${columns} FROM automations
        WHERE id = ${id} AND is_archived = 0 FOR UPDATE`.pipe(
            Effect.flatMap(decodeAutomations),
            Effect.orDie,
          );
          return current === undefined ? null : yield* run(current);
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));

  return {
    list: live,
    get,
    /** Includes archived automations so earlier activity can still name them. */
    listByIds: (ids: ReadonlyArray<AutomationId>) =>
      ids.length === 0
        ? Effect.succeed([])
        : all.pipe(Effect.map((automations) => automations.filter((a) => ids.includes(a.id)))),
    /** The non-archived subset of `ids`. */
    listLiveIds: (ids: ReadonlyArray<AutomationId>) =>
      ids.length === 0
        ? Effect.succeed([] as ReadonlyArray<AutomationId>)
        : live.pipe(
            Effect.map((automations) =>
              automations.flatMap((a) => (ids.includes(a.id) ? [a.id] : [])),
            ),
          ),
    /** The agent's automations, without the archived ones. */
    listForAgent: (agentId: string) =>
      live.pipe(Effect.map((automations) => automations.filter((a) => a.agentId === agentId))),
    save,
    /** The automations whose schedule is due by `now`. */
    listDue: (now: DateTime.Utc) =>
      sql`SELECT ${columns} FROM automations
          WHERE is_archived = 0 AND schedule_authority IS NOT NULL AND next_run_at <= ${DateTime.formatIso(now)}`.pipe(
        Effect.flatMap(decodeAutomations),
        Effect.orDie,
      ),
    /** When the earliest schedule runs next, if any does. */
    nextDue: sql<{ readonly at: string | null }>`SELECT MIN(next_run_at) AS at FROM automations
        WHERE is_archived = 0 AND schedule_authority IS NOT NULL`.pipe(
      Effect.map(([row]) => (row?.at == null ? null : DateTime.makeUnsafe(row.at))),
      Effect.orDie,
    ),
    withLock,
    modify: <E, R>(
      id: AutomationId,
      change: (current: Automation) => Effect.Effect<Automation, E, R>,
    ) => withLock(id, (current) => change(current).pipe(Effect.tap(save))),
    archive: (id: AutomationId, at: DateTime.Utc) =>
      sql`UPDATE automations SET is_archived = 1, updated_at = ${DateTime.formatIso(at)}
          WHERE id = ${id}`.pipe(Effect.asVoid, cache.writing, Effect.orDie),
  };
});

export class AutomationRepository extends Context.Service<
  AutomationRepository,
  Effect.Success<typeof make>
>()("t45/automations/AutomationRepository") {}
export const layer = Layer.effect(AutomationRepository, make);
