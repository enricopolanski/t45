import {
  type Chart,
  type ChartProblem,
  listChildren,
  type ProgramRef,
} from "@t45/contracts/models/Chart";
import {
  type ChildProgram,
  EffectClass,
  findBrokenCallers,
  findChartProblems,
  Implementation,
  PROGRAM_FORMAT,
  Program,
  ProgramKind,
  ProgramProtocol,
  ProgramVersion,
  Refused,
} from "@t45/contracts/models/Program";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** What a save publishes: the version's content, without its number. */
export interface Publication {
  readonly id: string;
  readonly kind: ProgramKind;
  readonly name: string;
  readonly protocol: ProgramProtocol;
  readonly implementation: Implementation;
  readonly effect: EffectClass;
}

const decodeProgram = Schema.decodeUnknownEffect(Program);
const decodeVersion = Schema.decodeUnknownEffect(ProgramVersion);
const encodeProtocol = Schema.encodeSync(Schema.fromJsonString(ProgramProtocol));
const encodeImplementation = Schema.encodeSync(Schema.fromJsonString(Implementation));
const decodeImplementation = Schema.decodeUnknownEffect(Schema.fromJsonString(Implementation));

/** A row of `programs` as `Program` reads it. */
const PROGRAM_JSON = `jsonb_build_object('id', id, 'kind', kind, 'name', name,
  'headVersion', head_version, 'isArchived', (is_archived = 1))`;

/** A refusal listing the problems, one per line, each after where it is. */
const makeRefusal = (
  reason: "invalid_program" | "breaks_callers",
  problems: ReadonlyArray<ChartProblem>,
) =>
  new Refused({
    reason,
    detail: problems.map(({ path, problem }) => `${path}: ${problem}`).join("\n"),
  });

const PUBLISHING_LOCK_KEY = 745_002;
/**
 * How much version content (protocol and implementation text) stays in memory: an agent's version
 * carries its skills' and imported capabilities' content, megabytes of it, and listing programs
 * reads every head.
 */
const CACHED_VERSION_BYTES = 16 * 1024 * 1024;

interface CachedVersion {
  readonly version: ProgramVersion;
  readonly sizeBytes: number;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  /**
   * Equal for equal content, whatever its key order: PostgreSQL's jsonb text is canonical, so
   * saving an unchanged program publishes nothing. Migration 007 hashes the versions it writes the
   * same way.
   */
  const hashOf = (protocol: string, implementation: string, effect: string) =>
    sql<{
      readonly hash: string;
    }>`SELECT md5(jsonb_build_object('format', ${PROGRAM_FORMAT}::integer,
        'protocol', ${protocol}::jsonb, 'implementation', ${implementation}::jsonb,
        'effect', ${effect}::text)::text) AS hash`.pipe(Effect.map(([row]) => row!.hash));
  /**
   * Taken by every publish until its transaction ends, so publishes follow each other and each
   * checks what the one before it committed: its program's head, the programs a chart starts and
   * the charts that start its program. A write that reads what it publishes from other rows, such
   * as an agent's skills or the heads of an automation's agents, or that archives a program, takes
   * it first, before its own rows: it then reads what the write before it committed, and while it
   * waits it holds no row the holder writes. One per schema: instances and benchmark attempts can
   * share a database.
   */
  const lockPublishing = sql`SELECT pg_advisory_xact_lock(${PUBLISHING_LOCK_KEY},
    hashtext(current_schema()))`;
  /**
   * The versions read most recently, least recent first. A committed version never changes, so one
   * stays until reading others takes the cache past its budget; a running agent's is read at each
   * of its tool calls, so it stays.
   */
  const versions = new Map<string, CachedVersion>();
  let cachedBytes = 0;
  const keep = (key: string, cached: CachedVersion) => {
    cachedBytes -= versions.get(key)?.sizeBytes ?? 0;
    versions.delete(key);
    versions.set(key, cached);
    cachedBytes += cached.sizeBytes;
    for (const [leastRecentKey, { sizeBytes }] of versions) {
      if (cachedBytes <= CACHED_VERSION_BYTES) break;
      versions.delete(leastRecentKey);
      cachedBytes -= sizeBytes;
    }
  };

  const programJson = sql.literal(PROGRAM_JSON);
  const readProgram = (id: string) =>
    sql<{ readonly program: unknown }>`SELECT ${programJson} AS program
      FROM programs WHERE id = ${id}`.pipe(
      Effect.flatMap(([row]) =>
        row === undefined ? Effect.succeed(null) : decodeProgram(row.program),
      ),
      Effect.orDie,
    );

