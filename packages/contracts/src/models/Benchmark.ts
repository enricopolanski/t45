import { Session } from "@opencode/schema/session";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { AttachmentId, ChatContextId } from "./Attachment.ts";
import { AutomationId, Handoff } from "./Automation.ts";
import { ChatId } from "./Chat.ts";
import { RunStatus, type Trigger } from "./ChatOrigin.ts";
import {
  defaultValues,
  Field,
  FieldValues,
  GroupField,
  groupRows,
  isSecretField,
  recordKeys,
  resolveFieldPath,
} from "./Field.ts";
import { resolveRecordDisplay } from "./Layout.ts";
import { NonNegativeInt, Title, StringId, TrimmedNonEmptyString } from "./primitives.ts";
import { Collection, CollectionRecord } from "./Collection.ts";
import { FlowEnding, FlowPath, type StepFlow } from "./StepFlow.ts";
import {
  findStep,
  ownFields,
  Project,
  Step,
  stepInputFields,
  stepInTicket,
  Ticket,
  topLevelStep,
  Workflow,
  WorkflowVersion,
} from "./Workflow.ts";
import { AttachmentUploadInput } from "../resources/Attachments.ts";

const Criterion = Schema.Struct({ id: StringId, instruction: TrimmedNonEmptyString });
/** A record an attempt saved, as its grader reads it: the record's output values. */
export const GradedRecord = Schema.Struct({
  collectionId: StringId,
  key: Schema.String,
  values: Schema.Record(Schema.String, Schema.Json),
});
export type GradedRecord = typeof GradedRecord.Type;
const Sample = Schema.Struct({
  id: StringId,
  title: Title,
  input: Schema.String,
  answer: Schema.String,
  /** The case whose reference grades the sample, on the criteria the sample labels. */
  caseId: Schema.optionalKey(StringId),
  records: Schema.optionalKey(Schema.Array(GradedRecord)),
  labels: Schema.Record(StringId, Schema.Boolean),
});
/** How a grader judges a criterion; only an equivalent fact counts as correct. */
export const Verdict = Schema.Literals([
  "equivalent",
  "wrong_value",
  "wrong_property",
  "missing",
  "extra",
]);

