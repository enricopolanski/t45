#!/usr/bin/env node
/**
 * Restores a backup that backup-cloudflare-to-r2.ts took into an empty PostgreSQL schema:
 *
 *   DATABASE_URL=<url> [DATABASE_SCHEMA=<schema>] \
 *   node apps/server/scripts/restore-backup.ts <instance>-<time>.jsonl.gz
 *
 * The schema must hold nothing yet: a new database, or a new `DATABASE_SCHEMA`. This build's
 * migrations make the backup's schema, exactly those its ledger records; a backup that records a
 * migration this build doesn't have, or has under another name, is refused. Then every table gets
 * its rows, references are checked, and each table's row count and digest are compared with the
 * backup's, all in one transaction: on any difference nothing stays. A Cloudflare instance reads
 * its database's default schema, so restore its backup without `DATABASE_SCHEMA` and point its
 * Hyperdrive config at the database. The instance's next start runs this build's later migrations.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { fromReadable } from "@effect/platform-node/NodeStream";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../src/config.ts";
import * as Backup from "../src/persistence/Backup.ts";
import { prepareDatabase, sslOptionFor, validateSchemaName } from "../src/persistence/Postgres.ts";

const program = Effect.gen(function* () {
  const source = process.argv[2];
  if (source === undefined) return yield* Effect.die(new Error("Pass the backup to restore."));
  const url = yield* Config.Redacted("DATABASE_URL");
  const schema = Option.getOrUndefined(yield* ServerConfig.databaseSchema);
  yield* prepareDatabase(url, schema);
  const client = yield* PgClient.make({
    url,
    ...sslOptionFor(url),
    maxConnections: 1,
    prepare: false,
    startupParameters: {
      statement_timeout: "0",
      ...(schema === undefined || schema === "public"
        ? {}
        : { search_path: `"${validateSchemaName(schema)}"` }),
    },
  });
  const lines = fromReadable({
    // Either stream's error ends the last one, which the restore reads.
    evaluate: () =>
      NodeStream.pipeline(NodeFS.createReadStream(source), NodeZlib.createGunzip(), () => {}),
  }).pipe(Stream.decodeText, Stream.splitLines);
  const { ledger, rows } = yield* Backup.restore(lines).pipe(
    Effect.provideService(SqlClient.SqlClient, client),
  );
  const last = ledger.at(-1);
  const total = Object.values(rows).reduce((sum, count) => sum + count, 0);
  yield* Console.log(
    `Restored ${Object.keys(rows).length} tables, ${total} rows, at ${last?.id}_${last?.name}: every table matches the backup.`,
  );
});

program.pipe(Effect.scoped, Effect.provide(Reactivity.layer), NodeRuntime.runMain);
