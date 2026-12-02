import { Agent } from "@t45/contracts/models/Agent";
import { BenchmarkCase, Measurement, ResultCheck } from "@t45/contracts/models/Benchmark";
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

export const SandboxJob = Schema.Struct({
  configuration: Configuration,
  model: Schema.String,
  key: Schema.String,
  example: BenchmarkCase,
});

export const SandboxResult = Schema.Struct({
  measurement: Measurement,
  transcript: Schema.String,
  answer: Schema.String,
  checks: Schema.Array(ResultCheck),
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