const Check = Schema.Union([
  Schema.TaggedStruct("recordField", {
    label: Title,
    collectionId: StringId,
    recordKey: Schema.String,
    fieldId: TrimmedNonEmptyString,
    expected: Schema.Json,
  }),
  Schema.TaggedStruct("recordOutput", {
    label: Title,
    collectionId: StringId,
    recordKey: TrimmedNonEmptyString,
    expected: FieldValues,
  }),
  Schema.TaggedStruct("recordKeys", {
    label: Title,
    collectionId: StringId,
    expected: Schema.Array(Schema.String),
  }),
  Schema.TaggedStruct("recordImage", {
    label: Title,
    collectionId: StringId,
    recordKey: TrimmedNonEmptyString,
    fieldId: StringId,
  }),
  Schema.TaggedStruct("stepField", {
    label: Title,
    ticketId: StringId,
    stepId: StringId,
    fieldId: TrimmedNonEmptyString,
    expected: Schema.Json,
    isGroup: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("stepStatus", {
    label: Title,
    ticketId: StringId,
    stepId: StringId,
    expected: Schema.Literals(["working", "blocked", "completed", "left"]),
  }),
  /** Passes when the step has a comment, one containing the text when given (case ignored). */
  Schema.TaggedStruct("stepComments", {
    label: Title,
    ticketId: StringId,
    stepId: StringId,
    contains: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  /**
   * Passes when as many records of the collection as `count` have every field in `values`: text
   * containing the expected text (case ignored), null for an empty field, or else an equal value.
   */
  Schema.TaggedStruct("recordCount", {
    label: Title,
    collectionId: StringId,
    values: Schema.Record(Schema.String, Schema.Json),
    count: NonNegativeInt,
  }),
  Schema.TaggedStruct("tool", {
    label: Title,
    name: TrimmedNonEmptyString,
    input: Schema.Json,
  }),
  /**
   * Passes when no call of the tool, in any session, has an input containing the text; with no
   * text, when the tool is never called. Browsing is a shell call, so the text names its command.
   */
  Schema.TaggedStruct("toolNotUsed", {
    label: Title,
    name: TrimmedNonEmptyString,
    inputContains: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.TaggedStruct("answer", { label: Title, expected: Schema.String }),
  /**
   * Passes when as many values at `path` of the JSON answer as `count` (at least one when absent)
   * meet `expected` as a record count's values do; every value counts when nothing is expected.
   */
  Schema.TaggedStruct("answerValue", {
    label: Title,
    path: TrimmedNonEmptyString,
    expected: Schema.optionalKey(Schema.Json),
    count: Schema.optionalKey(NonNegativeInt),
  }),
  Schema.TaggedStruct("answerField", {
    label: Title,
    fieldId: TrimmedNonEmptyString,
    expected: Schema.Json,
  }),
]);
export type Check = typeof Check.Type;

/** What a result check checked: a case check's kind, or a rubric criterion. */
export const CheckKind = Schema.Literals([
  "recordField",
  "recordOutput",
  "recordKeys",
  "recordImage",
  "recordCount",
  "stepField",
  "stepStatus",
  "stepComments",
  "tool",
  "toolNotUsed",
  "answer",
  "answerValue",
  "answerField",
  "criterion",
]);
export type CheckKind = typeof CheckKind.Type;

export const PinnedRecords = Schema.Struct({
  collectionId: StringId,
  keys: Schema.NonEmptyArray(TrimmedNonEmptyString),
});
export type PinnedRecords = typeof PinnedRecords.Type;

/** A step run starts with this chart configuration. Only active visits can change after launch. */
export const ReplayPosition = Schema.Struct({
  execution: Schema.String,
  stepCount: NonNegativeInt,
  active: Schema.Record(StringId, Step.fields.status),
});
export type ReplayPosition = typeof ReplayPosition.Type;

const State = Schema.Struct({
  collections: Schema.optionalKey(Schema.Array(Collection)),
  records: Schema.optionalKey(Schema.Array(CollectionRecord)),
  /**
   * Collections held with all their records, such as lookup tables the agent searches. Of the
   * others, a workflow case seeds only the records its ticket links.
   */
  wholeCollectionIds: Schema.optionalKey(Schema.UniqueArray(StringId)),
  /** Records held beside those the ticket links, such as the rows of a large lookup table a case needs. */
  pinnedRecords: Schema.optionalKey(Schema.Array(PinnedRecords)),
  workflow: Schema.optionalKey(
    Schema.Struct({
      workflow: Workflow,
      version: WorkflowVersion,
      project: Project,
      ticket: Ticket,
      /** Cases recorded before charts used the initial configuration of the recorded step. */
      execution: Schema.optionalKey(Schema.String),
      stepId: StringId,
      automationId: AutomationId,
      members: Schema.optionalKey(
        Schema.Array(Schema.Struct({ stepId: StringId, userId: StringId })),
      ),
    }),
  ),
});
export type State = typeof State.Type;

export const BenchmarkCase = Schema.Struct({
  id: StringId,
  revision: Schema.optionalKey(NonNegativeInt),
  title: Title,
  input: Schema.String,
  phase: Schema.optionalKey(Schema.Int),
  /** The previous phase's answer, appended to the input as production hands it on. */
  handoff: Schema.optionalKey(Handoff),
  resultDescription: Schema.optionalKey(TrimmedNonEmptyString),
  sourceChats: Schema.optionalKey(Schema.UniqueArray(ChatId)),
  hasCapturedRecordImages: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        upload: AttachmentUploadInput,
        bytes: Schema.Uint8ArrayFromBase64,
        sourceId: Schema.optionalKey(AttachmentId),
        stepOnly: Schema.optionalKey(Schema.Boolean),
        contextId: Schema.optionalKey(ChatContextId),
        step: Schema.optionalKey(
          Schema.Struct({
            id: StringId,
            fieldKey: Schema.optionalKey(TrimmedNonEmptyString),
          }),
        ),
      }),
    ),
  ),
  /**
   * The web pages the agent can browse, as a HAR. An attempt's browser answers only from it, so
   * online research is the same each time; the agent never gets the file.
   */
  capturedPages: Schema.optionalKey(Schema.Struct({ name: Title, har: Schema.String })),
  state: Schema.optionalKey(State),
  checks: Schema.Array(Check),
  /** The path through a step's flow the case was drawn from, and how the step should end on it. */
  flowPath: Schema.optionalKey(
    Schema.Struct({
      workflowId: StringId,
      stepId: StringId,
      ...FlowPath.fields,
      ending: FlowEnding,
    }),
  ),
});
export type BenchmarkCase = typeof BenchmarkCase.Type;

/** An isolated replay keeps visit history, but no addresses into the source program runtime. */
export const isolateReplayTicket = (ticket: Ticket): Ticket => ({
  ...ticket,
  steps: ticket.steps.map((step) => Struct.omit(step, ["programCalls"])),
});

/** Enters the recorded step anew in the isolated ticket. IDs remain stable for prompts and checks. */
export function createReplayTicket(
  ticket: Ticket,
  version: WorkflowVersion,
  stepId: string,
  position?: ReplayPosition,
) {
  const source = stepInTicket(ticket, stepId);
  if (source === null) return null;
  const sourceDefinition = findStep(version.steps, source.stepDefinitionId)?.step;
  if (sourceDefinition === undefined) return null;
  const root = topLevelStep(ticket, source);
  const first = ticket.steps.indexOf(root);
  const last = ticket.steps.findIndex((step, index) => index > first && step.parentStepId === null);
  const visits = ticket.steps.slice(0, position?.stepCount ?? (last === -1 ? undefined : last));
  if (position && position.active[stepId]?.type !== "working") return null;
  const referencedInputs = stepInputFields(
    version.steps,
    { ...ticket, steps: visits },
    sourceDefinition,
  );
  const steps = visits.slice(0, first);
  for (const step of visits.slice(first)) {
    // A completed parallel region stays complete. Keep prior visits in a loop as history.
    const status = position?.active[step.id];
    if (position && !status) {
      steps.push(step);
      continue;
    }
    const definition = findStep(version.steps, step.stepDefinitionId)?.step;
    if (definition === undefined) return null;
    const inputs = [
      ...definition.providedInputs.map(({ field }) => field),
      ...referencedInputs.flatMap(({ source, field }) => (source.id === step.id ? [field] : [])),
    ];
    const values = Object.fromEntries(
      Object.entries(step.values).filter(
        ([path]) => typeof resolveFieldPath(inputs, path) !== "string",
      ),
    );
    steps.push(
      Step.make({
        id: step.id,
        stepDefinitionId: step.stepDefinitionId,
        parentStepId: step.parentStepId,
        assignee: step.assignee,
        status: status ?? { type: "working", at: step.status.at },
        values: { ...defaultValues(ownFields(definition)), ...values },
      }),
    );
  }
  return isolateReplayTicket({ ...ticket, status: { type: "open" }, steps });
}

export function getReplayRecordKeys(ticket: Ticket, version: WorkflowVersion) {
  const keysByCollection = new Map<string, Set<string>>();
  for (const step of ticket.steps) {
    const definition = findStep(version.steps, step.stepDefinitionId)?.step;
    if (definition === undefined) continue;
    for (const field of ownFields(definition)) {
      if (field.type !== "records") continue;
      const keys = keysByCollection.get(field.collectionId) ?? new Set<string>();
      for (const key of recordKeys(step.values[field.id])) keys.add(key);
      keysByCollection.set(field.collectionId, keys);
    }
  }
  return keysByCollection;
}

export const Rubric = Schema.Struct({
  criteria: Schema.NonEmptyArray(Criterion),
  goldenAnswer: Schema.optionalKey(Schema.String),
  samples: Schema.NonEmptyArray(Sample),
  /** The collections whose records an attempt saved the grader reads beside its answer. */
  collectionIds: Schema.optionalKey(Schema.UniqueArray(StringId)),
  /**
   * Each graded case's reference and its own criteria, graded beside the rubric's. When given,
   * the rubric grades only these cases.
   */
  cases: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        caseId: StringId,
        reference: Schema.String,
        criteria: Schema.Array(Criterion),
      }),
    ),
  ),
});
export type Rubric = typeof Rubric.Type;

