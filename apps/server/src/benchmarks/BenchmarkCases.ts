import {
  type AttachmentId,
  ChatAttachment,
  isAttachmentImageMimeType,
  limitRefusal,
} from "@t45/contracts/models/Attachment";
import { CurrentActor } from "@t45/contracts/auth/Authorization";
import type { AutomationId } from "@t45/contracts/models/Automation";
import {
  type BenchmarkCase,
  type Check,
  createReplayTicket,
  getOutputFields,
  getRecordOutputFields,
  getRecordOutputValues,
  getReplayRecordKeys,
  isRecordedCase,
  Refused,
  type State,
  stepOutputValues,
  withRecordOutputValues,
} from "@t45/contracts/models/Benchmark";
import type { ChatId, InputPayload } from "@t45/contracts/models/Chat";
import type { CollectionRecord } from "@t45/contracts/models/Collection";
import {
  type Field,
  type FieldValues,
  isSecretField,
  recordKeys,
  resolveFieldPath,
  valuesProblem,
} from "@t45/contracts/models/Field";
import { listFieldFiles, resolveRecordDisplay } from "@t45/contracts/models/Layout";
import { findStep, stepInTicket } from "@t45/contracts/models/Workflow";
import { AttachmentUploadInput } from "@t45/contracts/resources/Attachments";
import type { ExpectedOutput } from "@t45/contracts/resources/Benchmarks";
import type { FieldView, StepSnapshot } from "@t45/contracts/resources/Workflows";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AttachmentRepository, isAttachmentId } from "../attachments/AttachmentRepository.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { CollectionRepository } from "../collections/CollectionRepository.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { CollectionService } from "../collections/CollectionService.ts";
import { ProjectRepository } from "../workflows/ProjectRepository.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";

const refuse = (message: string) => new Refused({ message });
const decodeChatAttachment = Schema.decodeEffect(ChatAttachment);
const decodeUploadInput = Schema.decodeUnknownOption(AttachmentUploadInput);

export const attachmentInputs = Effect.fnUntraced(function* (
  ids: ReadonlyArray<AttachmentId>,
  uploader: string,
) {
  const files = yield* (yield* AttachmentRepository).forIds(ids);
  if (files.length !== ids.length || files.some((file) => file.uploader !== uploader))
    return yield* refuse("Some case attachments are unavailable.");
  return yield* Effect.forEach(files, (file) =>
    decodeChatAttachment({
      ...file,
      type: isAttachmentImageMimeType(file.mimeType) ? "image" : "file",
    }).pipe(Effect.mapError(() => refuse("Some case attachments could not be copied."))),
  );
});

export const historyInput = Effect.fnUntraced(function* (agentId: string, chatId: ChatId) {
  const repository = yield* ChatRepository;
  const origin = yield* repository.origins.get(chatId);
  const chat = yield* repository.get(chatId);
  if (origin?.kind !== "automation" || chat?.agentId !== agentId)
    return yield* refuse("Choose a recorded run by this benchmark's agent.");
  if (chat.status === "running") return yield* refuse("Wait until the agent's run ends.");
  const input = yield* repository.firstInput(chatId);
  if (input === null) return yield* refuse("This run has no saved input.");
  return { input, trigger: origin.trigger };
});

export const loadStepContext = Effect.fnUntraced(function* (
  automationId: AutomationId,
  stepId: string,
) {
  const tickets = yield* TicketRepository;
  const ticket = yield* tickets.getByStepId(stepId);
  if (ticket === null) return yield* refuse("This run's ticket is unavailable.");
  const step = stepInTicket(ticket, stepId);
  const projects = yield* ProjectRepository;
  const project = yield* projects.get(ticket.projectId);
  const workflows = yield* WorkflowRepository;
  const version = yield* workflows.versions.get(ticket.workflowVersionId);
  if (project === null || version === null || step === null)
    return yield* refuse("This run's workflow step is unavailable.");
  const workflow = yield* workflows.get(project.workflowId);
  const definition = findStep(version.steps, step.stepDefinitionId)?.step;
  if (workflow === null || definition === undefined)
    return yield* refuse("This run's workflow definition is unavailable.");
  const snapshot =
    step.status.type === "completed" ? yield* tickets.completedSteps.get(stepId) : null;
  return { workflow, project, version, ticket, step, definition, automationId, snapshot };
});

