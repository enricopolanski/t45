import { Agent } from "@t45/contracts/models/Agent";
import { Automation } from "@t45/contracts/models/Automation";
import {
  Attempt,
  BenchmarkCase,
  GradedRecord,
  Measurement,
  ResultCheck,
} from "@t45/contracts/models/Benchmark";
import { Capability } from "@t45/contracts/models/Capability";
import { Skill } from "@t45/contracts/models/Skill";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const Configuration = Schema.Struct({
  agent: Agent,
  capabilities: Schema.Array(Capability),
  skills: Schema.Array(Skill),
});
export type Configuration = typeof Configuration.Type;

const AgentCandidate = Schema.Struct({ configuration: Configuration });
const AutomationCandidate = Schema.Struct({
  /** Runs on the case's step, with its phases' agents and what they use, each once. */
  automation: Schema.Struct({
    automation: Automation,
    agents: Schema.Array(Agent),
    capabilities: Schema.Array(Capability),
    skills: Schema.Array(Skill),
  }),
});
/** What an attempt runs: an agent, or an automation. */
export type Candidate = typeof AgentCandidate.Type | typeof AutomationCandidate.Type;

const attempt = {
  /** The admin who started or resumed the run, whom the attempt acts for. */
  initiatorId: Schema.String,
  model: Schema.String,
  key: Schema.String,
  example: BenchmarkCase,
  /** The collections whose saved records the result carries for the grader. */
  collectionIds: Schema.optionalKey(Schema.Array(Schema.String)),
};
export const SandboxJob = Schema.Union([
  Schema.Struct({ ...AgentCandidate.fields, ...attempt }),
  Schema.Struct({ ...AutomationCandidate.fields, ...attempt }),
]);

export type SandboxJob = typeof SandboxJob.Type;

export const SandboxResult = Schema.Struct({
  measurement: Measurement,
  phases: Attempt.fields.phases,
  outcome: Attempt.fields.outcome,
  transcript: Schema.String,
  answer: Schema.String,
  checks: Schema.Array(ResultCheck),
  /** The records the attempt saved in the collections its grader reads. */
  records: Schema.optionalKey(Schema.Array(GradedRecord)),
  /**
   * Whether the attempt says nothing of the candidate: T45's own infrastructure failed it, as when
   * its isolated instance could not start or lost its database, or a run of it waits for someone,
   * having lost its runner, its sandbox or its server, or stopped on an event it could not apply.
   * Its run ends interrupted, and resuming it tries the attempt again.
   */
  isHeld: Schema.optionalKey(Schema.Boolean),
});
export type SandboxResult = typeof SandboxResult.Type;

/** An attempt that came back with nothing but why it failed, as when it ran out of time. */
export const makeFailedResult = (failure: string): SandboxResult => ({
  measurement: { model: null, cost: 0, elapsedMs: 0, failure },
  answer: "",
  transcript: "[]",
  checks: [],
});

/**
 * Holds the attempt when T45's own infrastructure failed it, and leaves why to the log. An
 * interruption, as by a stop, goes on.
 */
export const holdOnFailure = <E, R>(effect: Effect.Effect<SandboxResult, E, R>) =>
  Effect.catchCauseIf(
    effect,
    (cause) => !Cause.hasInterruptsOnly(cause),
    (cause) =>
      Effect.as(Effect.logError("T45 failed a benchmark attempt", cause), {
        ...makeFailedResult("T45 failed the attempt."),
        isHeld: true,
      } satisfies SandboxResult),
  );

export class BenchmarkSandbox extends Context.Service<
  BenchmarkSandbox,
  {
    readonly wakeWhileRunning: Effect.Effect<void>;
    /**
     * Runs the attempt in an isolated instance. Its result says whatever failed it there, so this
     * fails only when T45 loses the attempt itself, as when its Durable Object is reset.
     */
    readonly execute: (
      job: typeof SandboxJob.Encoded,
    ) => Effect.Effect<typeof SandboxResult.Encoded>;
  }
>()("t45/benchmarks/BenchmarkSandbox") {}