export const BenchmarkTask = Schema.Struct({
  id: StringId,
  /** Previous drafts can have a title without a target agent. */
  title: Schema.optionalKey(Title),
  agentId: Schema.optionalKey(StringId),
  /** Instead of one agent, an automation's phases run on each case's step, starting from the first. */
  automationId: Schema.optionalKey(AutomationId),
  // A new benchmark starts as a draft with no cases.
  cases: Schema.Array(BenchmarkCase),
  rubric: Schema.optionalKey(Rubric),
});
export type BenchmarkTask = typeof BenchmarkTask.Type;

export const Mode = Schema.Literals(["candidates", "graders"]);
export type Mode = typeof Mode.Type;

export const ResultCheck = Schema.Struct({
  label: Schema.String,
  /** Absent on attempts recorded before checks carried it. */
  kind: Schema.optionalKey(CheckKind),
  isCorrect: Schema.Boolean,
  detail: Schema.String,
  comparison: Schema.optionalKey(
    Schema.Struct({
      expected: Schema.optionalKey(Schema.Json),
      actual: Schema.optionalKey(Schema.Json),
      field: Schema.optionalKey(Field),
      fields: Schema.optionalKey(Schema.Array(Field)),
    }),
  ),
});
export const Measurement = Schema.Struct({
  model: Schema.NullOr(Schema.String),
  cost: Schema.Number,
  elapsedMs: Schema.Number,
  failure: Schema.NullOr(Schema.String),
  rootSessionId: Schema.optionalKey(Session.ID),
});
/** An automation compared in a run, with the agent of each of its phases. */
export const BenchmarkAutomation = Schema.Struct({
  id: AutomationId,
  title: Title,
  phases: Schema.Array(
    Schema.Struct({
      title: Schema.optionalKey(Title),
      agentId: StringId,
      agentName: Schema.String,
    }),
  ),
});
export type BenchmarkAutomation = typeof BenchmarkAutomation.Type;

