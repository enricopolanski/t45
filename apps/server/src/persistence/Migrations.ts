/**
 * The database schema, as numbered migrations. Startup runs those a database hasn't recorded, in
 * one transaction, and records them in `effect_sql_migrations`.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import Migration0001 from "./Migrations/001_Initial.ts";
import Migration0002 from "./Migrations/002_AgentCapabilities.ts";
import Migration0003 from "./Migrations/003_ChatReports.ts";
import Migration0004 from "./Migrations/004_Collections.ts";
import Migration0005 from "./Migrations/005_UrlFieldValues.ts";
import Migration0006 from "./Migrations/006_CollectionColumnOrder.ts";
import Migration0007 from "./Migrations/007_CollectionLayout.ts";
import Migration0008 from "./Migrations/008_CollectionPublication.ts";
import Migration0009 from "./Migrations/009_CompletedStepHistory.ts";
import Migration0010 from "./Migrations/010_UserLocale.ts";
import Migration0011 from "./Migrations/011_AutomationTriggers.ts";
import Migration0012 from "./Migrations/012_AutomationStepContext.ts";
import Migration0013 from "./Migrations/013_AutomationNext.ts";
import Migration0014 from "./Migrations/014_AutomationFollowUp.ts";
import Migration0015 from "./Migrations/015_TicketCreator.ts";
import Migration0016 from "./Migrations/016_AutomationPhases.ts";
import Migration0017 from "./Migrations/017_CollectionExtensions.ts";
import Migration0018 from "./Migrations/018_CollectionRecordSearch.ts";
import Migration0019 from "./Migrations/019_AttachmentBlobs.ts";
import Migration0023 from "./Migrations/023_StepResultStorage.ts";
import Migration0024 from "./Migrations/024_WorkflowAttachments.ts";
import Migration0025 from "./Migrations/025_StepResultInputBindings.ts";
import Migration0026 from "./Migrations/026_AutomationPhaseTitles.ts";
import Migration0027 from "./Migrations/027_Actors.ts";
import Migration0028 from "./Migrations/028_AccessTokens.ts";
import Migration0029 from "./Migrations/029_RunReports.ts";
import Migration0030 from "./Migrations/030_AgentSummarizer.ts";
import Migration0031 from "./Migrations/031_RunReportLanguages.ts";
import Migration0032 from "./Migrations/032_CollectionRecordText.ts";
import Migration0033 from "./Migrations/033_CommentLanguages.ts";
import Migration0034 from "./Migrations/034_ApiKeys.ts";
import Migration0035 from "./Migrations/035_AgentFallbackModels.ts";
import Migration0036 from "./Migrations/036_AutomationSchedules.ts";
import Migration0037 from "./Migrations/037_AgentContainerless.ts";
import Migration0038 from "./Migrations/038_Benchmarks.ts";
import Migration0039 from "./Migrations/039_BenchmarkAgents.ts";
import Migration0040 from "./Migrations/040_CollectionValueIndex.ts";
import Migration0041 from "./Migrations/041_AutomationStartableByAgents.ts";
import Migration0042 from "./Migrations/042_RunResults.ts";
import Migration0043 from "./Migrations/043_RunQueues.ts";
import Migration0044 from "./Migrations/044_StepChats.ts";

/**
 * Append only. The migrator skips every id up to the highest a database has recorded, so a
 * listed migration is never edited, renumbered or removed: change the schema with the next one.
 */
const migrations = [
  [1, "Initial", Migration0001],
  [2, "AgentCapabilities", Migration0002],
  [3, "ChatReports", Migration0003],
  [4, "Collections", Migration0004],
  [5, "UrlFieldValues", Migration0005],
  [6, "CollectionColumnOrder", Migration0006],
  [7, "CollectionLayout", Migration0007],
  [8, "CollectionPublication", Migration0008],
  [9, "CompletedStepHistory", Migration0009],
  [10, "UserLocale", Migration0010],
  [11, "AutomationTriggers", Migration0011],
  [12, "AutomationStepContext", Migration0012],
  [13, "AutomationNext", Migration0013],
  [14, "AutomationFollowUp", Migration0014],
  [15, "TicketCreator", Migration0015],
  [16, "AutomationPhases", Migration0016],
  [17, "CollectionExtensions", Migration0017],
  [18, "CollectionRecordSearch", Migration0018],
  [19, "AttachmentBlobs", Migration0019],
  [23, "StepResultStorage", Migration0023],
  [24, "WorkflowAttachments", Migration0024],
  [25, "StepResultInputBindings", Migration0025],
  [26, "AutomationPhaseTitles", Migration0026],
  [27, "Actors", Migration0027],
  [28, "AccessTokens", Migration0028],
  [29, "RunReports", Migration0029],
  [30, "AgentSummarizer", Migration0030],
  [31, "RunReportLanguages", Migration0031],
  [32, "CollectionRecordText", Migration0032],
  [33, "CommentLanguages", Migration0033],
  [34, "ApiKeys", Migration0034],
  [35, "AgentFallbackModels", Migration0035],
  [36, "AutomationSchedules", Migration0036],
  [37, "AgentContainerless", Migration0037],
  [38, "Benchmarks", Migration0038],
  [39, "BenchmarkAgents", Migration0039],
  [40, "CollectionValueIndex", Migration0040],
  [41, "AutomationStartableByAgents", Migration0041],
  [42, "RunResults", Migration0042],
  [43, "RunQueues", Migration0043],
  [44, "StepChats", Migration0044],
] as const;

class PremigrationDatabaseError extends Schema.TaggedError<PremigrationDatabaseError>()(
  "PremigrationDatabaseError",
  {},
) {
  override get message(): string {
    return "This database predates migrations; move it aside to start fresh.";
  }
}

const migrate = Migrator.make({});

/** Brings the database to this build's schema. Runs before anything else reads it. */
export const runMigrations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fingerprinted = yield* sql`SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name = 'schema_fingerprint'`;
  if (fingerprinted.length > 0) return yield* new PremigrationDatabaseError();
  // SQLite ignores this pragma in the migrations' transaction; table rebuilds need it off.
  yield* sql`PRAGMA foreign_keys = OFF`;
  const ran = yield* migrate({
    loader: Migrator.fromRecord(
      Object.fromEntries(migrations.map(([id, name, migration]) => [`${id}_${name}`, migration])),
    ),
  });
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* ran.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log("Migrated the database", {
        migrations: ran.map(([id, name]) => `${id}_${name}`),
      });
});
