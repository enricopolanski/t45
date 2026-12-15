/**
 * The database schema, as numbered migrations. Startup runs those a database hasn't recorded, in
 * one transaction, and records them in `effect_sql_migrations`.
 */
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import Migration0001 from "./Migrations/001_Initial.ts";
import Migration0002 from "./Migrations/002_PerformanceIndexes.ts";
import Migration0003 from "./Migrations/003_AttachmentSweepIndex.ts";
import Migration0004 from "./Migrations/004_TicketStepDefinitions.ts";
import Migration0007 from "./Migrations/007_ExecutionRuntime.ts";

/**
 * Append only. The migrator skips every id up to the highest a database has recorded, so a
 * listed migration is never edited, renumbered or removed: change the schema with the next one.
 */
export const migrations = [
  [1, "Initial", Migration0001],
  [2, "PerformanceIndexes", Migration0002],
  [3, "AttachmentSweepIndex", Migration0003],
  [4, "TicketStepDefinitions", Migration0004],
  // 5 and 6 are taken by a deployment that recorded its own; ids only need to grow.
  [7, "ExecutionRuntime", Migration0007],
] as const;

const nameOf = new Map<number, string>(migrations.map(([id, name]) => [id, name]));
const highestId = Math.max(...nameOf.keys());

/**
 * This build's migrations, once the database's record shows this build can run on it. An id above
 * this build's highest, or one it lists under another name, was recorded by another build: the
 * schema isn't the one this build's migrations were written for, and the migrator would skip the
 * ones it needs. Ids below its highest that it doesn't list, as another deployment's own, are no
 * concern of it. Read in the migrator's transaction, under its lock, before any migration runs.
 */
const loader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const recorded = yield* sql<{ readonly id: number; readonly name: string }>`SELECT
    migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id`.pipe(Effect.orDie);
  const foreign = recorded
    .filter(({ id, name }) => id > highestId || (nameOf.get(id) ?? name) !== name)
    .map(({ id, name }) => `${id}_${name}`);
  if (foreign.length > 0)
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `Another build of T45 migrated this database: it records ${foreign.join(", ")}, which this build doesn't have, so this build can't run on it. Restore the backup taken before that build first started on this database, then start this build.`,
    });
  return yield* Migrator.fromRecord(
    Object.fromEntries(migrations.map(([id, name, migration]) => [`${id}_${name}`, migration])),
  );
});

const migrate = Migrator.make({});

/** Brings the database to this build's schema. Runs before anything else reads it. */
export const runMigrations = Effect.gen(function* () {
  const ran = yield* migrate({ loader });
  yield* ran.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log("Migrated the database", {
        migrations: ran.map(([id, name]) => `${id}_${name}`),
      });
});