export const Attempt = Schema.Struct({
  caseId: StringId,
  caseTitle: Title,
  /** The case's input when the attempt ran; absent on attempts recorded before it was kept. */
  input: Schema.optionalKey(Schema.String),
  resultDescription: Schema.optionalKey(TrimmedNonEmptyString),
  /** The agent, or an automation's first agent. */
  agentId: StringId,
  automationId: Schema.optionalKey(AutomationId),
  /** The chat each phase of an automation ran in, in order. */
  phases: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        phase: Schema.Int,
        agentId: StringId,
        rootSessionId: Session.ID,
        status: Schema.optionalKey(RunStatus),
        cost: Schema.optionalKey(Schema.Number),
        elapsedMs: Schema.optionalKey(Schema.Number),
        /** What the phase answered last, which the next phase received. */
        answer: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  /** How the case's workflow step stood when the attempt ended. */
  outcome: Schema.optionalKey(
    Schema.Struct({
      status: Schema.Literals(["working", "blocked", "completed", "left"]),
      reason: Schema.optionalKey(Schema.String),
    }),
  ),
  /** The previous phase's answer the case handed on. */
  handoff: Schema.optionalKey(Handoff),
  model: Schema.String,
  candidate: Measurement,
  grader: Schema.NullOr(Measurement),
  checks: Schema.Array(ResultCheck),
});
export type Attempt = typeof Attempt.Type;

export const BenchmarkRun = Schema.Struct({
  id: StringId,
  taskId: StringId,
  taskTitle: Title,
  mode: Mode,
  startedAt: Schema.DateTimeUtcFromString,
  status: Schema.Literals(["running", "completed", "interrupted"]),
  caseCount: Schema.Number,
  caseIds: Schema.optionalKey(Schema.UniqueArray(StringId)),
  agents: Schema.Array(Schema.Struct({ id: StringId, name: Schema.String })),
  /** Compared instead of agents. */
  automations: Schema.optionalKey(Schema.Array(BenchmarkAutomation)),
  models: Schema.Array(Schema.String),
  attempts: Schema.Array(Attempt),
});
export type BenchmarkRun = typeof BenchmarkRun.Type;

/** The comparison row an attempt belongs to: its automation, or else its agent. */
export const getCandidateId = (attempt: Pick<Attempt, "agentId" | "automationId">) =>
  attempt.automationId ?? attempt.agentId;

/** The rows of a run's comparison: its automations, or else its agents. */
export const getCandidates = (run: Pick<BenchmarkRun, "agents" | "automations">) =>
  run.automations?.map(({ id, title }) => ({ id, name: title })) ?? run.agents;

/** The columns of a run's comparison: each variant on each model. */
export const getColumns = (run: Pick<BenchmarkRun, "agents" | "automations" | "models">) =>
  getCandidates(run).flatMap(({ id, name }) =>
    run.models.map((model) => ({ candidateId: id, name, model })),
  );

/**
 * The attempts a run still owes, in the order it runs them: each candidate, model and case it
 * compares that has no recorded attempt. A run that resumes runs only these.
 */
