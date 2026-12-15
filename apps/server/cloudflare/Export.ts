import * as PgClient from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as Backup from "../src/persistence/Backup.ts";

/**
 * Reading the instance's PostgreSQL schema out through Hyperdrive, page by page, for
 * `scripts/backup-cloudflare-to-r2.ts`. It only reads, so the instance keeps serving meanwhile. A
 * page names its table, whose columns come from the schema itself, not from the request.
 */
export type ExportRequest =
  | { readonly op: "shape" }
  | { readonly op: "page"; readonly table: string; readonly after: Backup.Row | null };

export const exportDatabase = (hyperdrive: Hyperdrive, instance: string, request: ExportRequest) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const shape = yield* Backup.readShape;
      if (request.op === "shape") return { instance, ...shape };
      const table = shape.tables.find((candidate) => candidate.name === request.table);
      if (table === undefined) return yield* Effect.die(new Error(`No table ${request.table}.`));
      return { rows: yield* Backup.readPage(table, request.after) };
    }).pipe(
      // Hyperdrive pools connections per transaction, so statements are never prepared by name.
      Effect.provide(
        PgClient.layer({
          url: Redacted.make(hyperdrive.connectionString),
          prepare: false,
          maxConnections: 1,
        }),
      ),
    ),
  );
