/**
 * Backups of an instance's PostgreSQL schema: its migration ledger and every table's rows, read
 * page by page in primary key order, and restored into an empty schema. The Worker reads one out
 * through `cloudflare/Export.ts`, `scripts/backup-cloudflare-to-r2.ts` writes it to a file, and
 * `scripts/restore-backup.ts` restores it.
 *
 * A backup is lines of JSON: a header with the ledger and each table's columns, types and primary
 * key, then each table's rows, every value as the text PostgreSQL prints for its type, which casting
 * back to that type restores exactly. A line with the table's row count and digest closes each one.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { migrations } from "./Migrations.ts";

const TableShape = Schema.Struct({
  name: Schema.String,
  columns: Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String })),
  /** The primary key's columns, in key order: pages follow it. */
  key: Schema.Array(Schema.String),
});
export type TableShape = typeof TableShape.Type;

/** A schema's recorded migrations, and its tables, each before the tables it references. */
export const Shape = Schema.Struct({
  ledger: Schema.Array(Schema.Struct({ id: Schema.Number, name: Schema.String })),
  tables: Schema.Array(TableShape),
});
export type Shape = typeof Shape.Type;

/** A row as it travels: each value as PostgreSQL prints it for its column's type, or null. */
export const Row = Schema.Array(Schema.NullOr(Schema.String));
export type Row = typeof Row.Type;

const FORMAT = "t45-postgres-backup/1";
const Header = Schema.Struct({ format: Schema.Literal(FORMAT), ...Shape.fields });
const TableEnd = Schema.Struct({
  table: Schema.String,
  rows: Schema.Number,
  digest: Schema.String,
});
const encodeHeader = Schema.encodeSync(Schema.fromJsonString(Header));
const encodeRow = Schema.encodeSync(Schema.fromJsonString(Row));
const encodeRows = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Row)));
const encodeTableEnd = Schema.encodeSync(Schema.fromJsonString(TableEnd));
const encodeShape = Schema.encodeSync(Schema.fromJsonString(Shape));
const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(Header));
const decodeLine = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Union([Row, TableEnd])));

/** The migrator's own table: the backup carries it as the ledger, and the restore's migrations make it. */
const LEDGER = "effect_sql_migrations";

/**
 * A page's size in rows, and roughly in bytes: text and bytea count their length, other types
 * their stored size, which for compressed JSON is less than its text. A larger row travels alone.
 */
const PAGE_ROWS = 5000;
const PAGE_BYTES = 4 * 1024 * 1024;

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The key of `row` in `table`, where the next page starts. */
const keyOf = (table: TableShape, row: Row) =>
  table.key.map((name) => row[table.columns.findIndex((column) => column.name === name)] ?? null);

/** Each table before those it references, so a copy read in this order holds a row's parents. */
const sortChildrenFirst = (
  tables: ReadonlyArray<TableShape>,
  references: ReadonlyArray<{ readonly child: string; readonly parent: string }>,
) => {
  const unvisited = new Map(tables.map((table) => [table.name, table]));
  const parentsFirst: Array<TableShape> = [];
  const visit = (table: TableShape | undefined) => {
    if (table === undefined || !unvisited.delete(table.name)) return;
    for (const { parent } of references.filter((reference) => reference.child === table.name))
      visit(unvisited.get(parent));
    parentsFirst.push(table);
  };
  for (const table of tables) visit(table);
  return parentsFirst.toReversed();
};

/** The ledger and tables of the connection's schema, its first on the search path. */
export const readShape = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ tableName: string; name: string; type: string }>`
    SELECT c.relname AS "tableName", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE n.nspname = current_schema() AND c.relkind = 'r'
    ORDER BY c.relname, a.attnum`;
  const keys = yield* sql<{ tableName: string; name: string }>`
    SELECT c.relname AS "tableName", a.attname AS name
    FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(number, position)
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.number
    WHERE n.nspname = current_schema() AND i.indisprimary
    ORDER BY c.relname, k.position`;
  const references = yield* sql<{ child: string; parent: string }>`
    SELECT c.relname AS child, p.relname AS parent
    FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND k.contype = 'f'`;
  const names = [...new Set(columns.map((column) => column.tableName))];
  const tables = names
    .filter((name) => name !== LEDGER)
    .map((name): TableShape => {
      const key = keys.filter((column) => column.tableName === name).map((column) => column.name);
      if (key.length === 0) throw new Error(`Table ${name} has no primary key to read it by.`);
      const own = columns.filter((column) => column.tableName === name);
      return { name, columns: own.map(({ name, type }) => ({ name, type })), key };
    });
  const ledger = names.includes(LEDGER)
    ? yield* sql<{ id: number; name: string }>`
        SELECT migration_id AS id, name FROM ${sql(LEDGER)} ORDER BY migration_id`
    : [];
  return { ledger, tables: sortChildrenFirst(tables, references) } satisfies Shape;
});