export const getOwedAttempts = (
  run: Pick<BenchmarkRun, "agents" | "automations" | "models" | "caseIds" | "attempts">,
) => {
  const recorded = new Set(
    run.attempts.map((attempt) =>
      [getCandidateId(attempt), attempt.model, attempt.caseId].join("\n"),
    ),
  );
  return getCandidates(run).flatMap(({ id: candidateId }) =>
    run.models.flatMap((model) =>
      (run.caseIds ?? [])
        .filter((caseId) => !recorded.has([candidateId, model, caseId].join("\n")))
        .map((caseId) => ({ candidateId, model, caseId })),
    ),
  );
};

/** Whether a case drawn from a flow path has nothing to start from yet, as it begins. */
export const isAwaitingInputs = (example: BenchmarkCase) =>
  example.flowPath !== undefined &&
  example.input.trim() === "" &&
  (example.files?.length ?? 0) === 0 &&
  example.state === undefined &&
  example.handoff === undefined;

/**
 * How the step must end on a case drawn from a flow path, once the case runs on a ticket: blocked
 * with a comment at a stop, completed at the end.
 */
export const getFlowEndingOutcomes = (ending: FlowEnding) =>
  ending._tag === "stop"
    ? ([
        { _tag: "stepStatus", expected: "blocked" },
        {
          _tag: "stepComments",
          ...(ending.comment === undefined ? {} : { contains: ending.comment }),
        },
      ] as const)
    : ([{ _tag: "stepStatus", expected: "completed" }] as const);

export const isReady = (task: BenchmarkTask, example: BenchmarkCase) =>
  !isAwaitingInputs(example) && (example.checks.length > 0 || task.rubric !== undefined);

/** The automation whose first phase the run ran on a workflow step, as an automation's case must. */
export const getFirstPhaseAutomationId = (trigger: Trigger) =>
  trigger.type === "step" && trigger.phase === undefined ? trigger.automationId : null;

export const isRecordedCase = (example: BenchmarkCase) =>
  (example.sourceChats?.length ?? 0) > 0 || example.state?.workflow !== undefined;

export function getOutputFields(fields: ReadonlyArray<Field>): ReadonlyArray<Field> {
  return fields.flatMap<Field>((field) => {
    if (field.type === "file" || isSecretField(field)) return [];
    if (field.type !== "group") return [field];
    return [GroupField.make({ ...field, fields: getOutputFields(field.fields) })];
  });
}

export function getRecordOutputFields(collection: Collection) {
  const imageId = resolveRecordDisplay(collection).image?.id;
  return getOutputFields(collection.fields).filter(
    (field) =>
      field.id !== collection.primaryKeyFieldId &&
      field.id !== imageId &&
      (field.type !== "group" || field.fields.length > 0),
  );
}

export const getRecordOutputValues = (collection: Collection, values: FieldValues) => {
  const fields = getRecordOutputFields(collection);
  return Object.fromEntries(
    Object.entries(values).filter(([key]) => typeof resolveFieldPath(fields, key) !== "string"),
  );
};

export function withRecordOutputValues(
  collection: Collection,
  values: FieldValues,
  output: FieldValues,
) {
  const before = getRecordOutputValues(collection, values);
  return {
    ...Object.fromEntries(Object.entries(values).filter(([key]) => !Object.hasOwn(before, key))),
    ...output,
  };
}

export function readRecordOutput(collection: Collection, values: FieldValues) {
  return Object.fromEntries(
    getRecordOutputFields(collection).flatMap((field) => {
      const output = readStepOutput(field, values);
      return output === undefined ? [] : [[field.id, output]];
    }),
  );
}

/** Groups compare their row contents because a replay can assign different row IDs. */
export function readStepOutput(
  field: Field,
  values: FieldValues,
  path = field.id,
): Schema.Json | undefined {
  if (field.type === "file" || isSecretField(field)) return undefined;
  const value = Object.hasOwn(values, path) ? values[path] : undefined;
  if (field.type !== "group") return value;
  const rows = groupRows(field, value).map((rowId) => {
    const prefix = rowId === null ? path : `${path}.${rowId}`;
    return Object.fromEntries(
      field.fields.flatMap((child) => {
        const output = readStepOutput(child, values, `${prefix}.${child.id}`);
        return output === undefined ? [] : [[child.id, output]];
      }),
    );
  });
  if (field.repeatable) return value === undefined ? undefined : rows;
  const [row] = rows;
  return row !== undefined && Object.keys(row).length > 0 ? row : undefined;
}