  /**
   * One version of a program; null when it doesn't exist. A version in a format this server doesn't
   * know, published by a newer T45, is refused before its content is read, since its shape may be
   * one this server can't decode.
   */
  const getVersion = (programId: string, version: number) =>
    Effect.gen(function* () {
      const key = `${programId}@${version}`;
      const cached = versions.get(key);
      if (cached !== undefined) {
        keep(key, cached);
        return cached.version;
      }
      const [row] = yield* sql<{
        readonly format: number;
        readonly sizeBytes: number;
        readonly version: unknown;
      }>`SELECT format, octet_length(protocol) + octet_length(implementation) AS "sizeBytes",
        jsonb_build_object(
          'programId', program_id, 'version', version, 'format', format,
          'protocol', protocol::jsonb, 'implementation', implementation::jsonb, 'effect', effect,
          'hash', hash, 'createdAt', created_at) AS version
        FROM program_versions WHERE program_id = ${programId} AND version = ${version}`.pipe(
        Effect.orDie,
      );
      if (row === undefined) return null;
      if (row.format !== PROGRAM_FORMAT)
        return yield* new Refused({
          reason: "unknown_format",
          detail: `${key} has format ${row.format}; this server reads format ${PROGRAM_FORMAT}.`,
        });
      const decoded = yield* Effect.orDie(decodeVersion(row.version));
      // Kept once the reading transaction commits: one that rolls back frees the numbers it
      // published, and the next publish gives them other content.
      yield* sql.afterCommit(
        Effect.sync(() => keep(key, { version: decoded, sizeBytes: row.sizeBytes })),
      );
      return decoded;
    });