/**
 * The rows of `table` after the key `after`, in key order: up to PAGE_ROWS, and no more than
 * PAGE_BYTES past the first row. Each value comes as its type's text.
 */
export const readPage = (table: TableShape, after: Row | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Qualified, so ORDER BY never takes a key column for an output name.
    const key = table.key.map((name) => `t.${quoteName(name)}`).join(", ");
    const typeOf = (name: string) => table.columns.find((column) => column.name === name)?.type;
    const where =
      after === null
        ? ""
        : `WHERE (${key}) > (${table.key.map((name, index) => `$${index + 1}::${typeOf(name)}`).join(", ")})`;
    const values = table.columns.map((column, index) => `t.${quoteName(column.name)} AS v${index}`);
    // Sizes PostgreSQL knows without reading a large value out of its TOAST table, and text only for
    // the rows the page keeps: a page of a few large rows doesn't read the thousands it looks past.
    const sizes = table.columns.map(
      (column) =>
        `coalesce(${column.type === "text" || column.type === "bytea" ? "octet_length" : "pg_column_size"}(t.${quoteName(column.name)}), 0)`,
    );
    // A time prints in the session's time zone and date style; pinned, the restore's session reads
    // the same text as the backup's, wherever each database runs.
    const rows = yield* sql.withTransaction(
      Effect.andThen(
        sql`SELECT set_config('TimeZone', 'UTC', true), set_config('DateStyle', 'ISO', true)`,
        sql.unsafe(
          `SELECT ${table.columns.map((_column, index) => `v${index}::text`).join(", ")} FROM (
            SELECT ${values.join(", ")}, row_number() OVER page AS n, sum(${sizes.join(" + ")}) OVER page AS bytes
            FROM ${quoteName(table.name)} AS t ${where}
            WINDOW page AS (ORDER BY ${key}) ORDER BY ${key} LIMIT ${PAGE_ROWS}
          ) AS rows WHERE n = 1 OR bytes <= ${PAGE_BYTES} ORDER BY n`,
          after ?? [],
        ).values,
      ),
    );
    return rows as ReadonlyArray<Row>;
  });

/** Where a backup reads a schema from: directly, or through the Worker's export route. */
export interface Reader<E, R> {
  readonly shape: Effect.Effect<Shape, E, R>;
  readonly page: (table: TableShape, after: Row | null) => Effect.Effect<ReadonlyArray<Row>, E, R>;
}

/** Reading through the connection's own schema. */
const directReader = { shape: readShape, page: readPage };

/**
 * A table's digest: the sum of its rows' SHA-256, so it doesn't depend on the order rows come in,
 * which each database's collation decides.
 */
const addToDigest = (digest: bigint, line: string) =>
  (digest + BigInt(`0x${NodeCrypto.createHash("sha256").update(line).digest("hex")}`)) % 2n ** 256n;

/**
 * Every row of `table` read through `reader`, page by page, as the lines a backup holds, and the
 * table's row count and digest.
 */
const readTable = <E, R, E2, R2>(
  reader: Reader<E, R>,
  table: TableShape,
  onPage: (lines: ReadonlyArray<string>) => Effect.Effect<void, E2, R2>,
) =>
  Effect.gen(function* () {
    let after: Row | null = null;
    let rows = 0;
    let digest = 0n;
    while (true) {
      const page = yield* reader.page(table, after);
      const last = page.at(-1);
      if (last === undefined)
        return { table: table.name, rows, digest: digest.toString(16).padStart(64, "0") };
      const lines = page.map((row) => encodeRow(row));
      yield* onPage(lines);
      rows += page.length;
      for (const line of lines) digest = addToDigest(digest, line);
      after = keyOf(table, last);
    }
  });