/** Rebuilds the form values from a saved comparison, giving group rows local IDs. */
export function stepOutputValues(field: Field, output: Schema.Json, path = field.id): FieldValues {
  if (field.type !== "group") return { [path]: output };
  const rows = field.repeatable ? (Array.isArray(output) ? output : []) : [output];
  const ids = rows.map((_, index) => `entry-${index + 1}`);
  return Object.fromEntries([
    ...(field.repeatable ? [[path, ids]] : []),
    ...rows.flatMap((row, index) => {
      if (!isJsonObject(row)) return [];
      const prefix = field.repeatable ? `${path}.${ids[index]}` : path;
      return field.fields.flatMap((child) => {
        const value = Object.hasOwn(row, child.id) ? row[child.id] : undefined;
        return value === undefined
          ? []
          : Object.entries(stepOutputValues(child, value, `${prefix}.${child.id}`));
      });
    }),
  ]);
}
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json));

/** Whether a checked value meets the expected one: text contains it (case ignored), null is empty, else equal. */
export function meetsExpected(actual: unknown, expected: Schema.Json): boolean {
  if (expected === null)
    return (
      actual === undefined ||
      actual === null ||
      actual === "" ||
      (Array.isArray(actual) && actual.length === 0)
    );
  if (typeof expected === "string")
    return (
      (typeof actual === "string" || typeof actual === "number") &&
      String(actual).toLowerCase().includes(expected.toLowerCase())
    );
  if (typeof expected === "number")
    return (
      actual === expected ||
      (typeof actual === "string" && Number(actual.trim().replace(",", ".")) === expected)
    );
  return Equal.equals(actual, expected);
}

/**
 * The values at a dot path of the JSON an answer ends with, bare or in a ```json fence; `*` takes
 * every element of an array. A missing key gives undefined. Null when the answer holds no JSON.
 */
export function readAnswerValues(answer: string, path: string): ReadonlyArray<unknown> | null {
  const fenced = [...answer.matchAll(/```(?:json)?\s*([\s\S]*?)```/gu)].at(-1)?.[1];
  let json: unknown;
  try {
    json = JSON.parse((fenced ?? answer).trim());
  } catch {
    return null;
  }
  return path.split(".").reduce<ReadonlyArray<unknown>>(
    (values, segment) =>
      values.flatMap((value) => {
        if (segment === "*") return Array.isArray(value) ? value : [];
        return typeof value === "object" && value !== null && !Array.isArray(value)
          ? [(value as Record<string, unknown>)[segment]]
          : [undefined];
      }),
    [json],
  );
}

export const isComplete = (attempt: Attempt) =>
  attempt.candidate.failure === null && (attempt.grader?.failure ?? null) === null;

/** Whether the attempt ran and was graded to the end and every one of its checks holds. */
export const isPassed = (attempt: Attempt) =>
  isComplete(attempt) &&
  attempt.checks.length > 0 &&
  attempt.checks.every((check) => check.isCorrect);

