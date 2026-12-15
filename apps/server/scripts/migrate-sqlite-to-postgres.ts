#!/usr/bin/env node
/**
 * Copies a legacy T45 SQLite database (such as a backup exported from Cloudflare) into a fresh
 * PostgreSQL database/schema:
 *
 *   DATABASE_URL=postgres://t45:t45@127.0.0.1:5432/t45 \
 *   node apps/server/scripts/migrate-sqlite-to-postgres.ts <source.sqlite> [--schema <name>]
 *
 * All in one transaction, so a failure leaves the target as it was. It brings the target to the
 * schema the SQLite database has (migrations 1 to 4), refusing one that holds data or that a server
 * already brought further, copies its tables with Node's built-in
 * `node:sqlite` reader in batches, with user triggers temporarily disabled, preserving exact row
 * counts, foreign keys, sequences, and collection indexes, and checks every table's row count.
 * Only then does it run the later migrations, so their carry-over turns the imported agents,
 * automations, chats and tickets into programs and executions, as upgrading a server does.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeSqlite from "node:sqlite";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../src/config.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";
import Migration0001 from "../src/persistence/Migrations/001_Initial.ts";
import Migration0002 from "../src/persistence/Migrations/002_PerformanceIndexes.ts";
import Migration0003 from "../src/persistence/Migrations/003_AttachmentSweepIndex.ts";
import Migration0004 from "../src/persistence/Migrations/004_TicketStepDefinitions.ts";
import { prepareDatabase, sslOptionFor, validateSchemaName } from "../src/persistence/Postgres.ts";

const BATCH_ROWS = 2_000;

interface TableSpec {
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
  readonly select?: string;
  readonly jsonbColumns?: ReadonlySet<string>;
  readonly jsonScalarColumns?: ReadonlySet<string>;
  readonly orderBy?: string;
  readonly replaceSeeded?: boolean;
}

/** Parent-first foreign-key order covering every T45 table. */
const TABLES: ReadonlyArray<TableSpec> = [
  {
    name: "organizations",
    columns: ["id", "name", "avatar_color", "avatar_image", "created_at", "updated_at"],
    replaceSeeded: true,
  },
  {
    name: "users",
    columns: [
      "id",
      "role",
      "state",
      "email",
      "display_name",
      "avatar_color",
      "avatar_image",
      "locale",
      "created_at",
      "updated_at",
    ],
  },
  {
    name: "auth_sessions",
    columns: ["session_id", "token_hash", "user_id", "expires_at"],
  },
  {
    name: "capabilities",
    columns: ["id", "definition"],
  },
  {
    name: "skills",
    columns: ["id", "name", "description", "content", "files", "created_at", "updated_at"],
  },
  {
    name: "agents",
    columns: [
      "id",
      "name",
      "instructions",
      "model",
      "fallback_model",
      "last_resort_model",
      "files",
      "network",
      "is_conversational",
      "has_summarizer",
      "is_containerless",
      "creator_user_id",
      "is_published",
      "status",
      "role",
      "created_at",
      "updated_at",
    ],
  },
  {
    name: "agent_capabilities",
    columns: ["agent_id", "capability_id"],
  },
  {
    name: "agent_skills",
    columns: ["agent_id", "skill_id"],
  },
  {
    name: "automations",
    columns: [
      "id",
      "title",
      "prompt",
      "step_context",
      "agent_id",
      "first_phase_title",
      "next_phases",
      "schedule",
      "next_run_at",
      "webhook_token",
      "is_startable_by_agents",
      "result_schema",
      "run_queue",
      "is_archived",
      "created_at",
      "updated_at",
    ],
  },
  {
    name: "collections",
    columns: [
      "id",
      "title",
      "fields",
      "primary_key_field_id",
      "member_user_ids",
      "column_order",
      "layout",
      "is_published",
      "extension",
      "created_at",
      "updated_at",
    ],
    jsonbColumns: new Set(["layout", "extension"]),
    replaceSeeded: true,
  },
  {
    name: "collection_records",
    columns: ["collection_id", "key", "field_values", "created_at", "updated_at"],
    jsonbColumns: new Set(["field_values"]),
  },
  {
    name: "collection_record_secrets",
    columns: ["collection_id", "key", "field_id", "value"],
  },
  {
    name: "collection_record_counts",
    columns: ["collection_id", "count"],
  },
  {
    name: "collection_record_search",
    columns: ["collection_id", "key", "field_values"],
    select:
      "SELECT collection_id, key, json(field_values) AS field_values FROM collection_record_search",
    jsonbColumns: new Set(["field_values"]),
  },
  {
    name: "collection_record_search_state",
    columns: ["collection_id", "after_key"],
  },
  {
    name: "collection_record_text",
    columns: ["collection_id", "key", "body"],
  },
  {
    name: "collection_record_text_state",
    columns: ["collection_id", "after_key", "is_complete"],
  },
  {
    name: "collection_value_index",
    columns: ["collection_id", "field_id", "after_key", "is_complete", "is_removed"],
  },
  {
    name: "collection_record_values",
    columns: ["collection_id", "field_id", "value", "key"],
    jsonScalarColumns: new Set(["value"]),
  },
  {
    name: "collection_value_counts",
    columns: ["collection_id", "field_id", "value", "count"],
    jsonScalarColumns: new Set(["value"]),
  },
  {
    name: "attachments",
    columns: [
      "id",
      "name",
      "mime_type",
      "size_bytes",
      "uploader_id",
      "step_id",
      "collection_id",
      "field_key",
      "blob_key",
      "created_at",
    ],
  },
  {
    name: "chats",
    columns: [
      "id",
      "agent_id",
      "title",
      "status",
      "reports",
      "created_at",
      "updated_at",
      "deleted_at",
    ],
    jsonbColumns: new Set(["reports"]),
  },
  {
    name: "chat_origins",
    columns: ["chat_id", "owner_user_id", "project_id", "step_id", "trigger", "result"],
    jsonbColumns: new Set(["trigger"]),
  },
  {
    name: "chat_attachments",
    columns: ["chat_id", "attachment_id"],
  },
  {
    name: "chat_inputs",
    columns: ["chat_id", "input_id", "ordinal", "payload_json", "created_at"],
  },
  {
    name: "chat_sessions",
    columns: ["chat_id", "session_id", "parent_session_id", "info_json"],
    orderBy: "rowid",
  },
  {
    name: "chat_messages",
    columns: ["chat_id", "session_id", "message_id", "ordinal", "json", "is_live", "committed"],
    orderBy: "rowid",
  },
  {
    name: "workflows",
    columns: ["id", "name", "creator_user_id", "editor_user_ids", "is_archived"],
  },
  {
    name: "workflow_versions",
    columns: ["id", "workflow_id", "number", "revision", "is_frozen", "steps"],
  },
  {
    name: "workflow_attachments",
    columns: ["attachment_id", "workflow_id"],
  },
  {
    name: "projects",
    columns: [
      "id",
      "workflow_id",
      "workflow_version_id",
      "name",
      "admin_user_ids",
      "default_assignees",
      "slug",
      "is_archived",
      "step_history_access",
      "automation_triggers",
    ],
  },
  {
    name: "step_members",
    columns: ["project_id", "step_id", "user_id"],
  },
  {
    name: "tickets",
    columns: [
      "id",
      "project_id",
      "workflow_version_id",
      "title",
      "description",
      "status",
      "creator_user_id",
      "steps",
      "created_at",
    ],
  },
  {
    name: "completed_steps",
    columns: ["step_id", "ticket_id", "snapshot"],
  },
  {
    name: "completed_step_files",
    columns: ["step_id", "attachment_id"],
  },
  {
    name: "step_result_versions",
    columns: ["id", "ticket_id", "step_definition_id", "result_key", "recorded_at", "snapshot"],
    orderBy: "id",
  },
  {
    name: "step_result_inputs",
    columns: ["collection_id", "record_key", "ticket_id", "step_definition_id"],
  },
  {
    name: "workflow_comments",
    columns: ["id", "ticket_id", "step_id", "author_id", "body", "translations", "created_at"],
    orderBy: "rowid",
  },
  {
    name: "workflow_notifications",
    columns: ["id", "user_id", "kind", "project_id", "step_id", "read_at", "created_at"],
    orderBy: "rowid",
  },
  {
    name: "command_log",
    columns: [
      "id",
      "command",
      "user_id",
      "agent_id",
      "chat_id",
      "workflow_id",
      "project_id",
      "ticket_id",
      "step_id",
      "details",
      "created_at",
    ],
    orderBy: "id",
  },
  {
    name: "benchmark_tasks",
    columns: ["id", "definition", "grader"],
  },
  {
    name: "benchmark_runs",
    columns: ["id", "started_at", "status", "comparison", "grader_candidates"],
  },
  {
    name: "benchmark_attempts",
    columns: [
      "run_id",
      "agent_id",
      "model",
      "case_id",
      "result",
      "candidate_transcript",
      "grader_transcript",
    ],
    orderBy: "rowid",
  },
];