/**
 * Writes a backup of the schema `reader` reads, line by line, and returns its ledger and each
 * table's row count. It refuses a schema with no tables or no recorded migration: there would be
 * nothing to restore.
 */
export const writeBackup = <E, R, E2, R2>(
  reader: Reader<E, R>,
  write: (text: string) => Effect.Effect<void, E2, R2>,
) =>
  Effect.gen(function* () {
    const shape = yield* reader.shape;
    if (shape.tables.length === 0 || shape.ledger.length === 0)
      return yield* Effect.die(
        new Error(
          `The schema has ${shape.tables.length} tables and ${shape.ledger.length} recorded migrations: there is nothing to back up.`,
        ),
      );
    yield* write(`${encodeHeader({ format: FORMAT, ...shape })}\n`);
    const rows: Record<string, number> = {};
    for (const table of shape.tables) {
      const end = yield* readTable(reader, table, (lines) =>
        write(lines.map((line) => `${line}\n`).join("")),
      );
      yield* write(`${encodeTableEnd(end)}\n`);
      rows[table.name] = end.rows;
    }
    return { ledger: shape.ledger, rows };
  });

/** Text that compares two shapes whatever order their tables come in. */
const encodeComparable = (shape: Shape) =>
  encodeShape({
    ledger: shape.ledger,
    tables: shape.tables.toSorted((a, b) => (a.name < b.name ? -1 : 1)),
  });

/**
 * Makes the connection's empty schema the backup's: runs this build's migrations the backup's
 * ledger records, and those alone, then checks the tables they made are the backup's. The rows the
 * migrations seed go, triggers stay off and foreign keys come off until the rows are in: it returns
 * those foreign keys.
 */
const prepareSchema = (header: Shape) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const existing = yield* sql<{ name: string }>`
      SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')`;
    if (existing.length > 0)
      return yield* Effect.die(
        new Error(
          `Restore into an empty schema: this one holds ${existing.map((relation) => relation.name).join(", ")}.`,
        ),
      );
    const listed = new Map<number, string>(migrations.map(([id, name]) => [id, name]));
    const unknown = header.ledger.filter(
      (migration) => listed.get(migration.id) !== migration.name,
    );
    if (unknown.length > 0)
      return yield* Effect.die(
        new Error(
          `This build can't make the backup's schema: ${unknown
            .map(({ id, name }) =>
              listed.has(id)
                ? `it names migration ${id} ${listed.get(id)}, not ${name}`
                : `it has no migration ${id}_${name}`,
            )
            .join("; ")}. Restore it with the build that took it.`,
        ),
      );
    const recorded = new Set(header.ledger.map((migration) => migration.id));
    yield* Migrator.make({})({
      loader: Migrator.fromRecord(
        Object.fromEntries(
          migrations
            .filter(([id]) => recorded.has(id))
            .map(([id, name, migration]) => [`${id}_${name}`, migration]),
        ),
      ),
    });
    const shape = yield* readShape;
    if (encodeComparable(shape) !== encodeComparable(header))
      return yield* Effect.die(
        new Error("The backup's tables differ from those its migrations make in this build."),
      );
    yield* sql.unsafe(`TRUNCATE ${shape.tables.map((table) => quoteName(table.name)).join(", ")}`);
    for (const table of shape.tables)
      yield* sql.unsafe(`ALTER TABLE ${quoteName(table.name)} DISABLE TRIGGER USER`);
    // Rows arrive children first, and executions reference each other: references are checked
    // once every row is in, as the constraints come back.
    const foreignKeys = yield* sql<{ tableName: string; name: string; definition: string }>`
      SELECT c.relname AS "tableName", k.conname AS name, pg_get_constraintdef(k.oid) AS definition
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND k.contype = 'f'`;
    for (const foreignKey of foreignKeys)
      yield* sql.unsafe(
        `ALTER TABLE ${quoteName(foreignKey.tableName)} DROP CONSTRAINT ${quoteName(foreignKey.name)}`,
      );
    return foreignKeys;
  });

/** Inserts `rows` into `table`, each value cast back from its text to its column's type. */
const insertRows = (table: TableShape, rows: ReadonlyArray<Row>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const values = table.columns.map((column, index) => `(element ->> ${index})::${column.type}`);
    yield* sql.unsafe(
      `INSERT INTO ${quoteName(table.name)} (${table.columns.map((column) => quoteName(column.name)).join(", ")})
        SELECT ${values.join(", ")} FROM json_array_elements($1::json) AS element`,
      [encodeRows(rows)],
    );
  });