const median = (values: ReadonlyArray<number>) => {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** The attempts of one column of a run's comparison: a variant on a model. */
export const getColumnAttempts = (
  run: Pick<BenchmarkRun, "attempts">,
  column: { readonly candidateId: string; readonly model: string },
) =>
  run.attempts.filter(
    (attempt) => getCandidateId(attempt) === column.candidateId && attempt.model === column.model,
  );

/**
 * One variant and model's attempts: the cases passed, and what a finished case took in the
 * middle. An attempt that stopped early costs little, so it would make a broken variant look cheap.
 */
export const summarize = (attempts: ReadonlyArray<Attempt>) => {
  const finished = attempts.filter(isComplete).map(({ candidate }) => candidate);
  const checks = attempts.flatMap((attempt) => attempt.checks);
  return {
    cases: attempts.length,
    passed: attempts.filter(isPassed).length,
    checks: checks.length,
    checksPassed: checks.filter(({ isCorrect }) => isCorrect).length,
    medianCost: median(finished.map(({ cost }) => cost)),
    medianElapsedMs: median(finished.map(({ elapsedMs }) => elapsedMs)),
    // Every attempt spent, stopped ones included.
    totalCost: attempts.reduce((sum, { candidate }) => sum + candidate.cost, 0),
    totalElapsedMs: attempts.reduce((sum, { candidate }) => sum + candidate.elapsedMs, 0),
  };
};

/** What a run's attempts did at one node or arrow of a step's flow. */
export interface FlowSpotResult {
  /** The attempts whose case's path takes the node or arrow. */
  readonly attempts: ReadonlyArray<Attempt>;
  readonly passed: number;
  readonly medianCost: number | null;
  readonly medianElapsedMs: number | null;
}

/**
 * What a node or arrow measures of an attempt: a box its automation's phase owns, every run of
 * that phase, and none when it never ran; a box the automation owns whole, and the ending, the
 * whole attempt; any other spot nothing, so the attempt's total isn't repeated along its path.
 */
const measureAt = (node: StepFlow["nodes"][number] | undefined, attempt: Attempt) => {
  if (node?._tag === "stop" || node?._tag === "end") return attempt.candidate;
  if (
    node?._tag !== "box" ||
    node.automationId === undefined ||
    node.automationId !== attempt.automationId
  )
    return null;
  if (node.phase === undefined) return attempt.candidate;
  const runs = (attempt.phases ?? []).filter(
    (each) => each.phase === node.phase && each.cost !== undefined && each.elapsedMs !== undefined,
  );
  return runs.length === 0
    ? null
    : {
        cost: runs.reduce((sum, { cost = 0 }) => sum + cost, 0),
        elapsedMs: runs.reduce((sum, { elapsedMs = 0 }) => sum + elapsedMs, 0),
      };
};

/**
 * What attempts on cases drawn from the step's flow did at each node and arrow: an attempt counts,
 * passed or not, at every node and arrow of the path its case was drawn from. Like `summarize`,
 * cost and time are medians of finished attempts, of what `measureAt` gives the spot.
 */
export const getFlowResults = (
  flow: StepFlow,
  step: { readonly workflowId: string; readonly stepId: string },
  cases: ReadonlyArray<Pick<BenchmarkCase, "id" | "flowPath">>,
  attempts: ReadonlyArray<Attempt>,
) => {
  const paths = new Map(
    cases.flatMap(({ id, flowPath }) =>
      flowPath?.workflowId === step.workflowId && flowPath.stepId === step.stepId
        ? [[id, flowPath]]
        : [],
    ),
  );

  const collect = (ids: (path: FlowPath) => ReadonlyArray<string>, isNode: boolean) => {
    const crossing = new Map<
      string,
      Array<{ attempt: Attempt; measure: ReturnType<typeof measureAt> }>
    >();
    for (const attempt of attempts) {
      const path = paths.get(attempt.caseId);
      if (path === undefined) continue;
      for (const id of ids(path)) {
        const node = isNode ? flow.nodes.find((each) => each.id === id) : undefined;
        crossing.set(id, [
          ...(crossing.get(id) ?? []),
          { attempt, measure: measureAt(node, attempt) },
        ]);
      }
    }
    return new Map(
      Array.from(crossing, ([id, entries]): [string, FlowSpotResult] => {
        const finished = entries.flatMap(({ attempt, measure }) =>
          isComplete(attempt) && measure !== null ? [measure] : [],
        );
        return [
          id,
          {
            attempts: entries.map(({ attempt }) => attempt),
            passed: entries.filter(({ attempt }) => isPassed(attempt)).length,
            medianCost: median(finished.map(({ cost }) => cost)),
            medianElapsedMs: median(finished.map(({ elapsedMs }) => elapsedMs)),
          },
        ];
      }),
    );
  };
  return {
    nodes: collect(({ nodeIds }) => nodeIds, true),
    edges: collect(({ edgeIds }) => edgeIds, false),
  };
};

/**
 * The column that did best: most cases passed, then most checks passed, then the cheapest.
 * Null until two columns have attempts to compare.
 */
export const getBestColumn = <C>(
  columns: ReadonlyArray<{ readonly column: C; readonly summary: ReturnType<typeof summarize> }>,
) => {
  const ranked = rankColumns(columns);
  return ranked.length < 2 ? null : ranked[0]!.column;
};

const rankColumns = <C extends { readonly summary: ReturnType<typeof summarize> }>(
  columns: ReadonlyArray<C>,
) =>
  columns
    .filter(({ summary }) => summary.cases > 0)
    .toSorted(
      (a, b) =>
        b.summary.passed - a.summary.passed ||
        b.summary.checksPassed / Math.max(b.summary.checks, 1) -
          a.summary.checksPassed / Math.max(a.summary.checks, 1) ||
        a.summary.totalCost - b.summary.totalCost,
    );

/**
 * A benchmark's best setup so far: the best column of its candidates run that reached the most
 * cases, the newest of those, so a quick run on one case, or one cut short, doesn't stand for the
 * benchmark. A run still going has not reached its cases yet, so it doesn't count. Null before any
 * candidate attempt.
 */
export const getBestSetup = <
  R extends Pick<
    BenchmarkRun,
    "mode" | "status" | "startedAt" | "agents" | "automations" | "models" | "attempts"
  >,
>(
  runs: ReadonlyArray<R>,
) => {
  const reached = (run: R) => new Set(run.attempts.map(({ caseId }) => caseId)).size;
  const run = runs
    .filter(
      ({ mode, status, attempts }) =>
        mode === "candidates" && status !== "running" && attempts.length > 0,
    )
    .toSorted(
      (a, b) =>
        reached(b) - reached(a) ||
        DateTime.toEpochMillis(b.startedAt) - DateTime.toEpochMillis(a.startedAt),
    )[0];
  if (run === undefined) return null;
  const [best] = rankColumns(
    getColumns(run).map((column) => ({
      column,
      summary: summarize(getColumnAttempts(run, column)),
    })),
  );
  return best === undefined ? null : { run, ...best };
};

/**
 * What a run of the benchmark compares, so every row of it answers the same task the same way:
 * an agent's benchmark compares agents at the boundary its cases stand at, an automation's
 * compares automations on its cases' step. Graders are agents whatever the benchmark.
 */
export const getComparedKind = (
  task: { readonly automationId?: string | null | undefined },
  mode: Mode,
) => (mode === "candidates" && task.automationId != null ? "automations" : "agents");

/** The workflow step a case runs on, by its definition id. */
const getCaseStep = (example: Pick<BenchmarkCase, "flowPath" | "state">) => {
  if (example.flowPath !== undefined)
    return { workflowId: example.flowPath.workflowId, stepId: example.flowPath.stepId };
  const recorded = example.state?.workflow;
  if (recorded === undefined) return null;
  const step = stepInTicket(recorded.ticket, recorded.stepId);
  return step === null ? null : { workflowId: recorded.workflow.id, stepId: step.stepDefinitionId };
};

/** The one step a benchmark's cases run on; null when none runs on a step or they differ. */
export const getBenchmarkStep = (
  cases: ReadonlyArray<Pick<BenchmarkCase, "flowPath" | "state">>,
) => {
  const steps = cases.flatMap((example) => getCaseStep(example) ?? []);
  const [first] = steps;
  return first !== undefined &&
    steps.every(
      ({ workflowId, stepId }) => workflowId === first.workflowId && stepId === first.stepId,
    )
    ? first
    : null;
};

/**
 * What an attempt's cell says: whether the variant failed to finish, the grader failed, the step
 * ended otherwise than expected, or how many checks failed.
 */
export function getVerdict(attempt: Attempt) {
  if (attempt.candidate.failure !== null) return { kind: "unfinished" } as const;
  if (!isComplete(attempt)) return { kind: "ungraded" } as const;
  const outcomeCheck = attempt.checks.find(({ kind }) => kind === "stepStatus");
  const outcome = outcomeCheck === undefined ? undefined : attempt.outcome?.status;
  if (isPassed(attempt)) return { kind: "passed", outcome } as const;
  if (outcomeCheck?.isCorrect === false && outcome !== undefined)
    return { kind: "outcome", outcome } as const;
  return {
    kind: "checks",
    failed: attempt.checks.filter(({ isCorrect }) => !isCorrect).length,
  } as const;
}

/**
 * Where an attempt went wrong, as far as it is known, and the phase whose chat shows it. A run
 * that did not finish names its phase; a step that ended otherwise than expected ended in its
 * last phase. Other checks name no phase, so only the last phase's chat is offered.
 */
export function getFailurePoint(attempt: Attempt) {
  const phases = attempt.phases ?? [];
  const check = attempt.checks.find(({ isCorrect }) => !isCorrect);
  const { failure, rootSessionId } = attempt.candidate;
  const last = phases.at(-1)?.phase;
  if (failure !== null) {
    const phase = phases.find((each) => each.rootSessionId === rootSessionId)?.phase;
    // A skipped phase or another model fails the attempt in no one phase.
    return phase === undefined
      ? ({ at: null, phase: last, failure, check } as const)
      : ({ at: "failed", phase, failure, check } as const);
  }
  if (check === undefined) return null;
  const isOutcomeWrong = attempt.checks.some(
    ({ kind, isCorrect }) => !isCorrect && kind === "stepStatus",
  );
  return {
    at: isOutcomeWrong && last !== undefined ? "ended" : null,
    phase: last,
    failure,
    check,
  } as const;
}

export class Refused extends Schema.TaggedError<Refused>()("BenchmarkRefused", {
  message: Schema.String,
}) {}
