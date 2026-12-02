import { SessionMessage } from "@opencode/schema/session-message";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import { AdminOnly } from "../auth/Authorization.ts";
import { BenchmarkRun, BenchmarkTask, Mode, Refused } from "../models/Benchmark.ts";
import { ChatId } from "../models/Chat.ts";
import { RunStatus } from "../models/ChatOrigin.ts";
import { StringId, TrimmedNonEmptyString } from "../models/primitives.ts";

const Selection = {
  taskId: StringId,
  mode: Mode,
  caseIds: Schema.NullOr(Schema.NonEmptyArray(StringId)),
  agentIds: Schema.NonEmptyArray(StringId),
  models: Schema.NonEmptyArray(TrimmedNonEmptyString),
};

const BenchmarkInventory = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      id: StringId,
      title: Schema.String,
      cases: Schema.Array(
        Schema.Struct({ id: StringId, title: Schema.String, isReady: Schema.Boolean }),
      ),
      samples: Schema.Array(Schema.Struct({ id: StringId, title: Schema.String })),
      pinnedGrader: Schema.NullOr(Schema.Struct({ name: Schema.String, model: Schema.String })),
    }),
  ),
  historicalRuns: Schema.Array(
    Schema.Struct({
      chatId: ChatId,
      name: Schema.String,
      status: RunStatus,
      stepId: Schema.NullOr(StringId),
      caseTitle: Schema.NullOr(Schema.String),
    }),
  ),
});

export const BenchmarkTranscript = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      sessionId: Schema.String,
      message: SessionMessage.Info,
    }),
  ),
);

export const Benchmarks = RpcGroup.make(
  Rpc.make("inventory", { success: BenchmarkInventory }),
  Rpc.make("watchRuns", { success: Schema.Array(BenchmarkRun), stream: true }),
  Rpc.make("transcript", {
    payload: {
      runId: StringId,
      caseId: StringId,
      agentId: StringId,
      model: Schema.String,
      kind: Schema.Literals(["candidate", "grader"]),
    },
    success: Schema.NullOr(Schema.String),
  }),
  Rpc.make("saveTask", { payload: BenchmarkTask, error: Refused }),
  Rpc.make("start", { payload: Selection, success: StringId, error: Refused }),
  Rpc.make("pinGrader", {
    payload: { runId: StringId, agentId: StringId, model: Schema.String },
    error: Refused,
  }),
)
  .middleware(AdminOnly)
  .prefix("benchmarks.");
