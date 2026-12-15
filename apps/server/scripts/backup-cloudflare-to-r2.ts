#!/usr/bin/env node
/**
 * Backs up an instance's PostgreSQL schema (`src/persistence/Backup.ts`): writes its migration
 * ledger and every table's rows to a gzipped file, uploads that to an R2 bucket, and records the
 * backup, and how many the bucket holds, in a Workers KV namespace. It reads the schema through the
 * Cloudflare server's Worker:
 *
 *   T45_EXPORT_URL=https://<worker> T45_EXPORT_TOKEN=<token> \
 *   T45_BACKUP_S3_ENDPOINT=<url> T45_BACKUP_S3_BUCKET=<name> \
 *   T45_BACKUP_S3_ACCESS_KEY_ID=<id> T45_BACKUP_S3_SECRET_ACCESS_KEY=<secret> \
 *   T45_BACKUP_KV_NAMESPACE_ID=<id> \
 *   node apps/server/scripts/backup-cloudflare-to-r2.ts <directory>
 *
 * or, without `T45_EXPORT_URL`, straight from the database: `DATABASE_URL`, `DATABASE_SCHEMA` when
 * the instance has a schema of its own, and `T45_INSTANCE` to name the backup.
 *
 * The Worker needs the same `T45_EXPORT_TOKEN` secret; Wrangler writes the namespace, as signed in.
 * The copy stays in `<directory>` as `<instance>-<time>.jsonl.gz`, and the bucket holds it as
 * `<instance>/<time>.jsonl.gz`; the namespace holds `<instance>/count`, and `<instance>/<time>` with
 * the copy's last migration and each table's row count. A schema with no tables or no recorded
 * migration is refused, never recorded. Restore a copy with restore-backup.ts.
 *
 * The instance keeps serving while it is read, page by page, so the copy is not one instant: a row
 * written meanwhile may be in it or not. Tables are read children first, so a row's parents are in
 * the copy unless deleted meanwhile; the restore refuses a copy with a broken reference, so take the
 * copy while nothing writes when it must restore for sure.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as PgClient from "@effect/sql-pg/PgClient";
import { AwsClient } from "aws4fetch";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import * as ServerConfig from "../src/config.ts";
import * as Backup from "../src/persistence/Backup.ts";
import { sslOptionFor, validateSchemaName } from "../src/persistence/Postgres.ts";

/** R2 takes parts of one size, all but the last. */
const PART_BYTES = 64 * 1024 * 1024;

const Exported = Schema.Struct({ instance: Schema.String, ...Backup.Shape.fields });
const Page = Schema.Struct({ rows: Schema.Array(Backup.Row) });

/** What the namespace records about a backup. */
const encodeRecord = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      object: Schema.String,
      bytes: Schema.Number,
      migration: Schema.String,
      rows: Schema.Record(Schema.String, Schema.Number),
      startedAt: Schema.String,
      finishedAt: Schema.String,
    }),
  ),
);

/** The instance the Worker serves, read through its export route. */
const readThroughWorker = (url: string) =>
  Effect.gen(function* () {
    const token = yield* Config.Redacted("T45_EXPORT_TOKEN");
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
    const call = <A>(schema: Schema.Codec<A, unknown>, body: unknown) =>
      HttpClientRequest.post(`${url.replace(/\/+$/u, "")}/api/export`).pipe(
        HttpClientRequest.bearerToken(Redacted.value(token)),
        HttpClientRequest.bodyJsonUnsafe(body),
        client.execute,
        Effect.flatMap((response) => response.json),
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.orDie,
      );
    const { instance, ...shape } = yield* call(Exported, { op: "shape" });
    const reader: Backup.Reader<never, never> = {
      shape: Effect.succeed(shape),
      page: (table, after) =>
        Effect.map(call(Page, { op: "page", table: table.name, after }), (page) => page.rows),
    };
    return { instance, reader };
  });

/** The instance whose schema `DATABASE_URL` and `DATABASE_SCHEMA` name, read directly. */
const readDirectly = Effect.gen(function* () {
  const instance = yield* Config.String("T45_INSTANCE");
  const url = yield* Config.Redacted("DATABASE_URL");
  const schema = Option.getOrUndefined(yield* ServerConfig.databaseSchema);
  const client = yield* PgClient.make({
    url,
    ...sslOptionFor(url),
    maxConnections: 1,
    prepare: false,
    ...(schema === undefined || schema === "public"
      ? {}
      : { startupParameters: { search_path: `"${validateSchemaName(schema)}"` } }),
  });
  const reader: Backup.Reader<never, never> = {
    shape: Backup.readShape.pipe(Effect.provideService(SqlClient.SqlClient, client), Effect.orDie),
    page: (table, after) =>
      Backup.readPage(table, after).pipe(
        Effect.provideService(SqlClient.SqlClient, client),
        Effect.orDie,
      ),
  };
  return { instance, reader };
});

