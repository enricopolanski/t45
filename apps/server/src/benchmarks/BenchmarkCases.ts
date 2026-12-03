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
  Refused,
  type State,
} from "@t45/contracts/models/Benchmark";
import type { ChatId, InputPayload } from "@t45/contracts/models/Chat";
import {
  type Field,
  type FieldValues,
  GroupField,
  isSecretField,
  recordKeys,
  resolveFieldPath,
} from "@t45/contracts/models/Field";
import { listFieldFiles, resolveRecordDisplay } from "@t45/contracts/models/Layout";
import { findStep, ownFields, stepInTicket } from "@t45/contracts/models/Workflow";
import { AttachmentUploadInput } from "@t45/contracts/resources/Attachments";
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
  const ticket = yield* (yield* TicketRepository).getByStepId(stepId);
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
  return { workflow, project, version, ticket, step, definition, automationId };
});

type StepContext = Effect.Success<ReturnType<typeof loadStepContext>>;
type CaseFile = NonNullable<BenchmarkCase["files"]>[number];

function getOutputFields(fields: ReadonlyArray<Field>): ReadonlyArray<Field> {
  return fields
    .filter((field) => field.type !== "file" && !isSecretField(field))
    .map((field) =>
      field.type === "group"
        ? GroupField.make({ ...field, fields: getOutputFields(field.fields) })
        : field,
    );
}

const getCollectionIds = (fields: ReadonlyArray<Field>): ReadonlyArray<string> =>
  fields.flatMap((field) => {
    if (field.type === "records") return [field.collectionId];
    if (field.type === "group") return getCollectionIds(field.fields);
    return [];
  });

export const getStepOutputs = Effect.fnUntraced(function* ({ definition, step }: StepContext) {
  const actor = yield* CurrentActor;
  const service = yield* CollectionService;
  const stepFields = getOutputFields(definition.fields);
  const entries = Object.entries(step.values).flatMap(([path, value]) => {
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
      const records =
        keys.size === 0 ? [] : yield* service.getRecords(actor, { collectionId, keys: [...keys] });
      return { collection, records };
    }).pipe(
      Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
      Effect.mapError(() => refuse("This run's linked records are unavailable.")),
    ),
  );
  return {
    stepFields,
    stepValues: Object.fromEntries(entries.map(({ path, value }) => [path, value])),
    collections: collections.filter((entry) => entry !== null),
  };
});

export const captureFiles = Effect.fnUntraced(function* (
  input: InputPayload["attachments"],
  stepContext?: StepContext,
) {
  if (limitRefusal(input) !== null) return yield* refuse("The case has too many attachments.");
  const repository = yield* AttachmentRepository;
  const byId = new Map(input.map((file) => [file.id, file]));
  const steps = stepContext?.ticket.steps ?? [];
  const files = yield* repository.forIds([...byId.keys()]);
  if (files.length !== byId.size) return yield* refuse("Some case attachments are unavailable.");
  const stepFiles = (yield* Effect.forEach(steps, ({ id }) => repository.forStep(id))).flat();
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
      return {
        upload: upload.value,
        bytes: yield* Stream.mkUint8Array(blob.stream),
        sourceId: file.id,
        ...(contextId === undefined ? {} : { contextId }),
        ...(file.stepId === null || !steps.some(({ id }) => id === file.stepId)
          ? {}
          : {
              step: {
                id: file.stepId,
                ...(file.fieldKey === null ? {} : { fieldKey: file.fieldKey }),
              },
            }),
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

export const captureRecordImageChecks = Effect.fnUntraced(function* (
  collectionId: string,
  expected: Schema.Json,
) {
  const keys = recordKeys(expected);
  if (keys.length === 0) return [];
  const actor = yield* CurrentActor;
  const service = yield* CollectionService;
  const collection = yield* service.get(actor, collectionId).pipe(
    Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
    Effect.mapError(() => refuse("This run's linked records are unavailable.")),
  );
  if (collection === null) return [];
  const image = resolveRecordDisplay(collection).image;
  if (image === undefined) return [];
  const records = yield* (yield* CollectionRecordRepository).listByKeys(collectionId, keys);
  const checks: Array<Check> = [];
  for (const record of records) {
    if ((yield* listRecordImages(collectionId, image, record.values)).length === 0) continue;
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

export const captureStepState = Effect.fnUntraced(function* (
  context: StepContext,
  checks: ReadonlyArray<Check>,
) {
  const { workflow, project, version, ticket, step, automationId } = context;
  const projects = yield* ProjectRepository;
  const collections = yield* CollectionRepository;
  const records = yield* CollectionRecordRepository;
  const keysByCollection = new Map<string, Set<string>>();
  const isWithinField = (path: string, field: string) =>
    path === field || path.startsWith(`${field}.`);
  const checkedFields = checks.flatMap((check) =>
    check._tag === "stepField" ? [check.fieldId] : [],
  );
  for (const fieldId of checkedFields) {
    const field = expectedStepField(context, fieldId);
    if (field?.type === "records") keysByCollection.set(field.collectionId, new Set());
  }
  const isCheckedField = (path: string) =>
    checkedFields.some((field) => isWithinField(path, field));
  const reopened = {
    ...step,
    values: Object.fromEntries(Object.entries(step.values).filter(([key]) => !isCheckedField(key))),
    proposals: (step.proposals ?? []).filter(({ fieldKey }) => !isCheckedField(fieldKey)),
    status: { type: "working", at: step.status.at } as const,
  };
  const steps = ticket.steps.map((entry) => (entry.id === step.id ? reopened : entry));
  for (const entry of steps) {
    const stepDefinition = findStep(version.steps, entry.stepDefinitionId)?.step;
    if (stepDefinition === undefined) continue;
    for (const field of ownFields(stepDefinition)) {
      if (field.type !== "records") continue;
      const keys = keysByCollection.get(field.collectionId) ?? new Set<string>();
      for (const key of recordKeys(entry.values[field.id])) keys.add(key);
      keysByCollection.set(field.collectionId, keys);
    }
  }
  const snapshots = yield* Effect.forEach([...keysByCollection], ([id, keys]) =>
    Effect.gen(function* () {
      const collection = yield* collections.get(id);
      if (collection === null || collection.fields.some(isSecretField)) return null;
      return { collection, records: yield* records.listByKeys(id, [...keys]) };
    }),
  );
  const members = yield* projects.members.listForProject(project.id);
  return {
    collections: snapshots.flatMap((entry) => (entry === null ? [] : [entry.collection])),
    records: snapshots
      .flatMap((entry) => entry?.records ?? [])
      .map((record) => {
        const imageFields = checks.flatMap((check) =>
          check._tag === "recordImage" &&
          check.collectionId === record.collectionId &&
          check.recordKey === record.key
            ? [check.fieldId]
            : [],
        );
        if (imageFields.length === 0) return record;
        return {
          ...record,
          values: Object.fromEntries(
            Object.entries(record.values).filter(([key]) =>
              imageFields.every((field) => !isWithinField(key, field)),
            ),
          ),
        };
      }),
    workflow: {
      workflow,
      version,
      project: { ...project, workflowVersionId: version.id },
      ticket: { ...ticket, status: { type: "open" }, steps },
      stepId: step.id,
      automationId,
      members,
    },
  } satisfies State;
});

export const expectedStepField = (context: StepContext, key: string) => {
  const resolved = resolveFieldPath(context.definition.fields, key);
  return typeof resolved === "string" ? undefined : resolved.field;
};