const TRIGGERED_TABLES = ["collections", "collection_records", "collection_record_values"] as const;

/** The schema a legacy SQLite database has: the migrations before the execution runtime's. */
const migrateToLegacySchema = Migrator.make({})({
  loader: Migrator.fromRecord({
    "1_Initial": Migration0001,
    "2_PerformanceIndexes": Migration0002,
    "3_AttachmentSweepIndex": Migration0003,
    "4_TicketStepDefinitions": Migration0004,
  }),
});

const stripNull = (value: string) => value.replaceAll("\0", "").replaceAll("\\u0000", "");

const normalizeValue = (spec: TableSpec, column: string, raw: unknown): unknown => {
  if (raw === null || raw === undefined) return null;
  if (spec.jsonScalarColumns?.has(column)) {
    const cleaned = typeof raw === "string" ? raw.replaceAll("\0", "") : raw;
    return stripNull(JSON.stringify(cleaned));
  }
  if (spec.jsonbColumns?.has(column)) {
    return stripNull(String(raw));
  }
  if (typeof raw === "string") return raw.replaceAll("\0", "");
  if (raw instanceof Uint8Array) return raw;
  return raw;
};

const parseArgs = () => {
  const args = process.argv.slice(2);
  let source: string | undefined;
  let schema: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--schema") {
      schema = args[++i];
    } else if (!arg.startsWith("--") && source === undefined) {
      source = arg;
    }
  }
  if (source === undefined)
    throw new Error("Usage: migrate-sqlite-to-postgres.ts <source.sqlite> [--schema <name>]");
  return { source, schema: schema === undefined ? undefined : validateSchemaName(schema) };
};