const program = Effect.gen(function* () {
  const directory = process.argv[2];
  if (directory === undefined)
    return yield* Effect.die(new Error("Pass the directory to keep the copy in."));
  const endpoint = yield* Config.String("T45_BACKUP_S3_ENDPOINT");
  const bucket = yield* Config.String("T45_BACKUP_S3_BUCKET");
  const accessKeyId = yield* Config.String("T45_BACKUP_S3_ACCESS_KEY_ID");
  const secretAccessKey = yield* Config.Redacted("T45_BACKUP_S3_SECRET_ACCESS_KEY");
  const namespaceId = yield* Config.String("T45_BACKUP_KV_NAMESPACE_ID");
  const exportUrl = yield* Config.String("T45_EXPORT_URL").pipe(Config.option);
  const { instance, reader } = Option.isSome(exportUrl)
    ? yield* readThroughWorker(exportUrl.value)
    : yield* readDirectly;

  const startedAt = DateTime.formatIso(yield* DateTime.now);
  const time = startedAt.replace(/\.\d+Z$/u, "Z").replaceAll(":", "-");
  const path = NodePath.join(directory, `${instance}-${time}.jsonl.gz`);
  const gzip = NodeZlib.createGzip();
  const written = NodeStreamPromises.pipeline(gzip, NodeFS.createWriteStream(path));
  const { ledger, rows } = yield* Backup.writeBackup(reader, (text) =>
    Effect.promise(async () => {
      if (!gzip.write(text)) await new Promise((resolve) => gzip.once("drain", resolve));
    }),
  );
  gzip.end();
  yield* Effect.promise(() => written);
  const last = ledger.at(-1);
  const migration = last === undefined ? "" : `${last.id}_${last.name}`;
  yield* Console.log(`Copied ${Object.keys(rows).length} tables at ${migration} to ${path}.`);

  const s3 = new AwsClient({
    accessKeyId,
    secretAccessKey: Redacted.value(secretAccessKey),
    service: "s3",
    region: "auto",
  });
  const bucketUrl = `${endpoint.replace(/\/+$/u, "")}/${bucket}`;
  // Some connections to the bucket never get past the handshake; a fresh attempt gets through.
  const send = (target: string, init: RequestInit) =>
    Effect.tryPromise(async (signal) => {
      const response = await s3.fetch(`${bucketUrl}/${target}`, { ...init, signal });
      if (!response.ok)
        throw new Error(`The bucket answered ${response.status}: ${await response.text()}`);
      return await response.text().then((text) => ({ text, etag: response.headers.get("etag") }));
    }).pipe(Effect.retry({ times: 5, schedule: Schedule.exponential("1 second") }), Effect.orDie);

  const object = `${instance}/${time}.jsonl.gz`;
  const created = yield* send(`${object}?uploads`, { method: "POST" });
  const uploadId = encodeURIComponent(/<UploadId>(.+?)<\/UploadId>/u.exec(created.text)?.[1] ?? "");
  const file = yield* Effect.promise(() => NodeFS.openAsBlob(path));
  const parts: Array<string> = [];
  for (let start = 0; start < file.size; start += PART_BYTES) {
    const body = yield* Effect.promise(() => file.slice(start, start + PART_BYTES).arrayBuffer());
    const part = parts.length + 1;
    const { etag } = yield* send(`${object}?partNumber=${part}&uploadId=${uploadId}`, {
      method: "PUT",
      body,
    });
    parts.push(`<Part><PartNumber>${part}</PartNumber><ETag>${etag}</ETag></Part>`);
  }
  yield* send(`${object}?uploadId=${uploadId}`, {
    method: "POST",
    body: `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`,
  });
  yield* Console.log(`Uploaded ${object}: ${(file.size / 1e6).toFixed(1)} MB.`);

  let backups = 0;
  let continuation: string | undefined;
  do {
    const query = new URLSearchParams({ "list-type": "2", prefix: `${instance}/` });
    if (continuation !== undefined) query.set("continuation-token", continuation);
    const listed = yield* send(`?${query}`, { method: "GET" });
    backups += listed.text.match(/<Key>/gu)?.length ?? 0;
    continuation = /<NextContinuationToken>(.+?)<\/NextContinuationToken>/u.exec(listed.text)?.[1];
  } while (continuation !== undefined);

  const wrangler = NodePath.join(import.meta.dirname, "../node_modules/.bin/wrangler");
  const put = (key: string, value: string) =>
    Effect.sync(() =>
      NodeChildProcess.execFileSync(
        wrangler,
        ["kv", "key", "put", key, value, "--namespace-id", namespaceId, "--remote"],
        { stdio: ["ignore", "ignore", "inherit"] },
      ),
    );
  const finishedAt = DateTime.formatIso(yield* DateTime.now);
  yield* put(
    `${instance}/${time}`,
    yield* encodeRecord({ object, bytes: file.size, migration, rows, startedAt, finishedAt }),
  );
  yield* put(`${instance}/count`, String(backups));
  yield* Console.log(`Recorded ${instance}/${time}; ${instance} has ${backups} backups.`);
});

program.pipe(
  Effect.scoped,
  Effect.provide([FetchHttpClient.layer, Reactivity.layer]),
  NodeRuntime.runMain,
);
