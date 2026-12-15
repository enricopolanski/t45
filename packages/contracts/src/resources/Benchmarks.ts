import { SessionMessage } from "@opencode/schema/session-message";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import { AdminOnly } from "../auth/Authorization.ts";
import { AttachmentId } from "../models/Attachment.ts";
import { AutomationId, Handoff } from "../models/Automation.ts";
import {
  BenchmarkAutomation,
  BenchmarkRun,
  CheckKind,
  Mode,
  PinnedRecords,
  Refused,
  Rubric,
  StepEnding,
} from "../models/Benchmark.ts";
import { ChatId } from "../models/Chat.ts";
import { RunStatus } from "../models/ChatOrigin.ts";
import { Collection } from "../models/Collection.ts";
import { Field, FieldValues } from "../models/Field.ts";
import { NonNegativeInt, StringId, Title, TrimmedNonEmptyString } from "../models/primitives.ts";
import { CollectionRecordView } from "./Collections.ts";

const Selection = {
  taskId: StringId,
  mode: Mode,
  caseIds: Schema.NullOr(Schema.NonEmptyArray(StringId)),
  /** The agents compared, or none when automations are. */
  agentIds: Schema.Array(StringId),
  automationIds: Schema.optionalKey(Schema.Array(AutomationId)),
  models: Schema.NonEmptyArray(TrimmedNonEmptyString),
};

