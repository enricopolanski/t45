import {
  Attempt,
  BenchmarkRun,
  BenchmarkTask,
  getCandidateId,
  isComplete,
  Refused,
} from "@t45/contracts/models/Benchmark";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { makeChanges } from "../persistence/Changes.ts";
import { BlobStore } from "../attachments/BlobStore.ts";
import { Configuration } from "./BenchmarkSandbox.ts";
import { transactionFor } from "../persistence/Transaction.ts";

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
  const changes = makeChanges(sql);
  const publish = changes.publishChange();

  // A grader selection could have persisted one of the retired built-in tasks.
  const readTasks = (where: Statement.Fragment) =>
    sql<{
      definition: string;
      grader: string | null;
    }>`SELECT definition, grader FROM benchmark_tasks
      WHERE id NOT IN ('unit-price', 'review-a-average') ${where} ORDER BY id`.pipe(
      Effect.map((rows) =>
        rows.map(({ definition, grader }) => ({
          task: decodeTask(definition),
          grader: grader === null ? null : decodePinned(grader),
        })),
      ),
      Effect.orDie,
    );

  const readRuns = (where: Statement.Fragment, lock = false) =>
    sql<{
      comparison: string;
      status: BenchmarkRun["status"];
      attempts: ReadonlyArray<string>;
    }>`SELECT comparison, status,
      ARRAY(SELECT result FROM benchmark_attempts WHERE run_id = r.id ORDER BY seq) AS attempts
      FROM benchmark_runs r ${where} ORDER BY started_at DESC, id DESC ${lock ? sql`FOR UPDATE` : sql``}`.pipe(
      Effect.map((rows) =>
        rows.map(({ comparison, status, attempts }): BenchmarkRun => ({
          ...decodeComparison(comparison),
          status,
          attempts: attempts.map((result) => decodeAttempt(result)),
        })),
      ),
      Effect.orDie,
    );
  const runs = readRuns(sql``);

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const storeTranscript = (transcript: string) => {
    const bytes = encoder.encode(transcript);
    return blobs.store(Stream.succeed(bytes), bytes.byteLength).pipe(Effect.orDie);
  };

  const transaction = transactionFor(sql);
  return {
    transaction,
    getTask: (id: string) =>
      readTasks(sql`AND id = ${id}`).pipe(Effect.map(([task]) => task ?? null)),
    hasRunning: sql`SELECT 1 FROM benchmark_runs WHERE status = 'running' LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    ),
    /** The runs that were running when the server stopped, which its start continues. */
    listRunning: readRuns(sql`WHERE status = 'running'`),
    /**
     * Sets an interrupted run, or a completed one with failed attempts, running again without
     * those attempts, so it runs them anew; null when the run has nothing to run again.
     */
    reopen: (runId: string) =>
      Effect.gen(function* () {
        const [run] = yield* readRuns(sql`WHERE id = ${runId}`, true);
        if (
          run === undefined ||
          run.status === "running" ||
          (run.status === "completed" && run.attempts.every(isComplete))
        )
          return null;
        yield* sql`UPDATE benchmark_runs SET status = 'running' WHERE id = ${runId}`;
        for (const attempt of run.attempts.filter((attempt) => !isComplete(attempt)))
          yield* sql`DELETE FROM benchmark_attempts WHERE run_id = ${runId}
            AND agent_id = ${getCandidateId(attempt)} AND model = ${attempt.model}
            AND case_id = ${attempt.caseId}`;
        yield* publish;
        return { ...run, status: "running" as const, attempts: run.attempts.filter(isComplete) };
      }).pipe(transaction),
    listTasks: readTasks(sql``),
    insertTask: (task: BenchmarkTask) =>
      sql`INSERT INTO benchmark_tasks (id, definition)
        VALUES (${task.id}, ${encodeTask(task)})`.pipe(Effect.asVoid, Effect.orDie),
    updateTask: (task: BenchmarkTask) =>
      sql`UPDATE benchmark_tasks SET definition = ${encodeTask(task)}
        WHERE id = ${task.id}`.pipe(Effect.asVoid, Effect.orDie),
    remove: (taskId: string) =>
      Effect.gen(function* () {
        const [running] = yield* sql`SELECT 1 FROM benchmark_runs
          WHERE (comparison::jsonb ->> 'taskId') = ${taskId} AND status = 'running'
          LIMIT 1`;
        if (running !== undefined)
          return yield* new Refused({
            message: "Wait for the benchmark to finish before deleting it.",
          });
        yield* sql`DELETE FROM benchmark_runs WHERE (comparison::jsonb ->> 'taskId') = ${taskId}`;
        yield* sql`DELETE FROM benchmark_tasks WHERE id = ${taskId}`;
        yield* publish;
      }).pipe(transaction),
    /** Pins the task's grader, or unpins it with null. */
    setGrader: (taskId: string, grader: typeof Pinned.Type | null) =>
      sql`UPDATE benchmark_tasks SET grader = ${grader === null ? null : encodePinned(grader)}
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
        // An automation's attempts are kept under its id, as its row of the comparison.
        yield* sql`INSERT INTO benchmark_attempts
          (run_id, agent_id, model, case_id, result, candidate_transcript, grader_transcript)
          VALUES (${runId}, ${getCandidateId(attempt)}, ${attempt.model}, ${attempt.caseId}, ${encodeAttempt(attempt)},
            ${candidateBlob}, ${graderBlob})`;
        yield* publish;
      }).pipe(Effect.orDie),
    transcript: ({
      runId,
      caseId,
      model,
      kind,
      ...candidate
    }: Pick<Attempt, "agentId" | "automationId" | "caseId" | "model"> & {
      readonly runId: string;
      readonly kind: "candidate" | "grader";
    }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{ readonly candidate: string; readonly grader: string | null }>`
        SELECT candidate_transcript AS candidate, grader_transcript AS grader FROM benchmark_attempts
        WHERE run_id = ${runId} AND case_id = ${caseId} AND agent_id = ${getCandidateId(candidate)}
          AND model = ${model}`;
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
    runs,
    watch: changes.watch(() => true, runs),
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
