import {
  Automation,
  type AutomationId,
  getPhases,
  Phase,
  RunQueue,
  Schedule,
} from "@t45/contracts/models/Automation";
import { automationProgram } from "@t45/contracts/models/AutomationProgram";
import { StringId, Title } from "@t45/contracts/models/primitives";
import { ValueSchema } from "@t45/contracts/models/ValueSchema";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as SqlClient from "effect/sql/SqlClient";

import * as ReadCache from "../persistence/ReadCache.ts";
import { ProgramRepository } from "../runtime/ProgramRepository.ts";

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
  nextRunAt: nullable(Schema.DateTimeUtcFromString),
  webhookToken: nullable(Schema.String),
  sponsorUserId: nullable(StringId),
  nextPhases: Schema.optionalKey(Schema.fromJsonString(Schema.Array(Phase))),
  isStartableByAgents: Schema.BooleanFromBit,
  resultSchema: nullable(Schema.fromJsonString(ValueSchema)),
  runQueue: nullable(Schema.fromJsonString(RunQueue)),
  isArchived: Schema.BooleanFromBit,
});
const encodeAutomation = Schema.encodeEffect(Row);
const decodeAutomations = Schema.decodeUnknownEffect(Schema.Array(Row));
const COLUMNS = `id, title, prompt, step_context AS "stepContext",
  agent_id AS "agentId", first_phase_title AS "firstPhaseTitle", COALESCE(next_phases, '[]') AS "nextPhases", schedule, next_run_at AS "nextRunAt",
  webhook_token AS "webhookToken", sponsor_user_id AS "sponsorUserId",
  is_startable_by_agents AS "isStartableByAgents",
  result_schema AS "resultSchema", run_queue AS "runQueue",
  is_archived AS "isArchived",
  created_at AS "createdAt", updated_at AS "updatedAt"`;

/**
 * Publishes automations' programs inside the caller's transaction, which takes the publishing lock
 * (`ProgramRepository.lockPublishing`) first. Each phase runs its agent's latest version as the
 * automation is published, so a run keeps the agents it started with.
 */