export const BenchmarkInventory = Schema.Struct({
  agents: Schema.Array(Schema.Struct({ id: StringId, name: TrimmedNonEmptyString })),
  automations: Schema.Array(BenchmarkAutomation),
  tasks: Schema.Array(
    Schema.Struct({
      id: StringId,
      title: Schema.String,
      agentId: Schema.NullOr(StringId),
      automationId: Schema.NullOr(AutomationId),
      /** The one workflow step the benchmark's cases run on; absent when none does or they differ. */
      step: Schema.optionalKey(
        Schema.Struct({
          workflowId: StringId,
          workflowName: Schema.String,
          stepId: StringId,
          stepName: Schema.String,
        }),
      ),
      cases: Schema.Array(
        Schema.Struct({
          id: StringId,
          title: Schema.String,
          isReady: Schema.Boolean,
          /** Whether the case, made for a step path, still needs its inputs before it can run. */
          isAwaitingInputs: Schema.Boolean,
          resultDescription: Schema.NullOr(Schema.String),
          /** The phase that answered the handoff the case starts from. */
          handoffPhase: Schema.NullOr(Schema.Int),
          checks: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              kind: CheckKind,
              label: Schema.String,
              expected: Schema.Json,
            }),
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
      /** The automation whose first phase the run ran on a workflow step; null for other runs. */
      firstPhaseAutomationId: Schema.NullOr(AutomationId),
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
  records: Schema.optionalKey(
    Schema.Array(Schema.Struct({ key: TrimmedNonEmptyString, values: FieldValues })),
  ),
});
export type ExpectedOutput = typeof ExpectedOutput.Type;

/** How the run ends besides its values; the server binds step outcomes to the case's step. */
const ExpectedOutcome = Schema.Union([
  Schema.TaggedStruct("stepStatus", {
    expected: Schema.Literals(["working", "blocked", "completed"]),
  }),
  Schema.TaggedStruct("stepComments", { contains: Schema.optionalKey(TrimmedNonEmptyString) }),
  Schema.TaggedStruct("toolNotUsed", {
    name: TrimmedNonEmptyString,
    inputContains: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  /** How many records of a collection have these values when the run ends. */
  Schema.TaggedStruct("recordCount", {
    collectionId: StringId,
    values: Schema.Record(Schema.String, Schema.Json),
    count: NonNegativeInt,
  }),
  /** How many values at a path of the agent's JSON answer meet the expected one. */
  Schema.TaggedStruct("answerValue", {
    path: TrimmedNonEmptyString,
    expected: Schema.optionalKey(Schema.Json),
    count: Schema.optionalKey(NonNegativeInt),
  }),
]);
export type ExpectedOutcome = typeof ExpectedOutcome.Type;

const StepOutputs = {
  /** Whether the case runs on a workflow step, so step outcomes can be checked. */
  hasStep: Schema.Boolean,
  stepFields: Schema.Array(Field),
  stepValues: FieldValues,
  collections: Schema.Array(
    Schema.Struct({ collection: Collection, records: Schema.Array(CollectionRecordView) }),
  ),
};

export const BenchmarkTranscript = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      sessionId: Schema.String,
      message: SessionMessage.Info,
      /** The automation phase whose chat holds the message. */
      phase: Schema.optionalKey(Schema.Int),
    }),
  ),
);

/** What a benchmark runs on each case: one agent, or an automation's phases. */
const Target = {
  agentId: Schema.optionalKey(StringId),
  automationId: Schema.optionalKey(AutomationId),
};

export const Benchmarks = RpcGroup.make(
  Rpc.make("create", {
    payload: Target,
    success: StringId,
    error: Refused,
  }),
  Rpc.make("update", {
    payload: { taskId: StringId, ...Target },
    error: Refused,
  }),
  Rpc.make("delete", { payload: { taskId: StringId }, error: Refused }),
  Rpc.make("caseSource", {
    payload: { taskId: StringId, chatId: ChatId },
    success: Schema.Struct({
      /** The recorded input, without the handoff a later phase's input ends with. */
      input: Schema.String,
      files: Schema.Array(Schema.String),
      handoff: Schema.NullOr(Handoff),
      ...StepOutputs,
    }),
    error: Refused,
  }),
  Rpc.make("addCase", {
    payload: {
      taskId: StringId,
      title: Title,
      source: CaseSource,
      resultDescription: TrimmedNonEmptyString,
      outputs: Schema.Array(ExpectedOutput),
      outcomes: Schema.optionalKey(Schema.Array(ExpectedOutcome)),
      wholeCollectionIds: Schema.optionalKey(Schema.UniqueArray(StringId)),
      handoff: Schema.optionalKey(Handoff),
      /** An uploaded HAR of the pages the agent can browse. */
      capturedPages: Schema.optionalKey(AttachmentId),
      /** Records copied into the case beside what its ticket links. */
      pinnedRecords: Schema.optionalKey(Schema.Array(PinnedRecords)),
    },
    success: StringId,
    error: Refused,
  }),
  /**
   * Adds a case awaiting its inputs for each way a run of the task's agent or automation ends on
   * the step, as the workflow's latest version runs the step's automations (`getStepPaths`). Ways
   * the task already has a case for are skipped. Answers how many cases were added.
   */
  Rpc.make("addStepCases", {
    payload: {
      taskId: StringId,
      workflowId: StringId,
      stepId: StringId,
    },
    success: NonNegativeInt,
    error: Refused,
  }),
  Rpc.make("getCase", {
    payload: { taskId: StringId, caseId: StringId },
    success: Schema.Struct({
      revision: NonNegativeInt,
      title: Title,
      input: Schema.String,
      isRecorded: Schema.Boolean,
      files: Schema.Array(Schema.String),
      resultDescription: Schema.NullOr(TrimmedNonEmptyString),
      outputs: Schema.Array(ExpectedOutput),
      outcomes: Schema.Array(ExpectedOutcome),
      wholeCollectionIds: Schema.Array(StringId),
      handoff: Schema.NullOr(Handoff),
      /** The name of the case's HAR of captured pages. */
      capturedPages: Schema.NullOr(Schema.String),
      pinnedRecords: Schema.Array(PinnedRecords),
      /** How the step should end, for a case made for a step path. */
      stepEnding: Schema.optionalKey(StepEnding),
      ...StepOutputs,
    }),
    error: Refused,
  }),
  Rpc.make("updateCase", {
    payload: {
      taskId: StringId,
      caseId: StringId,
      revision: NonNegativeInt,
      title: Title,
      resultDescription: Schema.NullOr(TrimmedNonEmptyString),
      outputs: Schema.Array(ExpectedOutput),
      /** Each of these replaces what the case holds; absent, it is kept. */
      outcomes: Schema.optionalKey(Schema.Array(ExpectedOutcome)),
      wholeCollectionIds: Schema.optionalKey(Schema.UniqueArray(StringId)),
      handoff: Schema.optionalKey(Schema.NullOr(Handoff)),
      /** An uploaded HAR replacing the captured pages, or null to remove them. */
      capturedPages: Schema.optionalKey(Schema.NullOr(AttachmentId)),
      pinnedRecords: Schema.optionalKey(Schema.Array(PinnedRecords)),
      /**
       * A recorded run whose input, files and copy of its step the case takes, for a case that
       * has none recorded yet. A case made for a step path then also expects its ending.
       */
      recordedRun: Schema.optionalKey(ChatId),
      input: Schema.optionalKey(
        Schema.Struct({
          text: Schema.String,
          keptFiles: Schema.UniqueArray(NonNegativeInt),
          attachments: Schema.UniqueArray(AttachmentId),
        }),
      ),
    },
    error: Refused,
  }),
  Rpc.make("inventory", { success: BenchmarkInventory }),
  /** The runs, newest first, as `watchRuns` streams them: for callers that can't hold a stream. */
  Rpc.make("listRuns", { success: Schema.Array(BenchmarkRun) }),
  Rpc.make("watchRuns", { success: Schema.Array(BenchmarkRun), stream: true }),
  Rpc.make("transcript", {
    payload: {
      runId: StringId,
      caseId: StringId,
      agentId: StringId,
      automationId: Schema.optionalKey(AutomationId),
      model: Schema.String,
      kind: Schema.Literals(["candidate", "grader"]),
    },
    success: Schema.NullOr(Schema.String),
  }),
  Rpc.make("start", { payload: Selection, success: StringId, error: Refused }),
  /**
   * Continues an interrupted run, or a completed one with failed attempts: it runs again the
   * attempts that failed and those it never ran.
   */
  Rpc.make("resume", { payload: { runId: StringId }, error: Refused }),
  /** Stops a running run and the attempt it is running; it ends stopped, and can't resume. */
  Rpc.make("stop", { payload: { runId: StringId }, error: Refused }),
  Rpc.make("pinGrader", {
    payload: { runId: StringId, agentId: StringId, model: Schema.String },
    error: Refused,
  }),
  /** Replaces the task's rubric, or removes it with null, and unpins its grader. */
  Rpc.make("setRubric", {
    payload: { taskId: StringId, rubric: Schema.NullOr(Rubric) },
    error: Refused,
  }),
)
  .middleware(AdminOnly)
  .prefix("benchmarks.");
