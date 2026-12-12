/**
 * The database schema, as numbered migrations. Startup runs those a database hasn't recorded, in
 * one transaction, and records them in `effect_sql_migrations`.
 */
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";

import Migration0001 from "./Migrations/001_Initial.ts";
import Migration0002 from "./Migrations/002_PerformanceIndexes.ts";
import Migration0003 from "./Migrations/003_AttachmentSweepIndex.ts";
import Migration0004 from "./Migrations/004_TicketStepDefinitions.ts";
import Migration0005 from "./Migrations/005_WorkflowExecutions.ts";
import Migration0006 from "./Migrations/006_ScheduleAuthority.ts";
import Migration0007 from "./Migrations/007_ChatExecutions.ts";
import Migration0008 from "./Migrations/008_ProgramExecutions.ts";
import Migration0009 from "./Migrations/009_CalculationInputs.ts";
import Migration0010 from "./Migrations/010_AutomationActors.ts";
import Migration0011 from "./Migrations/011_ProgramMemberships.ts";
import Migration0013 from "./Migrations/013_WorkflowTriggers.ts";
import Migration0012 from "./Migrations/012_ProgramDelegation.ts";

/**
 * Append only. The migrator skips every id up to the highest a database has recorded, so a
 * listed migration is never edited, renumbered or removed: change the schema with the next one.
 */
const migrations = [
  [1, "Initial", Migration0001],
  [2, "PerformanceIndexes", Migration0002],
  [3, "AttachmentSweepIndex", Migration0003],
  [4, "TicketStepDefinitions", Migration0004],
  [5, "WorkflowExecutions", Migration0005],
  [6, "ScheduleAuthority", Migration0006],
  [7, "ChatExecutions", Migration0007],
  [8, "ProgramExecutions", Migration0008],
  [9, "CalculationInputs", Migration0009],
  [10, "AutomationActors", Migration0010],
  [11, "ProgramMemberships", Migration0011],
  [12, "ProgramDelegation", Migration0012],
  [13, "WorkflowTriggers", Migration0013],
] as const;

const migrate = Migrator.make({});

const apply = (entries: ReadonlyArray<(typeof migrations)[number]>) =>
  migrate({
    loader: Migrator.fromRecord(
      Object.fromEntries(entries.map(([id, name, migration]) => [`${id}_${name}`, migration])),
    ),
  });

/** SQLite backups match the initial schema. Later migrations must see their rows when they run. */
export const initializeSqliteImport = Effect.gen(function* () {
  const ran = yield* apply([migrations[0]]);
  if (ran.length === 0)
    return yield* Effect.die(new Error("SQLite import requires a fresh database or schema."));
});

/** Brings the database to this build's schema. Runs before anything else reads it. */
export const runMigrations = Effect.gen(function* () {
  const ran = yield* apply(migrations);
  yield* ran.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log("Migrated the database", {
        migrations: ran.map(([id, name]) => `${id}_${name}`),
      });
});