const program = Effect.gen(function* () {
  const { source, schema } = parseArgs();
  const url = yield* ServerConfig.databaseUrl;
  yield* prepareDatabase(url, schema);

  const client = yield* PgClient.make({
    url,
    ...sslOptionFor(url),
    maxConnections: 4,
    prepare: false,
    connectTimeout: "15 seconds",
    startupParameters: {
      statement_timeout: "0",
      ...(schema !== undefined && schema !== "public" ? { search_path: `"${schema}"` } : {}),
    },
  });

  const sqlite = new NodeSqlite.DatabaseSync(source, { readOnly: true });
  try {
    yield* client.withTransaction(
      Effect.gen(function* () {
        yield* migrateToLegacySchema.pipe(Effect.provideService(SqlClient.SqlClient, client));
        // A server already started on the target ran the later migrations: they would never carry
        // the copied rows over, since a database skips every migration up to the latest it recorded.
        const [latestRow] = yield* client<{ latest: number }>`
          SELECT COALESCE(MAX(migration_id), 0)::int AS latest FROM effect_sql_migrations`;
        const latest = latestRow?.latest ?? 0;
        if (latest > 4) {
          return yield* Effect.die(
            new Error(
              `Target schema is already past the legacy schema (migration ${latest}). Use a fresh database or --schema.`,
            ),
          );
        }

        const existingSqliteTables = new Set(
          sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all()
            .map((r) => String(r["name"])),
        );

        // Check target is empty (other than seeded rows).
        const [existingUsersRow] = yield* client<{ count: number }>`
          SELECT COUNT(*)::int AS count FROM users`;
        const [existingRecordsRow] = yield* client<{ count: number }>`
          SELECT COUNT(*)::int AS count FROM collection_records`;
        const existingUsers = existingUsersRow?.count ?? 0;
        const existingRecords = existingRecordsRow?.count ?? 0;
        if (existingUsers > 0 || existingRecords > 0) {
          return yield* Effect.die(
            new Error(
              `Target schema already contains data (${existingUsers} users, ${existingRecords} records). Use a fresh database or --schema.`,
            ),
          );
        }

        // Drop the trigram GIN index before loading 1M+ text rows and recreate it after for ~10x speed.
        yield* client.unsafe("DROP INDEX IF EXISTS collection_record_text_trgm");
        for (const table of TRIGGERED_TABLES) {
          yield* client.unsafe(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
        }

        const startedAt = yield* Clock.currentTimeMillis;
        try {
          for (const spec of TABLES) {
            if (!existingSqliteTables.has(spec.name)) continue;
            if (spec.replaceSeeded) {
              yield* client.unsafe(`DELETE FROM ${spec.name}`);
            }
            const sourceCols = new Set(
              sqlite
                .prepare(`PRAGMA table_info("${spec.name}")`)
                .all()
                .map((r) => String(r["name"])),
            );
            const columns = spec.columns.filter((c) => sourceCols.has(c));
            const query =
              spec.select ??
              `SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM "${spec.name}"${
                spec.orderBy === undefined ? "" : ` ORDER BY ${spec.orderBy}`
              }`;
            const colList = columns.map((c) => `"${c}"`).join(", ");
            const jsonCols = new Set([
              ...(spec.jsonbColumns ?? []),
              ...(spec.jsonScalarColumns ?? []),
            ]);

            const flushBatch = (batch: ReadonlyArray<Record<string, unknown>>) => {
              const params: Array<unknown> = [];
              const tuples: Array<string> = [];
              for (const row of batch) {
                const placeholders: Array<string> = [];
                for (const col of columns) {
                  params.push(normalizeValue(spec, col, row[col]));
                  const idx = params.length;
                  placeholders.push(jsonCols.has(col) ? `$${idx}::jsonb` : `$${idx}`);
                }
                tuples.push(`(${placeholders.join(", ")})`);
              }
              const sqlText = `INSERT INTO "${spec.name}" (${colList}) VALUES ${tuples.join(", ")}`;
              return client.unsafe(sqlText, params);
            };

            const tableStart = yield* Clock.currentTimeMillis;
            let total = 0;
            let batch: Array<Record<string, unknown>> = [];
            for (const row of sqlite.prepare(query).iterate() as Iterable<
              Record<string, unknown>
            >) {
              batch.push(row);
              if (batch.length >= BATCH_ROWS) {
                yield* flushBatch(batch);
                total += batch.length;
                batch = [];
                if (total % 50_000 === 0) {
                  yield* Console.log(`  ${spec.name}: ${total.toLocaleString()} rows...`);
                }
              }
            }
            if (batch.length > 0) {
              yield* flushBatch(batch);
              total += batch.length;
            }
            if (total > 0) {
              const elapsed = ((yield* Clock.currentTimeMillis) - tableStart) / 1000;
              yield* Console.log(
                `Copied ${spec.name}: ${total.toLocaleString()} rows (${elapsed.toFixed(1)}s)`,
              );
            }
          }

          // Sync serial sequences with imported explicit ids.
          yield* client.unsafe(
            `SELECT setval(pg_get_serial_sequence('step_result_versions', 'id'), COALESCE((SELECT MAX(id) FROM step_result_versions), 1), (SELECT COUNT(*) > 0 FROM step_result_versions))`,
          );
          yield* client.unsafe(
            `SELECT setval(pg_get_serial_sequence('command_log', 'id'), COALESCE((SELECT MAX(id) FROM command_log), 1), (SELECT COUNT(*) > 0 FROM command_log))`,
          );
          yield* Console.log("Populating precomputed chat_messages usage columns...");
          yield* client.unsafe(`
            UPDATE chat_messages m
            SET cost = CASE WHEN jsonb_typeof(parsed.j -> 'cost') = 'number'
                  THEN (parsed.j ->> 'cost')::double precision ELSE 0 END,
                tokens_input = CASE WHEN jsonb_typeof(parsed.j #> '{tokens,input}') = 'number'
                  THEN (parsed.j #>> '{tokens,input}')::double precision ELSE 0 END,
                tokens_output = CASE WHEN jsonb_typeof(parsed.j #> '{tokens,output}') = 'number'
                  THEN (parsed.j #>> '{tokens,output}')::double precision ELSE 0 END,
                tokens_reasoning = CASE WHEN jsonb_typeof(parsed.j #> '{tokens,reasoning}') = 'number'
                  THEN (parsed.j #>> '{tokens,reasoning}')::double precision ELSE 0 END,
                tokens_cache_read = CASE WHEN jsonb_typeof(parsed.j #> '{tokens,cache,read}') = 'number'
                  THEN (parsed.j #>> '{tokens,cache,read}')::double precision ELSE 0 END,
                tokens_cache_write = CASE WHEN jsonb_typeof(parsed.j #> '{tokens,cache,write}') = 'number'
                  THEN (parsed.j #>> '{tokens,cache,write}')::double precision ELSE 0 END
            FROM (
              SELECT chat_id, session_id, message_id, json::jsonb AS j
              FROM chat_messages
              WHERE json LIKE '%"cost"%' OR json LIKE '%"tokens"%'
            ) parsed
            WHERE m.chat_id = parsed.chat_id
              AND m.session_id = parsed.session_id
              AND m.message_id = parsed.message_id
          `);
        } finally {
          for (const table of TRIGGERED_TABLES) {
            yield* client.unsafe(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
          }
        }

        // If the SQLite backup omitted derived text-index rows (as Cloudflare exports do), rebuild them
        // in one set-based pass before creating the GIN trigram index.
        const [textRow] = yield* client.unsafe<{ c: number }>(
          "SELECT COUNT(*)::int AS c FROM collection_record_text",
        );
        const rebuiltText = (textRow?.c ?? 0) === 0;
        if (rebuiltText) {
          const textStart = yield* Clock.currentTimeMillis;
          yield* Console.log("Rebuilding collection_record_text from collection_records...");
          yield* client.unsafe(`
            INSERT INTO collection_record_text (collection_id, key, body)
            SELECT r.collection_id, r.key, string_agg(item #>> '{}', ' ') AS body
            FROM collection_records r
            JOIN collection_search_fields field ON field.collection_id = r.collection_id
            CROSS JOIN LATERAL collection_field_items(r.field_values -> field.field_id) AS item
            WHERE jsonb_typeof(item) IN ('string', 'number')
            GROUP BY r.collection_id, r.key
            HAVING string_agg(item #>> '{}', ' ') IS NOT NULL
          `);
          yield* client.unsafe(`
            INSERT INTO collection_record_text_state (collection_id, after_key, is_complete)
            SELECT searched.collection_id, COALESCE(MAX(r.key), ''), 1
            FROM (SELECT DISTINCT collection_id FROM collection_search_fields) searched
            LEFT JOIN collection_records r ON r.collection_id = searched.collection_id
            GROUP BY searched.collection_id
            ON CONFLICT (collection_id) DO UPDATE
              SET after_key = EXCLUDED.after_key, is_complete = 1
          `);
          const [built] = yield* client.unsafe<{ c: number }>(
            "SELECT COUNT(*)::int AS c FROM collection_record_text",
          );
          yield* Console.log(
            `Rebuilt collection_record_text: ${(built?.c ?? 0).toLocaleString()} rows (${(((yield* Clock.currentTimeMillis) - textStart) / 1000).toFixed(1)}s)`,
          );
        }

        const indexStart = yield* Clock.currentTimeMillis;
        yield* Console.log("Building pg_trgm GIN index on collection_record_text...");
        yield* client.unsafe(
          "CREATE INDEX collection_record_text_trgm ON collection_record_text USING gin (body public.gin_trgm_ops)",
        );
        yield* Console.log(
          `Built GIN index in ${(((yield* Clock.currentTimeMillis) - indexStart) / 1000).toFixed(1)}s`,
        );

        // Verify row counts table-by-table.
        let mismatches = 0;
        for (const spec of TABLES) {
          if (!existingSqliteTables.has(spec.name)) continue;
          if (
            rebuiltText &&
            (spec.name === "collection_record_text" || spec.name === "collection_record_text_state")
          ) {
            continue;
          }
          const srcRow = sqlite.prepare(`SELECT COUNT(*) AS c FROM "${spec.name}"`).get();
          const srcCount = Number(srcRow?.["c"] ?? 0);
          const [dstRow] = yield* client.unsafe<{ c: number }>(
            `SELECT COUNT(*)::int AS c FROM "${spec.name}"`,
          );
          const dstCount = dstRow?.c ?? 0;
          if (srcCount !== dstCount) {
            yield* Console.error(`MISMATCH ${spec.name}: sqlite=${srcCount} postgres=${dstCount}`);
            mismatches += 1;
          }
        }
        if (mismatches > 0) {
          return yield* Effect.die(
            new Error(`Verification failed with ${mismatches} table mismatches.`),
          );
        }
        yield* Console.log("Carrying the imported rows over to this build's schema...");
        yield* runMigrations.pipe(Effect.provideService(SqlClient.SqlClient, client));

        yield* Console.log("Updating planner statistics (ANALYZE)...");
        yield* client.unsafe("ANALYZE");
        yield* Console.log(
          `Migration complete and verified in ${(((yield* Clock.currentTimeMillis) - startedAt) / 1000).toFixed(1)}s.`,
        );
      }),
    );
  } finally {
    sqlite.close();
  }
}).pipe(Effect.scoped, Effect.provide(Reactivity.layer));

program.pipe(Effect.orDie, NodeRuntime.runMain);