/**
 * Restores a backup's lines into the connection's schema, which must be empty, in one transaction:
 * this build's migrations make the backup's schema, every table gets its rows, references are
 * checked, serial sequences continue after the rows, and every table's row count and digest are
 * compared with the backup's. Any difference rolls it all back, so nothing of a mismatched copy
 * stays.
 */
export const restore = <E, R>(lines: Stream.Stream<string, E, R>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        let header: Shape | undefined;
        let foreignKeys: Effect.Success<ReturnType<typeof prepareSchema>> = [];
        const ends = new Map<string, typeof TableEnd.Type>();
        let batch: Array<Row> = [];
        let batchBytes = 0;
        // The backup's order: this database's catalog may list the same tables in another one.
        const tableAt = (index: number) => header?.tables[index];
        const flush = Effect.suspend(() => {
          const table = tableAt(ends.size);
          const rows = batch;
          batch = [];
          batchBytes = 0;
          return table === undefined || rows.length === 0 ? Effect.void : insertRows(table, rows);
        });
        yield* Stream.runForEach(lines, (line) =>
          Effect.gen(function* () {
            if (header === undefined) {
              header = decodeHeader(line);
              foreignKeys = yield* prepareSchema(header);
              return;
            }
            const table = tableAt(ends.size);
            if (table === undefined)
              return yield* Effect.die(new Error("The backup goes on after its last table."));
            const decoded = decodeLine(line);
            if ("table" in decoded) {
              if (decoded.table !== table.name)
                return yield* Effect.die(
                  new Error(
                    `The backup ends table ${decoded.table} where ${table.name} should end.`,
                  ),
                );
              yield* flush;
              ends.set(table.name, decoded);
              return;
            }
            batch.push(decoded);
            batchBytes += line.length;
            if (batch.length >= PAGE_ROWS || batchBytes >= PAGE_BYTES) yield* flush;
          }),
        );
        if (header === undefined) return yield* Effect.die(new Error("The backup is empty."));
        const { tables, ledger } = header;
        const missing = tables.filter((table) => !ends.has(table.name));
        if (missing.length > 0)
          return yield* Effect.die(
            new Error(`The backup ends before ${missing.map((table) => table.name).join(", ")}.`),
          );
        for (const foreignKey of foreignKeys)
          yield* sql.unsafe(
            `ALTER TABLE ${quoteName(foreignKey.tableName)} ADD CONSTRAINT ${quoteName(foreignKey.name)} ${foreignKey.definition}`,
          );
        for (const table of tables)
          yield* sql.unsafe(`ALTER TABLE ${quoteName(table.name)} ENABLE TRIGGER USER`);
        const serials = yield* sql<{ tableName: string; name: string; sequence: string }>`
          SELECT c.relname AS "tableName", a.attname AS name,
            pg_get_serial_sequence(format('%I', c.relname), a.attname) AS sequence
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          WHERE n.nspname = current_schema() AND c.relkind = 'r'
            AND pg_get_serial_sequence(format('%I', c.relname), a.attname) IS NOT NULL`;
        for (const serial of serials)
          yield* sql.unsafe(
            `SELECT setval($1::regclass, COALESCE(MAX(${quoteName(serial.name)}), 1), MAX(${quoteName(serial.name)}) IS NOT NULL)
              FROM ${quoteName(serial.tableName)}`,
            [serial.sequence],
          );
        const rows: Record<string, number> = {};
        const differing: Array<string> = [];
        for (const table of tables) {
          const restored = yield* readTable(directReader, table, () => Effect.void);
          const expected = ends.get(table.name);
          if (restored.rows !== expected?.rows)
            differing.push(
              `${table.name} (${restored.rows} rows, the backup has ${expected?.rows})`,
            );
          else if (restored.digest !== expected.digest)
            differing.push(
              `${table.name} (${restored.rows} rows as in the backup, but another digest)`,
            );
          rows[table.name] = restored.rows;
        }
        if (differing.length > 0)
          return yield* Effect.die(
            new Error(`The restored rows differ from the backup's: ${differing.join(", ")}.`),
          );
        return { ledger, rows };
      }),
    ),
  );