type StepContext = Effect.Success<ReturnType<typeof loadStepContext>>;
type CaseFile = NonNullable<BenchmarkCase["files"]>[number];

const getCollectionIds = (fields: ReadonlyArray<Field>): ReadonlyArray<string> =>
  fields.flatMap((field) => {
    if (field.type === "records") return [field.collectionId];
    if (field.type === "group") return getCollectionIds(field.fields);
    return [];
  });

const listFields = (fields: ReadonlyArray<FieldView>): ReadonlyArray<FieldView> =>
  fields.flatMap((field) => [field, ...field.rows.flatMap(({ fields }) => listFields(fields))]);

const getCompletedCollection = (snapshot: StepSnapshot | null, collectionId: string) => {
  const matching = listFields(snapshot?.fields ?? []).filter(
    ({ collection }) => collection?.id === collectionId,
  );
  const collection = matching[0]?.collection;
  if (collection == null) return undefined;
  const records = new Map(
    matching.flatMap(({ records }) => records.map((record) => [record.key, record] as const)),
  );
  return { collection, records };
};

export const getStepOutputs = Effect.fnUntraced(function* ({
  definition,
  step,
  snapshot,
}: StepContext) {
  const stepFields = getOutputFields(definition.fields);
  const captured: FieldValues =
    snapshot === null
      ? step.values
      : Object.fromEntries(
          listFields(snapshot.fields).flatMap(({ key, value, type, repeatable, rows }) => {
            if (type === "group" && repeatable)
              return [[key, rows.flatMap(({ id }) => (id === null ? [] : [id]))]];
            return value !== null || Object.hasOwn(step.values, key) ? [[key, value]] : [];
          }),
        );
  const stepValues = Object.fromEntries(
    Object.entries(captured).filter(
      ([path]) => typeof resolveFieldPath(stepFields, path) !== "string",
    ),
  );
  return {
    stepFields,
    stepValues,
    collections: yield* getOutputCollections(stepFields, stepValues, snapshot),
  };
});

const getOutputCollections = Effect.fnUntraced(function* (
  stepFields: ReadonlyArray<Field>,
  stepValues: FieldValues,
  snapshot: StepSnapshot | null = null,
) {
  const actor = yield* CurrentActor;
  const service = yield* CollectionService;
  const entries = Object.entries(stepValues).flatMap(([path, value]) => {
    const resolved = resolveFieldPath(stepFields, path);
    return typeof resolved === "string" ? [] : [{ path, value, field: resolved.field }];
  });
  const collections = yield* Effect.forEach(new Set(getCollectionIds(stepFields)), (collectionId) =>
    Effect.gen(function* () {
      const collection = yield* service.get(actor, collectionId);
      const keys = new Set(
        entries.flatMap(({ field, value }) =>
          field.type === "records" && field.collectionId === collectionId ? recordKeys(value) : [],
        ),
      );
      const completed = getCompletedCollection(snapshot, collectionId);
      const records =
        snapshot === null
          ? keys.size === 0
            ? []
            : yield* service.getRecords(actor, { collectionId, keys: [...keys] })
          : [...(completed?.records.values() ?? [])].filter(({ key }) => keys.has(key));
      return { collection: { ...collection, ...completed?.collection }, records };
    }).pipe(
      Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
      Effect.mapError(() => refuse("This run's linked records are unavailable.")),
    ),
  );
  return collections.filter((entry) => entry !== null);
});

const savedStep = (example: BenchmarkCase) => {
  const workflow = example.state?.workflow;
  if (workflow === undefined) return undefined;
  const step = stepInTicket(workflow.ticket, workflow.stepId);
  const definition =
    step === null ? undefined : findStep(workflow.version.steps, step.stepDefinitionId)?.step;
  return step === null || definition === undefined
    ? undefined
    : { ticket: workflow.ticket, step, definition };
};

const editableChecks = (example: BenchmarkCase, context = savedStep(example)) =>
  example.checks.filter(
    (check) =>
      check._tag === "answerField" ||
      (check._tag === "stepField" &&
        context !== undefined &&
        check.ticketId === context.ticket.id &&
        check.stepId === context.step.id &&
        getOutputFields(context.definition.fields).some(({ id }) => id === check.fieldId)),
  );

