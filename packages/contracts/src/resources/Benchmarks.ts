import { SessionMessage } from "@opencode/schema/session-message";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import { AdminOnly } from "../auth/Authorization.ts";
import { AttachmentId } from "../models/Attachment.ts";
import { BenchmarkRun, Mode, Refused } from "../models/Benchmark.ts";
import { ChatId } from "../models/Chat.ts";
import { RunStatus } from "../models/ChatOrigin.ts";
import { Collection } from "../models/Collection.ts";
import { Field, FieldValues } from "../models/Field.ts";
import { StringId, Title, TrimmedNonEmptyString } from "../models/primitives.ts";
import { CollectionRecordView } from "./Collections.ts";

const Selection = {
  taskId: StringId,
  mode: Mode,
  caseIds: Schema.NullOr(Schema.NonEmptyArray(StringId)),
  agentIds: Schema.NonEmptyArray(StringId),
  models: Schema.NonEmptyArray(TrimmedNonEmptyString),
};

const BenchmarkInventory = Schema.Struct({
  agents: Schema.Array(Schema.Struct({ id: StringId, name: TrimmedNonEmptyString })),
  tasks: Schema.Array(
    Schema.Struct({
      id: StringId,
      title: Schema.String,
      agentId: Schema.NullOr(StringId),
      cases: Schema.Array(
        Schema.Struct({
          id: StringId,
          title: Schema.String,
          isReady: Schema.Boolean,
          resultDescription: Schema.NullOr(Schema.String),
          checks: Schema.Array(
            Schema.Struct({ id: Schema.String, label: Schema.String, expected: Schema.Json }),
          ),
        }),
      ),
      samples: Schema.Array(Schema.Struct({ id: StringId, title: Schema.String })),
      pinnedGrader: Schema.NullOr(Schema.Struct({ name: Schema.String, model: Schema.String })),
    }),
  ),
  historicalRuns: Schema.Array(
    Schema.Struct({
      chatId: ChatId,
      agentId: StringId,
      title: Schema.String,
      startedAt: Schema.DateTimeUtcFromString,
      status: RunStatus,
      canUseAsCase: Schema.Boolean,
    }),
  ),
});

const CaseSource = Schema.Union([
  Schema.TaggedStruct("adHoc", {
    input: Schema.String,
    attachments: Schema.UniqueArray(AttachmentId),
  }),
  Schema.TaggedStruct("history", { chatId: ChatId }),
]);

const ExpectedOutput = Schema.Struct({
  source: Schema.Literals(["answer", "step"]),
  fieldId: TrimmedNonEmptyString,
  expected: Schema.Json,
  requireRecordImages: Schema.optionalKey(Schema.Literal(true)),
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
  Rpc.make("create", {
    payload: { agentId: StringId },
    success: StringId,
    error: Refused,
  }),
  Rpc.make("update", {
    payload: { taskId: StringId, agentId: StringId },
    error: Refused,
  }),
  Rpc.make("delete", { payload: { taskId: StringId }, error: Refused }),
  Rpc.make("caseSource", {
    payload: { taskId: StringId, chatId: ChatId },
    success: Schema.Struct({
      input: Schema.String,
      files: Schema.Array(Schema.String),
      stepFields: Schema.Array(Field),
      stepValues: FieldValues,
      collections: Schema.Array(
        Schema.Struct({ collection: Collection, records: Schema.Array(CollectionRecordView) }),
      ),
    }),
    error: Refused,
  }),
  Rpc.make("addCase", {
    payload: {
      taskId: StringId,
      title: Title,
      source: CaseSource,
      resultDescription: TrimmedNonEmptyString,
      outputs: Schema.NonEmptyArray(ExpectedOutput),
    },
    success: StringId,
    error: Refused,
  }),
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
  Rpc.make("start", { payload: Selection, success: StringId, error: Refused }),
  Rpc.make("pinGrader", {
    payload: { runId: StringId, agentId: StringId, model: Schema.String },
    error: Refused,
  }),
)
  .middleware(AdminOnly)
  .prefix("benchmarks.");
