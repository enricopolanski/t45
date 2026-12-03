import { Attempt, BenchmarkRun, BenchmarkTask, Refused } from "@t45/contracts/models/Benchmark";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { BlobStore } from "../attachments/BlobStore.ts";
import { Configuration } from "./BenchmarkSandbox.ts";

const TaskJson = Schema.fromJsonString(BenchmarkTask);
const AttemptJson = Schema.fromJsonString(Attempt);
const ComparisonJson = Schema.fromJsonString(
  Schema.Struct(Struct.omit(BenchmarkRun.fields, ["attempts"])),
);
const Pinned = Schema.fromJsonString(
  Schema.Struct({ configuration: Configuration, model: Schema.String }),
);
const GraderCandidates = Schema.fromJsonString(
  Schema.Struct({
    rubric: Schema.String,
    configurations: Schema.Array(Configuration),
  }),
);

const encodeStartedAt = Schema.encodeSync(BenchmarkRun.fields.startedAt);
const encodeTask = Schema.encodeSync(TaskJson);
const decodeTask = Schema.decodeUnknownSync(TaskJson);
const encodeComparison = Schema.encodeSync(ComparisonJson);
const decodeComparison = Schema.decodeUnknownSync(ComparisonJson);
const encodeAttempt = Schema.encodeSync(AttemptJson);
const decodeAttempt = Schema.decodeUnknownSync(AttemptJson);
const encodePinned = Schema.encodeSync(Pinned);
const decodePinned = Schema.decodeUnknownSync(Pinned);
const encodeGraders = Schema.encodeSync(GraderCandidates);
const decodeGraders = Schema.decodeUnknownSync(GraderCandidates);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const blobs = yield* BlobStore;
  const changes = yield* PubSub.sliding<void>(1);
  yield* sql`UPDATE benchmark_runs SET status = 'interrupted' WHERE status = 'running'`.pipe(
    Effect.orDie,
  );

  // A grader selection could have persisted one of the retired built-in tasks.
  const getTask = (id: string) =>
    sql<{ definition: string; grader: string | null }>`SELECT definition, grader
      FROM benchmark_tasks WHERE id = ${id} AND id NOT IN ('unit-price', 'review-a-average')`.pipe(
      Effect.map(([row]) =>
        row === undefined
          ? null
          : {
              task: decodeTask(row.definition),
              grader: row.grader === null ? null : decodePinned(row.grader),
            },
      ),
      Effect.orDie,
    );

  const readRuns = sql<{
    comparison: string;
    status: BenchmarkRun["status"];
    id: string;
  }>`SELECT id, comparison, status FROM benchmark_runs ORDER BY started_at DESC, id DESC`.pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(rows, ({ comparison, status, id }) =>
        sql<{ result: string }>`SELECT result FROM benchmark_attempts
        WHERE run_id = ${id} ORDER BY rowid`.pipe(
          Effect.map((attempts) => ({
            ...decodeComparison(comparison),
            status,
            attempts: attempts.map(({ result }) => decodeAttempt(result)),
          })),
        ),
      ),
    ),
    Effect.orDie,
  );

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const storeTranscript = (transcript: string) => {
    const bytes = encoder.encode(transcript);
    return blobs.store(Stream.succeed(bytes), bytes.byteLength).pipe(Effect.orDie);
  };

  const publish = PubSub.publish(changes, undefined);
  const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql.withTransaction(effect).pipe(Effect.catchTags({ SqlError: Effect.die }));
  return {
    transaction,
    getTask,
    hasRunning: sql`SELECT 1 FROM benchmark_runs WHERE status = 'running' LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    ),
    listTasks: sql<{ id: string }>`SELECT id FROM benchmark_tasks ORDER BY id`.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, ({ id }) => getTask(id))),
      Effect.map((rows) => rows.filter((row) => row !== null)),
      Effect.orDie,
    ),
    insertTask: (task: BenchmarkTask) =>
      sql`INSERT INTO benchmark_tasks (id, definition)
        VALUES (${task.id}, ${encodeTask(task)})`.pipe(Effect.asVoid, Effect.orDie),
    updateTask: (task: BenchmarkTask) =>
      sql`UPDATE benchmark_tasks SET definition = ${encodeTask(task)}
        WHERE id = ${task.id}`.pipe(Effect.asVoid, Effect.orDie),
    remove: (taskId: string) =>
      Effect.gen(function* () {
        const [running] = yield* sql`SELECT 1 FROM benchmark_runs
          WHERE json_extract(comparison, '$.taskId') = ${taskId} AND status = 'running'
          LIMIT 1`;
        if (running !== undefined)
          return yield* new Refused({
            message: "Wait for the benchmark to finish before deleting it.",
          });
        yield* sql`DELETE FROM benchmark_runs WHERE json_extract(comparison, '$.taskId') = ${taskId}`;
        yield* sql`DELETE FROM benchmark_tasks WHERE id = ${taskId}`;
        yield* sql.afterCommit(publish);
      }).pipe(transaction),
    setGrader: (taskId: string, grader: typeof Pinned.Type) =>
      sql`UPDATE benchmark_tasks SET grader = ${encodePinned(grader)}
        WHERE id = ${taskId}`.pipe(Effect.asVoid, Effect.orDie),
    begin: (run: BenchmarkRun, graders: typeof GraderCandidates.Type | null) =>
      Effect.gen(function* () {
        const [inserted] =
          yield* sql`INSERT INTO benchmark_runs (id, started_at, status, comparison, grader_candidates)
          SELECT ${run.id}, ${encodeStartedAt(run.startedAt)}, 'running',
            ${encodeComparison(run)}, ${graders === null ? null : encodeGraders(graders)}
          WHERE EXISTS (SELECT 1 FROM benchmark_tasks WHERE id = ${run.taskId})
          RETURNING id`.pipe(Effect.orDie);
        if (inserted === undefined)
          return yield* new Refused({ message: "This benchmark is unavailable." });
        yield* publish;
      }),
    record: (runId: string, attempt: Attempt, candidate: string, grader: string | null) =>
      Effect.gen(function* () {
        const candidateBlob = yield* storeTranscript(candidate);
        const graderBlob = grader === null ? null : yield* storeTranscript(grader);
        yield* sql`INSERT INTO benchmark_attempts
          (run_id, agent_id, model, case_id, result, candidate_transcript, grader_transcript)
          VALUES (${runId}, ${attempt.agentId}, ${attempt.model}, ${attempt.caseId}, ${encodeAttempt(attempt)},
            ${candidateBlob}, ${graderBlob})`;
        yield* publish;
      }).pipe(Effect.orDie),
    transcript: ({
      runId,
      agentId,
      caseId,
      model,
      kind,
    }: Pick<Attempt, "agentId" | "caseId" | "model"> & {
      readonly runId: string;
      readonly kind: "candidate" | "grader";
    }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{ readonly candidate: string; readonly grader: string | null }>`
        SELECT candidate_transcript AS candidate, grader_transcript AS grader FROM benchmark_attempts
        WHERE run_id = ${runId} AND case_id = ${caseId} AND agent_id = ${agentId} AND model = ${model}`;
        const key = row?.[kind];
        const blob = key == null ? null : yield* blobs.read(key);
        return blob === null ? null : decoder.decode(yield* Stream.mkUint8Array(blob.stream));
      }).pipe(Effect.orDie),
    finish: (id: string, status: "completed" | "interrupted") =>
      sql`UPDATE benchmark_runs SET status = ${status} WHERE id = ${id}`.pipe(
        Effect.andThen(publish),
        Effect.asVoid,
        Effect.orDie,
      ),
    loadGraders: (runId: string) =>
      sql<{ candidates: string; comparison: string; status: string }>`SELECT
          grader_candidates AS candidates, comparison, status FROM benchmark_runs
        WHERE id = ${runId} AND grader_candidates IS NOT NULL`.pipe(
        Effect.map(([row]) =>
          row === undefined
            ? null
            : {
                ...decodeGraders(row.candidates),
                run: decodeComparison(row.comparison),
                status: row.status,
              },
        ),
        Effect.orDie,
      ),
    hasSuccessfulGraders: (runId: string, agentId: string, model: string) =>
      sql<{ result: string }>`SELECT result FROM benchmark_attempts WHERE run_id = ${runId}
        AND agent_id = ${agentId} AND model = ${model}`.pipe(
        Effect.map(
          (rows) =>
            rows.length > 0 &&
            rows.every(({ result }) => decodeAttempt(result).candidate.failure === null),
        ),
        Effect.orDie,
      ),
    watch: Stream.unwrap(
      Effect.map(PubSub.subscribe(changes), (sub) =>
        Stream.concat(Stream.succeed(undefined), Stream.fromSubscription(sub)).pipe(
          Stream.mapEffect(() => readRuns),
        ),
      ),
    ),
  };
});

export class BenchmarkRepository extends Context.Service<
  BenchmarkRepository,
  Effect.Success<typeof make>
>()("t45/benchmarks/BenchmarkRepository") {
  static get layer() {
    return Layer.effect(BenchmarkRepository, make);
  }
}