export const getCaseDraft = Effect.fnUntraced(function* (example: BenchmarkCase) {
  const context = savedStep(example);
  const stepFields = getOutputFields(context?.definition.fields ?? []);
  const outputs: Array<ExpectedOutput> = [];
  const values: Array<[string, Schema.Json]> = [];
  for (const check of editableChecks(example, context)) {
    if (check._tag === "answerField") {
      outputs.push({ source: "answer", fieldId: check.fieldId, expected: check.expected });
    } else if (check._tag === "stepField") {
      const field = stepFields.find(({ id }) => id === check.fieldId);
      if (field === undefined) continue;
      outputs.push({ source: "step", fieldId: check.fieldId, expected: check.expected });
      values.push(...Object.entries(stepOutputValues(field, check.expected)));
    }
  }
  const stepValues = Object.fromEntries(values);
  const collections = yield* getOutputCollections(stepFields, stepValues);
  return {
    revision: example.revision ?? 0,
    title: example.title,
    input: example.input,
    isRecorded: isRecordedCase(example),
    files: (example.files ?? []).map(({ upload }) => upload.name),
    resultDescription: example.resultDescription ?? null,
    outputs,
    stepFields,
    stepValues,
    collections: collections.map(({ collection, records }) => {
      const definition =
        example.state?.collections?.find(({ id }) => id === collection.id) ?? collection;
      return {
        collection: definition,
        records: records.map((record) => {
          const check = example.checks.find(
            (check) =>
              check._tag === "recordOutput" &&
              check.collectionId === collection.id &&
              check.recordKey === record.key,
          );
          if (check?._tag !== "recordOutput") return record;
          return {
            ...record,
            values: withRecordOutputValues(definition, record.values, check.expected),
          };
        }),
      };
    }),
  };
});

export const captureFiles = Effect.fnUntraced(function* (
  input: InputPayload["attachments"],
  stepContext?: StepContext,
  kept: ReadonlyArray<CaseFile["upload"]> = [],
) {
  if (limitRefusal([...kept, ...input]) !== null)
    return yield* refuse("The case has too many attachments.");
  const repository = yield* AttachmentRepository;
  const byId = new Map(input.map((file) => [file.id, file]));
  const steps =
    stepContext === undefined
      ? []
      : (createReplayTicket(stepContext.ticket, stepContext.version, stepContext.step.id)?.steps ??
        []);
  const files = yield* repository.forIds([...byId.keys()]);
  if (files.length !== byId.size) return yield* refuse("Some case attachments are unavailable.");
  const stepFiles = (yield* Effect.forEach(steps, (step) =>
    repository
      .forStep(step.id)
      .pipe(
        Effect.map((files) =>
          files.filter(({ id, fieldKey }) => fieldKey !== null && step.values[fieldKey] === id),
        ),
      ),
  )).flat();
  const attachedFiles = new Map([...files, ...stepFiles].map((file) => [file.id, file]));
  return yield* Effect.forEach([...attachedFiles.values()], (file) =>
    Effect.gen(function* () {
      const upload = decodeUploadInput({
        type:
          byId.get(file.id)?.type ?? (isAttachmentImageMimeType(file.mimeType) ? "image" : "file"),
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
      });
      const blob = yield* repository.read(file.id);
      if (upload._tag === "None" || blob === null)
        return yield* refuse("Some case attachments could not be copied.");
      const contextId = byId.get(file.id)?.contextId;
      const step = steps.find(({ id }) => id === file.stepId);
      const fieldKey = file.fieldKey;
      return {
        upload: upload.value,
        bytes: yield* Stream.mkUint8Array(blob.stream),
        sourceId: file.id,
        ...(contextId === undefined ? {} : { contextId }),
        ...(step !== undefined && fieldKey !== null && step.values[fieldKey] === file.id
          ? { step: { id: step.id, fieldKey } }
          : {}),
        ...(byId.has(file.id) ? {} : { stepOnly: true }),
      } satisfies CaseFile;
    }),
  );
});

