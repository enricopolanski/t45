import * as Redacted from "effect/Redacted";

import * as Postgres from "../src/persistence/Postgres.ts";

const HYPERDRIVE_OPTIONS = {
  prepare: false,
  idleTimeout: "30 seconds",
  connectionTTL: "5 minutes",
} as const;

/**
 * Connects the Durable Object to PostgreSQL through Cloudflare Hyperdrive.
 * Prepared statements are disabled because Hyperdrive pools connections per transaction.
 */
export const layer = (hyperdrive: Hyperdrive, schema?: string) =>
  Postgres.layerFromUrl(Redacted.make(hyperdrive.connectionString), {
    ...HYPERDRIVE_OPTIONS,
    schema,
    maxConnections: 15,
  });

/** Disposable PostgreSQL schema for an isolated benchmark attempt. */
export const layerDisposable = (hyperdrive: Hyperdrive) =>
  Postgres.layerDisposable(
    Redacted.make(hyperdrive.connectionString),
    "t45_bench",
    2,
    HYPERDRIVE_OPTIONS,
  );
