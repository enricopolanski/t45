// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as PgClient from "@effect/sql-pg/PgClient";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { runMigrations } from "./Migrations.ts";

/** Advisory lock key serializing extension creation across concurrent startups and test workers. */
const EXTENSION_LOCK_KEY = 745_001;

const SCHEMA_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/u;

export const validateSchemaName = (schema: string): string => {
  if (!SCHEMA_IDENTIFIER.test(schema))
    throw new Error(`Invalid PostgreSQL schema identifier: ${schema}`);
  return schema;
};

/**
 * Matches libpq semantics for `sslmode=require` (encrypt without CA verification, needed by
 * managed PostgreSQL providers with private CAs such as Scaleway), while preserving strict CA
 * verification for `verify-ca` and `verify-full`.
 */
export const sslOptionFor = (url: Redacted.Redacted) => {
  try {
    const parsed = new URL(Redacted.value(url));
    if (parsed.searchParams.get("sslmode") === "require") {
      return { ssl: { rejectUnauthorized: false } } as const;
    }
  } catch {
    // Let PgClient surface URL validation errors.
  }
  return {};
};

/** Maps an instance identifier of any valid length to a deterministic PostgreSQL schema name. */
export const schemaNameFor = (prefix: string, id: string): string => {
  const safe = id
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 32);
  const hash = NodeCrypto.createHash("sha256").update(id).digest("hex").slice(0, 12);
  return validateSchemaName(`${prefix}_${safe || "x"}_${hash}`);
};

const runAdmin = <A, E>(
  url: Redacted.Redacted,
  effect: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    PgClient.makeClient({ url, prepare: false, ...sslOptionFor(url) }).pipe(
      Effect.flatMap(effect),
      Effect.provide(Reactivity.layer),
    ),
  );

/** Ensures required extensions and optional schema exist before connecting the pool. */
export const prepareDatabase = (url: Redacted.Redacted, schema?: string) =>
  runAdmin(url, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SELECT pg_advisory_xact_lock(${EXTENSION_LOCK_KEY})`;
        yield* sql.unsafe(`CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public`);
        if (schema !== undefined && schema !== "public") {
          const safe = validateSchemaName(schema);
          yield* sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "${safe}"`);
        }
      }),
    ),
  );

const dropSchema = (url: Redacted.Redacted, schema: string) => {
  const safe = validateSchemaName(schema);
  return runAdmin(url, (sql) => sql.unsafe(`DROP SCHEMA IF EXISTS "${safe}" CASCADE`)).pipe(
    Effect.asVoid,
  );
};

export interface PostgresLayerOptions {
  readonly schema?: string | undefined;
  readonly minConnections?: number | undefined;
  readonly maxConnections?: number | undefined;
  readonly prepare?: boolean | undefined;
  readonly idleTimeout?: Duration.Input | undefined;
  readonly connectionTTL?: Duration.Input | undefined;
  readonly connectTimeout?: Duration.Input | undefined;
}

/** Connects to PostgreSQL, ensures schema/extensions, and runs pending migrations. */
export const layerFromUrl = (url: Redacted.Redacted, options: PostgresLayerOptions = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const schema = options.schema === undefined ? undefined : validateSchemaName(options.schema);
      yield* prepareDatabase(url, schema);
      const clientLayer = PgClient.layer({
        url,
        ...sslOptionFor(url),
        ...(options.minConnections === undefined ? {} : { minConnections: options.minConnections }),
        maxConnections: options.maxConnections ?? 10,
        ...(options.prepare === undefined ? {} : { prepare: options.prepare }),
        ...(options.idleTimeout === undefined ? {} : { idleTimeout: options.idleTimeout }),
        ...(options.connectionTTL === undefined ? {} : { connectionTTL: options.connectionTTL }),
        ...(options.connectTimeout === undefined ? {} : { connectTimeout: options.connectTimeout }),
        ...(schema !== undefined && schema !== "public"
          ? { startupParameters: { search_path: `"${schema}"` } }
          : {}),
      });
      return Layer.effectDiscard(runMigrations).pipe(Layer.provideMerge(clientLayer));
    }),
  );

/**
 * A disposable PostgreSQL schema scoped to the layer's lifetime: dropped on scope exit.
 * Used by tests and isolated benchmark attempts.
 */
export const layerDisposable = (
  url: Redacted.Redacted,
  prefix = "t45_tmp",
  maxConnections = 2,
  options: Omit<PostgresLayerOptions, "schema" | "maxConnections"> = {},
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const schema = validateSchemaName(`${prefix}_${NodeCrypto.randomBytes(8).toString("hex")}`);
      yield* Effect.addFinalizer(() => dropSchema(url, schema).pipe(Effect.ignore));
      return layerFromUrl(url, { ...options, schema, maxConnections });
    }),
  );

/** A fresh isolated PostgreSQL schema per test build, dropped automatically when the test ends. */
export const testLayer = Layer.unwrap(
  Effect.sync(() => {
    const raw =
      process.env["TEST_DATABASE_URL"] ??
      process.env["DATABASE_URL"] ??
      ServerConfig.DEFAULT_DATABASE_URL;
    return layerDisposable(Redacted.make(raw), "t45_test", 2);
  }),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const url = yield* ServerConfig.databaseUrl;
    const explicitSchema = yield* ServerConfig.databaseSchema;
    const toolInstance = yield* ServerConfig.toolInstance;
    const schema = Option.isSome(explicitSchema)
      ? explicitSchema.value
      : toolInstance.length > 0
        ? schemaNameFor("t45_inst", toolInstance)
        : undefined;
    return layerFromUrl(url, { schema });
  }),
);