export const listRecordImages = Effect.fnUntraced(function* (
  collectionId: string,
  field: Field,
  values: FieldValues,
) {
  const files = yield* AttachmentRepository;
  const attachments = yield* files.forIds(listFieldFiles(field, values).filter(isAttachmentId));
  return attachments.filter(
    (file) =>
      file.collectionId === collectionId &&
      file.sizeBytes > 0 &&
      isAttachmentImageMimeType(file.mimeType),
  );
});

const readReferenceRecords = Effect.fnUntraced(function* (
  collectionId: string,
  keys: ReadonlyArray<string>,
  snapshot: StepSnapshot | null,
  edited: ReadonlyMap<string, FieldValues>,
) {
  const completed = getCompletedCollection(snapshot, collectionId);
  const currentKeys = keys.filter(
    (key) => snapshot === null || (edited.has(key) && !completed?.records.has(key)),
  );
  const repository = yield* CollectionRecordRepository;
  const records = yield* repository.listByKeys(collectionId, currentKeys);
  return new Map<string, Pick<CollectionRecord, "key" | "values">>([
    ...[...(completed?.records ?? [])].filter(([key]) => keys.includes(key)),
    ...records.map((record) => [record.key, record] as const),
  ]);
});

const captureRecordImageChecks = Effect.fnUntraced(function* (
  collectionId: string,
  keys: ReadonlyArray<string>,
  snapshot: StepSnapshot | null,
  edited: ReadonlyMap<string, FieldValues>,
) {
  if (keys.length === 0) return [];
  const actor = yield* CurrentActor;
  const service = yield* CollectionService;
  const live = yield* service.get(actor, collectionId).pipe(
    Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
    Effect.mapError(() => refuse("This run's linked records are unavailable.")),
  );
  if (live === null) return [];
  const completed = getCompletedCollection(snapshot, collectionId);
  const collection = { ...live, ...completed?.collection };
  const image = resolveRecordDisplay(collection).image;
  if (image === undefined) return [];
  const records = yield* readReferenceRecords(collectionId, keys, snapshot, edited);
  const files = yield* AttachmentRepository;
  const checks: Array<Check> = [];
  for (const record of records.values()) {
    const frozen = completed?.records.get(record.key);
    const attachments =
      frozen === undefined
        ? yield* listRecordImages(collectionId, image, record.values)
        : (yield* files.forIds(listFieldFiles(image, frozen.values).filter(isAttachmentId))).filter(
            ({ id, sizeBytes, mimeType }) =>
              frozen.files.some((file) => file.id === id) &&
              sizeBytes > 0 &&
              isAttachmentImageMimeType(mimeType),
          );
    if (attachments.length === 0) continue;
    checks.push({
      _tag: "recordImage",
      label: `${image.label} · ${record.key}`.slice(0, 200).trim(),
      collectionId,
      recordKey: record.key,
      fieldId: image.id,
    });
  }
  return checks;
});

const expectedStepField = (context: Pick<StepContext, "definition">, key: string) => {
  const resolved = resolveFieldPath(getOutputFields(context.definition.fields), key);
  return typeof resolved === "string" ? undefined : resolved.field;
};

const captureRecordOutputChecks = Effect.fnUntraced(function* (
  collectionId: string,
  keys: ReadonlySet<string>,
  edits: ReadonlyMap<string, FieldValues>,
  previous: BenchmarkCase | undefined,
  snapshot: StepSnapshot | null,
) {
  const retained = (previous?.checks ?? []).filter(
    (check): check is Extract<Check, { _tag: "recordOutput" }> =>
      check._tag === "recordOutput" &&
      check.collectionId === collectionId &&
      keys.has(check.recordKey),
  );
  const actor = yield* CurrentActor;
  const service = yield* CollectionService;
  const live = yield* service.get(actor, collectionId).pipe(
    Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
    Effect.mapError(() => refuse("This run's linked records are unavailable.")),
  );
  if (live === null) {
    if (edits.size > 0) return yield* refuse("This case's linked collection is unavailable.");
    return retained;
  }
  const completed = getCompletedCollection(snapshot, collectionId);
  const collection = previous?.state?.collections?.find(({ id }) => id === collectionId) ?? {
    ...live,
    ...completed?.collection,
  };
  const fields = getRecordOutputFields(collection);
  const saved = new Map(retained.map((check) => [check.recordKey, check.expected]));
  const recordsByKey = yield* readReferenceRecords(
    collectionId,
    [...keys].filter((key) => !saved.has(key)),
    snapshot,
    edits,
  );
  const checks: Array<Check> = [];
  for (const key of keys) {
    const record = recordsByKey.get(key);
    const edit = edits.get(key);
    const existing = saved.get(key);
    if (existing === undefined && record === undefined) {
      if (edit !== undefined) return yield* refuse("This case's linked record is unavailable.");
      continue;
    }
    if (edit !== undefined) {
      const problem = valuesProblem(fields, edit);
      if (problem !== null) return yield* refuse(problem);
    }
    checks.push({
      _tag: "recordOutput",
      label: `${collection.title} · ${key}`.slice(0, 200).trim(),
      collectionId,
      recordKey: key,
      expected: edit ?? existing ?? getRecordOutputValues(collection, record?.values ?? {}),
    });
  }
  return checks;
});