  /**
   * The heads of live charts that name a program, in a format this server reads: those that start
   * it without pinning a version start whatever it publishes next.
   */
  const listChartHeadsNaming = (programId: string) =>
    sql<{ readonly program: unknown; readonly implementation: string }>`SELECT
        ${programJson} AS program, v.implementation
      FROM programs p JOIN program_versions v ON v.program_id = p.id AND v.version = p.head_version
      WHERE p.is_archived = 0 AND p.kind IN ('automation', 'chart', 'workflow')
        AND v.format = ${PROGRAM_FORMAT}
        AND jsonb_path_exists(v.implementation::jsonb, '$.** ? (@.program == $id)',
          jsonb_build_object('id', ${programId}::text))`.pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(rows, (row) =>
          Effect.all({
            program: decodeProgram(row.program),
            implementation: decodeImplementation(row.implementation),
          }),
        ),
      ),
      Effect.map((heads) =>
        heads.flatMap(({ program, implementation }) =>
          "chart" in implementation ? [{ program, chart: implementation.chart }] : [],
        ),
      ),
      Effect.orDie,
    );

  /**
   * What a chart's reference starts: the program, and the protocol of the version it pins, else its
   * head's. Null when there is no such program or version.
   */
  const findChildProgram = (ref: ProgramRef) =>
    Effect.gen(function* () {
      const program = yield* readProgram(ref.program);
      if (program === null) return null;
      const version = yield* getVersion(program.id, ref.version ?? program.headVersion);
      return version === null ? null : { program, protocol: version.protocol };
    });

  /**
   * A plain chart's problems, with each program it starts looked up once: whether it exists, and
   * what the version it starts takes.
   */
  const findChartProblemsInCatalog = (chart: Chart, protocol: ProgramProtocol) =>
    Effect.gen(function* () {
      const makeRefKey = (ref: ProgramRef) => `${ref.program}@${ref.version ?? "head"}`;
      const started = new Map<string, ChildProgram | null>();
      for (const { child } of listChildren(chart))
        if (!started.has(makeRefKey(child.program)))
          started.set(makeRefKey(child.program), yield* findChildProgram(child.program));
      return findChartProblems(chart, protocol, (ref) => started.get(makeRefKey(ref)) ?? null);
    });

  /**
   * Publishes a program's content as its next version, inside the caller's transaction so the
   * version commits with the edit that made it. Unchanged content publishes nothing and returns
   * the current head. A version whose protocol takes other inputs or events than the head's is
   * refused while a chart that starts the program at its head sends it or hands it what the new
   * protocol doesn't take.
   */
  const publish = (publication: Publication) =>
    Effect.gen(function* () {
      // Every publish holds the lock, so the head read here is the last one committed.
      yield* lockPublishing;
      const now = DateTime.formatIso(yield* DateTime.now);
      const protocol = encodeProtocol(publication.protocol);
      const implementation = encodeImplementation(publication.implementation);
      const hash = yield* hashOf(protocol, implementation, publication.effect);
      const [current] = yield* sql<{
        readonly headVersion: number;
        readonly hash: string;
        readonly isProtocolChanged: boolean;
      }>`SELECT p.head_version AS "headVersion", v.hash,
          (v.protocol::jsonb -> 'input' IS DISTINCT FROM ${protocol}::jsonb -> 'input'
            OR v.protocol::jsonb -> 'events' IS DISTINCT FROM ${protocol}::jsonb -> 'events')
            AS "isProtocolChanged"
        FROM programs p
        JOIN program_versions v ON v.program_id = p.id AND v.version = p.head_version
        WHERE p.id = ${publication.id}`;
      if (current !== undefined && current.hash === hash) {
        yield* sql`UPDATE programs SET name = ${publication.name}, is_archived = 0,
          updated_at = ${now} WHERE id = ${publication.id}`;
        return current.headVersion;
      }
      // Only a change of what the program takes can break a chart that starts it: checking every
      // version would refuse an unrelated edit over a chart that was broken before.
      if (current?.isProtocolChanged) {
        const broken = findBrokenCallers(
          publication.id,
          publication.protocol,
          yield* listChartHeadsNaming(publication.id),
        );
        if (broken.length > 0) return yield* makeRefusal("breaks_callers", broken);
      }
      const version = (current?.headVersion ?? 0) + 1;
      if (current === undefined)
        yield* sql`INSERT INTO programs (id, kind, name, head_version, created_at, updated_at)
          VALUES (${publication.id}, ${publication.kind}, ${publication.name}, ${version}, ${now}, ${now})`;
      yield* sql`INSERT INTO program_versions (program_id, version, format, protocol,
          implementation, effect, hash, created_at)
        VALUES (${publication.id}, ${version}, ${PROGRAM_FORMAT}, ${protocol}, ${implementation},
          ${publication.effect}, ${hash}, ${now})`;
      if (current !== undefined)
        yield* sql`UPDATE programs SET head_version = ${version}, name = ${publication.name},
          is_archived = 0, updated_at = ${now} WHERE id = ${publication.id}`;
      return version;
    }).pipe(sql.withTransaction, Effect.catchTags({ SqlError: Effect.die }));

  return {
    lockPublishing,
    getProgram: readProgram,
    getVersion,
    /** The version new executions of a program pin; null when it doesn't exist or is archived. */
    getHead: (programId: string) =>
      Effect.gen(function* () {
        const program = yield* readProgram(programId);
        if (program === null || program.isArchived) return null;
        return yield* getVersion(program.id, program.headVersion);
      }),
    publish,
    /**
     * Publishes a plain chart as `publish` does, refused while `findChartProblems` finds anything
     * wrong with it. The programs it starts are read under the publishing lock, so none of them
     * publishes another version between the check and this one.
     */
    publishChart: (
      publication: Publication & {
        readonly implementation: { readonly kind: "chart"; readonly chart: Chart };
      },
    ) =>
      Effect.gen(function* () {
        yield* lockPublishing;
        const problems = yield* findChartProblemsInCatalog(
          publication.implementation.chart,
          publication.protocol,
        );
        if (problems.length > 0) return yield* makeRefusal("invalid_program", problems);
        return yield* publish(publication);
      }).pipe(sql.withTransaction, Effect.catchTags({ SqlError: Effect.die })),
    /**
     * The version holding exactly this content, published first if none does: for programs whose
     * executions each pin the version they need, such as a ticket its workflow version's chart.
     */
    ensure: (publication: Publication) =>
      Effect.gen(function* () {
        const protocol = encodeProtocol(publication.protocol);
        const implementation = encodeImplementation(publication.implementation);
        const hash = yield* hashOf(protocol, implementation, publication.effect);
        const now = DateTime.formatIso(yield* DateTime.now);
        // Whoever ensures the same program waits here, then finds what the first one published.
        yield* sql`INSERT INTO programs (id, kind, name, head_version, created_at, updated_at)
          VALUES (${publication.id}, ${publication.kind}, ${publication.name}, 0, ${now}, ${now})
          ON CONFLICT (id) DO NOTHING`;
        const [current] = yield* sql<{ readonly headVersion: number }>`SELECT
            head_version AS "headVersion" FROM programs WHERE id = ${publication.id} FOR UPDATE`;
        const [existing] = yield* sql<{ readonly version: number }>`SELECT version
          FROM program_versions WHERE program_id = ${publication.id} AND hash = ${hash}
          ORDER BY version LIMIT 1`;
        if (existing !== undefined) return existing.version;
        const version = current!.headVersion + 1;
        yield* sql`UPDATE programs SET head_version = ${version}, name = ${publication.name},
          updated_at = ${now} WHERE id = ${publication.id}`;
        yield* sql`INSERT INTO program_versions (program_id, version, format, protocol,
            implementation, effect, hash, created_at)
          VALUES (${publication.id}, ${version}, ${PROGRAM_FORMAT}, ${protocol}, ${implementation},
            ${publication.effect}, ${hash}, ${now})`;
        return version;
      }).pipe(sql.withTransaction, Effect.orDie),
    /** Archived programs start no new executions; running ones keep their version. */
    archive: (programId: string) =>
      Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE programs SET is_archived = 1, updated_at = ${now} WHERE id = ${programId}`;
      }).pipe(Effect.orDie),
    list: sql<{ readonly program: unknown }>`SELECT ${programJson} AS program
      FROM programs WHERE is_archived = 0 ORDER BY LOWER(name), id`.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeProgram(row.program))),
      Effect.orDie,
    ),
  };
});

export class ProgramRepository extends Context.Service<
  ProgramRepository,
  Effect.Success<typeof make>
>()("t45/runtime/ProgramRepository") {}
export const layer = Layer.effect(ProgramRepository, make);
