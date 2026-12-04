import { Session } from "@opencode/schema/session";
import * as Schema from "effect/Schema";

import { AttachmentId, ChatContextId } from "./Attachment.ts";
import { AutomationId } from "./Automation.ts";
import { ChatId } from "./Chat.ts";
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
const Sample = Schema.Struct({
  id: StringId,
  title: Title,
  input: Schema.String,
  answer: Schema.String,
  labels: Schema.Record(StringId, Schema.Boolean),
});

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
    expected: Schema.Literals(["working", "blocked", "completed"]),
  }),
  Schema.TaggedStruct("tool", {
    label: Title,
    name: TrimmedNonEmptyString,
    input: Schema.Json,
  }),
  Schema.TaggedStruct("answer", { label: Title, expected: Schema.String }),
  Schema.TaggedStruct("answerField", {
    label: Title,
    fieldId: TrimmedNonEmptyString,
    expected: Schema.Json,
  }),
]);
export type Check = typeof Check.Type;

const State = Schema.Struct({
  collections: Schema.optionalKey(Schema.Array(Collection)),
  records: Schema.optionalKey(Schema.Array(CollectionRecord)),
  workflow: Schema.optionalKey(
    Schema.Struct({
      workflow: Workflow,
      version: WorkflowVersion,
      project: Project,
      ticket: Ticket,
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
  state: Schema.optionalKey(State),
  checks: Schema.Array(Check),
});
export type BenchmarkCase = typeof BenchmarkCase.Type;

/** Enters the recorded step anew in the isolated ticket. IDs remain stable for prompts and checks. */
export function createReplayTicket(ticket: Ticket, version: WorkflowVersion, stepId: string) {
  const source = stepInTicket(ticket, stepId);
  if (source === null) return null;
  const sourceDefinition = findStep(version.steps, source.stepDefinitionId)?.step;
  if (sourceDefinition === undefined) return null;
  const referencedInputs = stepInputFields(version.steps, ticket, sourceDefinition);
  const root = topLevelStep(ticket, source);
  const first = ticket.steps.indexOf(root);
  const last = ticket.steps.findIndex((step, index) => index > first && step.parentStepId === null);
  const steps = ticket.steps.slice(0, first);
  for (const step of ticket.steps.slice(first, last === -1 ? undefined : last)) {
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
        status: { type: "working", at: step.status.at },
        values: { ...defaultValues(ownFields(definition)), ...values },
      }),
    );
  }
  return { ...ticket, status: { type: "open" }, steps } satisfies Ticket;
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

export const BenchmarkTask = Schema.Struct({
  id: StringId,
  /** Previous drafts can have a title without a target agent. */
  title: Schema.optionalKey(Title),
  agentId: Schema.optionalKey(StringId),
  // A new benchmark starts as a draft with no cases.
  cases: Schema.Array(BenchmarkCase),
  rubric: Schema.optionalKey(
    Schema.Struct({
      criteria: Schema.NonEmptyArray(Criterion),
      goldenAnswer: Schema.optionalKey(Schema.String),
      samples: Schema.NonEmptyArray(Sample),
    }),
  ),
});
export type BenchmarkTask = typeof BenchmarkTask.Type;

export const Mode = Schema.Literals(["candidates", "graders"]);
export type Mode = typeof Mode.Type;

export const ResultCheck = Schema.Struct({
  label: Schema.String,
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
export const Attempt = Schema.Struct({
  caseId: StringId,
  caseTitle: Title,
  resultDescription: Schema.optionalKey(TrimmedNonEmptyString),
  agentId: StringId,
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
  models: Schema.Array(Schema.String),
  attempts: Schema.Array(Attempt),
});
export type BenchmarkRun = typeof BenchmarkRun.Type;

export const isReady = (task: BenchmarkTask, example: BenchmarkCase) =>
  example.checks.length > 0 || task.rubric !== undefined;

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

export const isComplete = (attempt: Attempt) =>
  attempt.candidate.failure === null && (attempt.grader?.failure ?? null) === null;

export const summarize = (attempts: ReadonlyArray<Attempt>) => {
  const checks = attempts.flatMap((attempt) => attempt.checks);
  const correct = checks.filter((check) => check.isCorrect).length;
  return {
    correct,
    incorrect: checks.length - correct,
    entirelyCorrect: attempts.filter(
      (attempt) =>
        isComplete(attempt) &&
        attempt.checks.length > 0 &&
        attempt.checks.every((check) => check.isCorrect),
    ).length,
    failures: attempts.filter((attempt) => !isComplete(attempt)).length,
    cost: attempts.reduce((total, attempt) => total + attempt.candidate.cost, 0),
    elapsedMs: attempts.reduce((total, attempt) => total + attempt.candidate.elapsedMs, 0),
  };
};

export class Refused extends Schema.TaggedError<Refused>()("BenchmarkRefused", {
  message: Schema.String,
}) {}