export const captureOutputChecks = Effect.fnUntraced(function* (
  outputs: ReadonlyArray<ExpectedOutput>,
  context:
    | (Pick<StepContext, "definition" | "step" | "ticket"> & Partial<Pick<StepContext, "snapshot">>)
    | undefined,
  previous?: BenchmarkCase,
) {
  const keys = outputs.map(({ source, fieldId }) => `${source}:${fieldId}`);
  if (new Set(keys).size !== keys.length) return yield* refuse("Choose each output field once.");
  const former = previous === undefined ? [] : editableChecks(previous, context);
  const replaced = new Set(former);
  const checks = (previous?.checks ?? []).filter(
    (check) =>
      check._tag !== "recordImage" && check._tag !== "recordOutput" && !replaced.has(check),
  );
  const records = new Map<string, Set<string>>();
  const recordEdits = new Map<string, Map<string, FieldValues>>();
  const formerRecords = new Map<string, Set<string>>();
  for (const { source, fieldId, expected, records: edits } of outputs) {
    if (source === "answer") {
      checks.push({ _tag: "answerField", label: fieldId.slice(0, 200).trim(), fieldId, expected });
      continue;
    }
    const field = context === undefined ? undefined : expectedStepField(context, fieldId);
    if (context === undefined || field === undefined)
      return yield* refuse("Choose an output field from this workflow step.");
    checks.push({
      _tag: "stepField",
      label: field.label.slice(0, 200).trim(),
      fieldId,
      expected,
      ...(field.type === "group" ? { isGroup: true } : {}),
      ticketId: context.ticket.id,
      stepId: context.step.id,
    });
    if (field.type !== "records") continue;
    const expectedKeys = recordKeys(expected);
    const selected = records.get(field.collectionId) ?? new Set<string>();
    for (const key of expectedKeys) selected.add(key);
    records.set(field.collectionId, selected);
    if (edits === undefined) continue;
    const drafts = recordEdits.get(field.collectionId) ?? new Map<string, FieldValues>();
    for (const { key, values } of edits) {
      if (!expectedKeys.includes(key)) return yield* refuse("Link the expected record first.");
      drafts.set(key, values);
    }
    recordEdits.set(field.collectionId, drafts);
  }
  for (const check of former) {
    if (check._tag !== "stepField" || context === undefined) continue;
    const field = expectedStepField(context, check.fieldId);
    if (field?.type !== "records") continue;
    const selected = formerRecords.get(field.collectionId) ?? new Set<string>();
    for (const key of recordKeys(check.expected)) selected.add(key);
    formerRecords.set(field.collectionId, selected);
  }
  for (const [collectionId, keys] of records) {
    const edits = recordEdits.get(collectionId) ?? new Map();
    checks.push(
      ...(yield* captureRecordOutputChecks(
        collectionId,
        keys,
        edits,
        previous,
        context?.snapshot ?? null,
      )),
    );
    const retained = (previous?.checks ?? []).filter(
      (check) =>
        check._tag === "recordImage" &&
        check.collectionId === collectionId &&
        keys.has(check.recordKey),
    );
    checks.push(...retained);
    const captured = new Set(
      retained.flatMap((check) => (check._tag === "recordImage" ? [check.recordKey] : [])),
    );
    if (previous?.hasCapturedRecordImages)
      for (const key of formerRecords.get(collectionId) ?? []) captured.add(key);
    checks.push(
      ...(yield* captureRecordImageChecks(
        collectionId,
        [...keys].filter((key) => !captured.has(key)),
        context?.snapshot ?? null,
        edits,
      )),
    );
  }
  return checks;
});