export const makeAutomationPrograms = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const programs = yield* ProgramRepository;
  const publish = (automation: Automation) =>
    Effect.gen(function* () {
      const agentVersions = new Map<string, number>();
      for (const { agentId } of getPhases(automation)) {
        const agent = yield* programs.getProgram(agentId);
        // Saving an agent publishes its program, so every phase's agent has one.
        if (agent === null) return yield* Effect.die(new Error(`Agent ${agentId} has no program.`));
        agentVersions.set(agentId, agent.headVersion);
      }
      // Every version takes the same input and events, so no chart that starts the automation
      // breaks: a refusal here is a defect, which the callers' transactions die of.
      yield* programs.publish({
        id: automation.id,
        kind: "automation",
        name: automation.title,
        ...automationProgram(automation, (agentId) => agentVersions.get(agentId)!),
        effect: "non_idempotent",
      });
    });
  return {
    publish,
    /**
     * Publishes the next version of each automation one of whose phases runs one of the agents, for
     * its runs to start their latest versions. Archived automations stay as they are: publishing
     * would bring them back.
     */
    publishForAgents: (agentIds: ReadonlyArray<string>) =>
      sql`SELECT ${sql.literal(COLUMNS)} FROM automations WHERE is_archived = 0`.pipe(
        Effect.flatMap(decodeAutomations),
        Effect.flatMap((automations) =>
          Effect.forEach(
            automations.filter((automation) =>
              getPhases(automation).some(({ agentId }) => agentIds.includes(agentId)),
            ),
            publish,
            { discard: true },
          ),
        ),
        Effect.orDie,
      ),
  };
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const programs = yield* ProgramRepository;
  const automationPrograms = yield* makeAutomationPrograms;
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
  /**
   * Inserts the automation, or replaces the one with its id, and publishes its program's next
   * version when what its runs do, or an agent's version one of its phases runs, changed.
   */
  const save = (automation: Automation) =>
    Effect.gen(function* () {
      yield* programs.lockPublishing;
      const row = yield* encodeAutomation(automation);
      yield* sql`INSERT INTO automations (id, title, prompt, step_context, agent_id,
            first_phase_title, next_phases, schedule, next_run_at, webhook_token, sponsor_user_id,
            is_startable_by_agents, result_schema, run_queue, created_at, updated_at)
          VALUES (${row.id}, ${row.title}, ${row.prompt}, ${row.stepContext ?? "included"}, ${row.agentId},
            ${row.firstPhaseTitle}, ${row.nextPhases ?? null}, ${row.schedule}, ${row.nextRunAt},
            ${row.webhookToken}, ${row.sponsorUserId}, ${row.isStartableByAgents}, ${row.resultSchema},
            ${row.runQueue}, ${row.createdAt}, ${row.updatedAt})
          ON CONFLICT (id) DO UPDATE SET title = excluded.title, prompt = excluded.prompt,
            step_context = excluded.step_context, agent_id = excluded.agent_id,
            first_phase_title = excluded.first_phase_title, next_phases = excluded.next_phases,
            schedule = excluded.schedule, next_run_at = excluded.next_run_at,
            webhook_token = excluded.webhook_token, sponsor_user_id = excluded.sponsor_user_id,
            is_startable_by_agents = excluded.is_startable_by_agents,
            result_schema = excluded.result_schema, run_queue = excluded.run_queue,
            updated_at = excluded.updated_at`;
      yield* automationPrograms.publish(automation);
    }).pipe(sql.withTransaction, cache.writing, Effect.orDie);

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
    /** The automations one of whose phases runs the agent, without the archived ones. */
    listForAgent: (agentId: string) =>
      live.pipe(
        Effect.map((automations) =>
          automations.filter((automation) =>
            getPhases(automation).some((phase) => phase.agentId === agentId),
          ),
        ),
      ),
    save,
    /** The automations whose schedule is due by `now`. */
    listDue: (now: DateTime.Utc) =>
      sql`SELECT ${columns} FROM automations
          WHERE is_archived = 0 AND next_run_at <= ${DateTime.formatIso(now)}`.pipe(
        Effect.flatMap(decodeAutomations),
        Effect.orDie,
      ),
    /** When the earliest schedule runs next, if any does. */
    nextDue: sql<{ readonly at: string | null }>`SELECT MIN(next_run_at) AS at FROM automations
        WHERE is_archived = 0`.pipe(
      Effect.map(([row]) => (row?.at == null ? null : DateTime.makeUnsafe(row.at))),
      Effect.orDie,
    ),
    /** Reads the automation and writes its change in one transaction; null when there is none. */
    modify: <E, R>(
      id: AutomationId,
      change: (current: Automation) => Effect.Effect<Automation, E, R>,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [current] = yield* sql`SELECT ${columns} FROM automations
                WHERE id = ${id} AND is_archived = 0`.pipe(
              Effect.flatMap(decodeAutomations),
              Effect.orDie,
            );
            if (current === undefined) return null;
            const automation = yield* change(current);
            yield* save(automation);
            return automation;
          }),
        )
        .pipe(Effect.catchTags({ SqlError: Effect.die })),
    archive: (id: AutomationId, at: DateTime.Utc) =>
      Effect.gen(function* () {
        yield* programs.lockPublishing;
        yield* sql`UPDATE automations SET is_archived = 1, updated_at = ${DateTime.formatIso(at)}
          WHERE id = ${id}`;
        yield* programs.archive(id);
      }).pipe(sql.withTransaction, cache.writing, Effect.orDie),
  };
});

export class AutomationRepository extends Context.Service<
  AutomationRepository,
  Effect.Success<typeof make>
>()("t45/automations/AutomationRepository") {}
export const layer = Layer.effect(AutomationRepository, make);
