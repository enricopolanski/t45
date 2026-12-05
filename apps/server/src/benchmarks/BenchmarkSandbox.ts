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
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const Configuration = Schema.Struct({
  agent: Agent,
  capabilities: Schema.Array(Capability),
  skills: Schema.Array(Skill),
});
export type Configuration = typeof Configuration.Type;

const AgentCandidate = Schema.Struct({ configuration: Configuration });
const AutomationCandidate = Schema.Struct({
  /** Runs on the case's step, with the configuration of each phase's agent. */
  automation: Schema.Struct({
    automation: Automation,
    configurations: Schema.Array(Configuration),
  }),
});
/** What an attempt runs: an agent, or an automation. */
export type Candidate = typeof AgentCandidate.Type | typeof AutomationCandidate.Type;

const attempt = {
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
  /** Whether the runner dropped a run of the attempt, which then says nothing of the candidate. */
  isRunnerLost: Schema.optionalKey(Schema.Boolean),
});
export type SandboxResult = typeof SandboxResult.Type;

export class BenchmarkSandbox extends Context.Service<
  BenchmarkSandbox,
  {
    readonly wakeWhileRunning: Effect.Effect<void>;
    readonly execute: (
      job: typeof SandboxJob.Encoded,
    ) => Effect.Effect<typeof SandboxResult.Encoded>;
  }
>()("t45/benchmarks/BenchmarkSandbox") {}
