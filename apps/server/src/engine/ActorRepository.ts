import type { ActorStorage, SavedActor, SavedCommand } from "@t45/execution-engine/saved";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import { inJsonList } from "../persistence/JsonList.ts";
import { definitionVersionOf } from "./DefinitionRepository.ts";

type ActorRow = Omit<SavedActor, "state" | "runs" | "timers" | "stop"> & {
  readonly state: string;
  readonly runs: string;
  readonly timers: string;
  readonly stop: string | null;
};
const ACTOR = `id, chart, version, state, runs, timers, seq, commits, is_at_end AS "isAtEnd", stop`;
const actorOf = ({ state, runs, timers, stop, ...row }: ActorRow): SavedActor => ({
  ...row,
  state: JSON.parse(state),
  runs: JSON.parse(runs),
  timers: JSON.parse(timers),
  stop: stop === null ? null : JSON.parse(stop),
});

type CommandRow = Omit<SavedCommand, "payload" | "refusal" | "state" | "at"> & {
  readonly payload: string;
  readonly refusal: string | null;
  readonly state: string;
  readonly at: string;
};
const COMMAND = `actor_id AS actor, seq, command_id AS id, sender, version, name AS tag, payload,
  refusal, state, created_at AS at`;
const commandOf = ({ payload, refusal, state, at, ...row }: CommandRow): SavedCommand => ({
  ...row,
  payload: JSON.parse(payload),
  refusal: refusal === null ? null : JSON.parse(refusal),
  state: JSON.parse(state),
  at: Date.parse(at),
});

const isoOf = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const listActors = (where: Fragment) =>
    sql<ActorRow>`SELECT ${sql.literal(ACTOR)} FROM chart_actors WHERE ${where}`.pipe(
      Effect.map((rows) => rows.map(actorOf)),
      Effect.orDie,
    );
  const listCommands = (where: Fragment) =>
    sql<CommandRow>`SELECT ${sql.literal(COMMAND)} FROM chart_commands WHERE ${where}`.pipe(
      Effect.map((rows) => rows.map(commandOf)),
      Effect.orDie,
    );

  const saveActors = Effect.fnUntraced(function* (
    root: string,
    actors: Arr.NonEmptyReadonlyArray<SavedActor>,
  ) {
    const now = isoOf(yield* Clock.currentTimeMillis);
    const rows = Arr.map(actors, ({ state, runs, timers, stop, isAtEnd, ...actor }) => ({
      ...actor,
      root_id: root,
      definition_version: definitionVersionOf(actor.version) ?? null,
      state: JSON.stringify(state),
      runs: JSON.stringify(runs),
      timers: JSON.stringify(timers),
      next_timer_at: timers.length ? isoOf(Math.min(...timers.map(({ dueAt }) => dueAt))) : null,
      is_at_end: isAtEnd,
      stop: stop && JSON.stringify(stop),
      created_at: now,
      updated_at: now,
    }));
    // A deploy can stop an actor while the last build is saving it, and that stays.
    yield* sql`INSERT INTO chart_actors ${sql.insert(rows)}
      ON CONFLICT (id) DO UPDATE SET state = excluded.state, runs = excluded.runs,
        timers = excluded.timers, next_timer_at = excluded.next_timer_at, seq = excluded.seq,
        commits = excluded.commits, is_at_end = excluded.is_at_end,
        stop = COALESCE(chart_actors.stop, excluded.stop), updated_at = excluded.updated_at`;
  });
  const saveCommands = (commands: Arr.NonEmptyReadonlyArray<SavedCommand>) =>
    sql`INSERT INTO chart_commands ${sql.insert(
      Arr.map(
        commands,
        ({ actor, seq, id, sender, version, tag, payload, refusal, state, at }) => ({
          actor_id: actor,
          seq,
          command_id: id,
          sender,
          version,
          name: tag,
          payload: JSON.stringify(payload),
          // An error can quote a \u0000, which TEXT refuses and JSON escapes.
          refusal: refusal === null ? null : JSON.stringify(refusal),
          state: JSON.stringify(state),
          created_at: isoOf(at),
        }),
      ),
    )}`;

  const storage: ActorStorage = {
    commit: (root, command, change, save, after) =>
      Effect.gen(function* () {
        // Not the root's row, which isn't there yet when two start it at once.
        yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${root}, 0))`;
        const target = command?.actor ?? root;
        const saved = yield* listActors(sql`root_id = ${root}
          AND (stop IS NULL OR id = ${root} OR starts_with(${`${target}/`}, id || '/'))`);
        const [handled] = command
          ? yield* listCommands(sql`actor_id = ${command.actor} AND command_id = ${command.id}`)
          : [];
        const { actors, commands, result } = yield* change({ actors: saved, handled });
        if (Arr.isReadonlyArrayNonEmpty(actors)) yield* saveActors(root, actors);
        if (Arr.isReadonlyArrayNonEmpty(commands)) yield* saveCommands(commands);
        yield* save(result);
        yield* sql.afterCommit(after(result));
        return result;
      }).pipe(sql.withTransaction, Effect.orDie),
    get: (id) => Effect.map(listActors(sql`id = ${id}`), ([actor]) => actor),
    history: (id) => listCommands(sql`actor_id = ${id} ORDER BY seq`),
    listOpen: (chart) =>
      listActors(sql`chart = ${chart} AND NOT is_at_end AND stop IS NULL ORDER BY created_at, id`),
    listDue: (by) =>
      listActors(sql`next_timer_at <= ${isoOf(by)} AND stop IS NULL ORDER BY next_timer_at`),
    listRunning: listActors(sql`runs <> '[]' AND stop IS NULL ORDER BY created_at, id`),
    nextTimerAt: (except) =>
      sql<{ readonly at: string | null }>`
        SELECT MIN(next_timer_at) AS at FROM chart_actors
        WHERE next_timer_at IS NOT NULL AND stop IS NULL
          AND NOT ${inJsonList(sql, "id", except)}`.pipe(
        Effect.map(([row]) => (row?.at ? Date.parse(row.at) : undefined)),
        Effect.orDie,
      ),
    stopOtherCode: (code) =>
      sql`UPDATE chart_actors SET stop = ${JSON.stringify({ _tag: "Cancelled" })}
        WHERE stop IS NULL AND NOT is_at_end AND version <> ${code}
          AND NOT starts_with(version, ${`${code}/`})`.pipe(Effect.asVoid, Effect.orDie),
  };
  return {
    ...storage,
    /** An actor and all that ever worked for it, each before those that it started. */
    listTree: (root: string) =>
      sql<ActorRow & { readonly startedAt: string }>`
        SELECT ${sql.literal(ACTOR)}, created_at AS "startedAt" FROM chart_actors
        WHERE root_id = ${root} ORDER BY created_at, id COLLATE "C"`.pipe(
        Effect.map((rows) =>
          rows.map(({ startedAt, ...row }) => ({
            ...actorOf(row),
            startedAt: Date.parse(startedAt),
          })),
        ),
        Effect.orDie,
      ),
    /** What each actor of the tree received, in its order. */
    listTreeCommands: (root: string) =>
      listCommands(sql`actor_id IN (SELECT id FROM chart_actors WHERE root_id = ${root})
        ORDER BY actor_id, seq`),
  };
});

/** The running charts and every command they received, on Node and on Cloudflare alike. */
export class ActorRepository extends Context.Service<
  ActorRepository,
  Effect.Success<typeof make>
>()("t45/engine/ActorRepository") {}
export const layer = Layer.effect(ActorRepository, make);