const isWithinField = (path: string, field: string) =>
  path === field || path.startsWith(`${field}.`);

function clearRecordOutputs(
  records: NonNullable<State["records"]>,
  collections: NonNullable<State["collections"]>,
  checks: ReadonlyArray<Check>,
) {
  return records.map((record) => {
    const collection = collections.find(({ id }) => id === record.collectionId);
    if (collection === undefined) return record;
    const checkedFields = checks.flatMap((check) => {
      if (
        (check._tag !== "recordImage" && check._tag !== "recordOutput") ||
        check.collectionId !== record.collectionId ||
        check.recordKey !== record.key
      )
        return [];
      return check._tag === "recordImage"
        ? [check.fieldId]
        : getRecordOutputFields(collection).map(({ id }) => id);
    });
    if (checkedFields.length === 0) return record;
    return {
      ...record,
      values: Object.fromEntries(
        Object.entries(record.values).filter(([key]) =>
          checkedFields.every((field) => !isWithinField(key, field)),
        ),
      ),
    };
  });
}

function checkedCollections(
  context: Pick<StepContext, "definition">,
  checks: ReadonlyArray<Check>,
) {
  return new Set(
    checks.flatMap((check) => {
      if (check._tag !== "stepField") return [];
      const field = expectedStepField(context, check.fieldId);
      return field?.type === "records" ? [field.collectionId] : [];
    }),
  );
}

export const updateCaseOutputs = Effect.fnUntraced(function* (
  example: BenchmarkCase,
  outputs: ReadonlyArray<ExpectedOutput>,
) {
  const context = savedStep(example);
  const checks = yield* captureOutputChecks(outputs, context, example);
  const state = example.state;
  if (state?.workflow === undefined || context === undefined)
    return { ...example, checks, hasCapturedRecordImages: true };
  const collections = [...(state.collections ?? [])];
  const repository = yield* CollectionRepository;
  for (const id of checkedCollections(context, checks)) {
    if (collections.some((collection) => collection.id === id)) continue;
    const collection = yield* repository.get(id);
    if (collection !== null && !collection.fields.some(isSecretField)) collections.push(collection);
  }
  return {
    ...example,
    checks,
    hasCapturedRecordImages: true,
    state: {
      ...state,
      collections,
      records: clearRecordOutputs(state.records ?? [], collections, checks),
    },
  } satisfies BenchmarkCase;
});

export const captureStepState = Effect.fnUntraced(function* (
  context: StepContext,
  checks: ReadonlyArray<Check>,
) {
  const { workflow, project, version, ticket, step, automationId, snapshot } = context;
  const projects = yield* ProjectRepository;
  const collections = yield* CollectionRepository;
  const records = yield* CollectionRecordRepository;
  const replay = createReplayTicket(ticket, version, step.id);
  if (replay === null) return yield* refuse("This run's workflow step is unavailable.");
  const keysByCollection = getReplayRecordKeys(replay, version);
  for (const id of checkedCollections(context, checks))
    if (!keysByCollection.has(id)) keysByCollection.set(id, new Set());
  const snapshots = yield* Effect.forEach([...keysByCollection], ([id, keys]) =>
    Effect.gen(function* () {
      const live = yield* collections.get(id);
      if (live === null) return null;
      const collection = { ...live, ...getCompletedCollection(snapshot, id)?.collection };
      if (collection.fields.some(isSecretField)) return null;
      return { collection, records: yield* records.listByKeys(id, [...keys]) };
    }),
  );
  const members = yield* projects.members.listForProject(project.id);
  const capturedCollections = snapshots.flatMap((entry) =>
    entry === null ? [] : [entry.collection],
  );
  return {
    collections: capturedCollections,
    records: clearRecordOutputs(
      snapshots.flatMap((entry) => entry?.records ?? []),
      capturedCollections,
      checks,
    ),
    workflow: {
      workflow,
      version,
      project: { ...project, workflowVersionId: version.id },
      ticket: replay,
      stepId: step.id,
      automationId,
      members,
    },
  } satisfies State;
});
