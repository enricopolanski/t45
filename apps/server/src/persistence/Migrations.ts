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
import Migration0005 from "./Migrations/005_ChartActors.ts";
import Migration0006 from "./Migrations/006_ChartAutomations.ts";
import Migration0007 from "./Migrations/007_ChartAutomationChats.ts";
import Migration0008 from "./Migrations/008_DataTypes.ts";
import Migration0009 from "./Migrations/009_CollectionDataTypes.ts";
import Migration0010 from "./Migrations/010_ChartRuns.ts";
import Migration0011 from "./Migrations/011_WebsiteLogins.ts";
import Migration0012 from "./Migrations/012_WebsiteLoginDetails.ts";
import Migration0013 from "./Migrations/013_StuckPages.ts";

/**
 * Append only. The migrator skips every id up to the highest a database has recorded, so a
 * listed migration is never edited, renumbered or removed: change the schema with the next one.
 */
const migrations = [
  [1, "Initial", Migration0001],
  [2, "PerformanceIndexes", Migration0002],
  [3, "AttachmentSweepIndex", Migration0003],
  [4, "TicketStepDefinitions", Migration0004],
  [5, "ChartActors", Migration0005],
  [6, "ChartAutomations", Migration0006],
  [7, "ChartAutomationChats", Migration0007],
  [8, "DataTypes", Migration0008],
  [9, "CollectionDataTypes", Migration0009],
  [10, "ChartRuns", Migration0010],
  [11, "WebsiteLogins", Migration0011],
  [12, "WebsiteLoginDetails", Migration0012],
  [13, "StuckPages", Migration0013],
] as const;

const migrate = Migrator.make({});

/** Brings the database to this build's schema. Runs before anything else reads it. */
export const runMigrations = Effect.gen(function* () {
  const ran = yield* migrate({
    loader: Migrator.fromRecord(
      Object.fromEntries(migrations.map(([id, name, migration]) => [`${id}_${name}`, migration])),
    ),
  });
  yield* ran.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log("Migrated the database", {
        migrations: ran.map(([id, name]) => `${id}_${name}`),
      });
});
