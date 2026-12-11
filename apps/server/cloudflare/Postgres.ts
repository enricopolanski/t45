import * as Redacted from "effect/Redacted";

import * as Postgres from "../src/persistence/Postgres.ts";

const HYPERDRIVE_OPTIONS = {
  prepare: false,
  idleTimeout: "4 minutes",
  connectionTTL: "10 minutes",
} as const;

/**
 * Connects the Durable Object to PostgreSQL through Cloudflare Hyperdrive.
 * Prepared statements are disabled because Hyperdrive pools connections per transaction.
 * Keeping two warm connections avoids cold TCP + SCRAM auth handshakes after short pauses.
 */
export const layer = (hyperdrive: Hyperdrive, schema?: string) =>
  Postgres.layerFromUrl(Redacted.make(hyperdrive.connectionString), {
    ...HYPERDRIVE_OPTIONS,
    schema,
    minConnections: 2,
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
