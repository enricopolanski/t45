import type { SessionMessage } from "@opencode/schema/session-message";
import { parseModelReference } from "@t45/contracts/models/Agent";
import { AutomationId } from "@t45/contracts/models/Automation";
import type { ChatAttachment } from "@t45/contracts/models/Attachment";
import {
  type BenchmarkCase,
  type Check,
  createReplayTicket,
  getOutputFields,
  getRecordOutputFields,
  getReplayRecordKeys,
  readRecordOutput,
  readStepOutput,
} from "@t45/contracts/models/Benchmark";
import { resolveFieldPath, type Field } from "@t45/contracts/models/Field";
import {
  findStep,
  putTicketStep,
  stepInTicket,
  topLevelStep,
  type WorkflowVersion,
} from "@t45/contracts/models/Workflow";
import { BenchmarkTranscript } from "@t45/contracts/resources/Benchmarks";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { SkillRepository } from "../agents/SkillRepository.ts";
import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { ChatEvents } from "../chats/ChatEvents.ts";
import { rootSessionId } from "../chats/ChatIds.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { ChatService } from "../chats/ChatService.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { CollectionRepository } from "../collections/CollectionRepository.ts";
import { UserRepository } from "../org/UserRepository.ts";
import { ProjectRepository } from "../workflows/ProjectRepository.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import { listRecordImages } from "./BenchmarkCases.ts";
import type { Configuration, SandboxResult } from "./BenchmarkSandbox.ts";

const BENCHMARK_USER = "benchmark-author";
const BENCHMARK_AUTOMATION = AutomationId.make("benchmark");
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
const show = (value: unknown) => (value === undefined ? "no value" : encodeJson(value));
const encodeTranscript = Schema.encodeSync(BenchmarkTranscript);

const hasRecordImage = Effect.fnUntraced(function* (
  check: Extract<Check, { _tag: "recordImage" }>,
) {
  const collection = yield* (yield* CollectionRepository).get(check.collectionId);
  const field = collection?.fields.find(({ id }) => id === check.fieldId);
  if (field === undefined) return false;
  const record = yield* (yield* CollectionRecordRepository).get(
    check.collectionId,
    check.recordKey,
  );
  if (record === null) return false;
  const files = yield* AttachmentRepository;
  const attachments = yield* listRecordImages(check.collectionId, field, record.values);
  for (const attachment of attachments) {
    const bytes = yield* files.read(attachment.id);
    if (bytes !== null && bytes.sizeBytes > 0) return true;
  }
  return false;
});

const seed = Effect.fnUntraced(function* (configuration: Configuration, example: BenchmarkCase) {
  const agent = configuration.agent;
  yield* (yield* CapabilityRepository).saveAll(configuration.capabilities);
  for (const skill of configuration.skills) yield* (yield* SkillRepository).save(skill);
  yield* (yield* AgentRepository).save({ ...agent, creatorUserId: null });

  const state = example.state;
  let workflow = state?.workflow;
  if (workflow !== undefined) {
    const ticket = createReplayTicket(workflow.ticket, workflow.version, workflow.stepId);
    if (ticket === null)
      return yield* Effect.die(new Error("The benchmark step could not be created."));
    workflow = { ...workflow, ticket };
  }
  const collections = yield* CollectionRepository;
  const records = yield* CollectionRecordRepository;
  for (const collection of state?.collections ?? []) yield* collections.save(collection);
  const inputRecords =
    workflow === undefined ? null : getReplayRecordKeys(workflow.ticket, workflow.version);
  for (const record of state?.records ?? [])
    if (inputRecords === null || inputRecords.get(record.collectionId)?.has(record.key))
      yield* records.save(record);

  if (workflow !== undefined) {
    const users = yield* UserRepository;
    const actors = new Set([
      workflow.workflow.creatorUserId,
      ...workflow.workflow.editorUserIds,
      ...workflow.project.adminUserIds,
      ...Object.values(workflow.project.defaultAssignees),
      workflow.ticket.creatorUserId,
      ...workflow.ticket.steps.map((step) => step.assignee),
      ...(workflow.members ?? []).map(({ userId }) => userId),
    ]);
    const at = workflow.ticket.createdAt;
    for (const id of actors)
      if (id !== null && id !== agent.id)
        yield* users.register({
          id,
          email: `${encodeURIComponent(id)}@benchmark.invalid`,
          displayName: id,
          createdAt: at,
        });
    const repository = yield* WorkflowRepository;
    yield* repository.save(workflow.workflow);
    yield* repository.versions.save(workflow.version);
    const projects = yield* ProjectRepository;
    yield* projects.insert(workflow.project);
    for (const { stepId, userId } of workflow.members ?? [])
      if (userId !== agent.id)
        yield* projects.members.add({ projectId: workflow.project.id, stepId, userId });
    const target = stepInTicket(workflow.ticket, workflow.stepId);
    if (target !== null)
      yield* projects.members.add({
        projectId: workflow.project.id,
        stepId: topLevelStep(workflow.ticket, target).stepDefinitionId,
        userId: agent.id,
      });
    yield* (yield* TicketRepository).insert(workflow.ticket);
  }

  const attachments = yield* AttachmentRepository;
  const tickets = yield* TicketRepository;
  let ticket = workflow?.ticket;
  let text = example.input;
  const files: Array<ChatAttachment> = [];
  for (const { upload, bytes, sourceId, contextId, step: location, stepOnly } of example.files ??
    []) {
    const savedStep =
      workflow === undefined ? null : stepInTicket(workflow.ticket, location?.id ?? null);
    const field = location?.fieldKey;
    const inputLocation =
      savedStep !== null &&
      field !== undefined &&
      savedStep.values[field] === sourceId &&
      sourceId !== undefined
        ? { stepId: savedStep.id, fieldKey: field }
        : null;
    if (workflow !== undefined && stepOnly && inputLocation === null) continue;
    const file = yield* attachments.upload(upload, BENCHMARK_USER, Stream.succeed(bytes));
    if (workflow !== undefined && ticket !== undefined) {
      const claimed = yield* attachments.claimForStep({
        id: file.id,
        actor: BENCHMARK_USER,
        stepId: inputLocation?.stepId ?? workflow.stepId,
        fieldKey: inputLocation?.fieldKey ?? null,
      });
      if (claimed === null)
        return yield* Effect.die(new Error("A benchmark attachment could not be restored."));
      if (inputLocation !== null) {
        const step = stepInTicket(ticket, inputLocation.stepId)!;
        ticket = putTicketStep(ticket, {
          ...step,
          values: { ...step.values, [inputLocation.fieldKey]: file.id },
        });
      }
    }
    if (sourceId !== undefined) text = text.replaceAll(sourceId, file.id);
    if (!stepOnly) files.push({ ...upload, id: file.id, name: file.name, contextId });
  }
  if (ticket !== undefined && ticket !== workflow?.ticket) yield* tickets.update(ticket);
  return { text, files };
});

const evaluate = Effect.fnUntraced(function* (
  check: Check,
  messages: ReadonlyArray<SessionMessage.Info>,
  answer: string,
  version: WorkflowVersion | undefined,
) {
  if (check._tag === "tool") {
    const calls = messages.flatMap((message) =>
      message.type === "assistant"
        ? message.content.flatMap((part) =>
            part.type === "tool" && part.name === check.name && part.state.status === "completed"
              ? [part.state.input]
              : [],
          )
        : [],
    );
    return {
      label: check.label,
      isCorrect: calls.some((input) => Equal.equals(input, check.input)),
      detail: `Expected a completed ${check.name} call with ${show(check.input)}. Received ${show(calls)}.`,
    };
  }
  if (check._tag === "recordImage") {
    const isCorrect = yield* hasRecordImage(check);
    return {
      label: check.label,
      isCorrect,
      detail: isCorrect ? "Found a readable image." : "No readable image was saved.",
    };
  }
  let expected: Schema.Json = check.expected;
  let actual: Schema.Json | undefined;
  let field: Field | undefined;
  let fields: ReadonlyArray<Field> | undefined;
  switch (check._tag) {
    case "recordOutput": {
      const collection = yield* (yield* CollectionRepository).get(check.collectionId);
      const row = yield* (yield* CollectionRecordRepository).get(
        check.collectionId,
        check.recordKey,
      );
      if (collection !== null) {
        fields = getRecordOutputFields(collection);
        expected = readRecordOutput(collection, check.expected);
        if (row !== null) actual = readRecordOutput(collection, row.values);
      }
      break;
    }
    case "recordField": {
      const row = yield* (yield* CollectionRecordRepository).get(
        check.collectionId,
        check.recordKey,
      );
      actual = row?.values[check.fieldId];
      break;
    }
    case "recordKeys":
      actual = (yield* (yield* CollectionRecordRepository).keys(check.collectionId)).toSorted();
      expected = check.expected.toSorted();
      break;
    case "stepField":
    case "stepStatus": {
      const ticket = yield* (yield* TicketRepository).get(check.ticketId);
      const step = ticket === null ? null : stepInTicket(ticket, check.stepId);
      actual = check._tag === "stepField" ? step?.values[check.fieldId] : step?.status.type;
      if (check._tag === "stepField" && step !== null && version !== undefined) {
        const definition = findStep(version.steps, step.stepDefinitionId)?.step;
        const resolved = resolveFieldPath(definition?.fields ?? [], check.fieldId);
        if (typeof resolved !== "string") {
          [field] = getOutputFields([resolved.field]);
          if (check.isGroup && resolved.field.type === "group")
            actual =
              readStepOutput(resolved.field, step.values, check.fieldId) ??
              (resolved.field.repeatable ? [] : {});
          else if (actual === undefined && resolved.field.type === "records") actual = [];
          else if (actual === undefined && check.expected === null) actual = null;
        }
      }
      break;
    }
    case "answer":
      actual = answer.trim();
      break;
    case "answerField": {
      const output = decodeAnswer(answer.replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, ""));
      actual =
        output._tag === "Some" && Object.hasOwn(output.value, check.fieldId)
          ? output.value[check.fieldId]
          : undefined;
      break;
    }
  }
  return {
    label: check.label,
    isCorrect: Equal.equals(actual, expected),
    detail: "",
    comparison: {
      expected,
      ...(actual === undefined ? {} : { actual }),
      ...(field === undefined ? {} : { field }),
      ...(fields === undefined ? {} : { fields }),
    },
  };
});

export const runAttempt = Effect.fnUntraced(function* (
  configuration: Configuration,
  example: BenchmarkCase,
  model: string,
) {
  const { text, files } = yield* seed(configuration, example);
  const repository = yield* ChatRepository;
  const chats = yield* ChatService;
  const events = yield* (yield* ChatEvents).subscribe((change) => change.kind === "chat");
  const workflow = example.state?.workflow;
  const answerFields = example.checks.flatMap((check) =>
    check._tag === "answerField" ? [check.fieldId] : [],
  );
  const start = yield* Clock.currentTimeMillis;
  const chatId = yield* chats.startAutomation(
    workflow === undefined
      ? {
          type: "manual",
          automationId: BENCHMARK_AUTOMATION,
          startedByActorId: BENCHMARK_USER,
        }
      : {
          type: "step",
          automationId: workflow.automationId,
          startedByActorId: configuration.agent.id,
          stepId: workflow.stepId,
          ticketId: workflow.ticket.id,
          isAutomatic: false,
          ...(example.phase === undefined ? {} : { phase: example.phase }),
        },
    configuration.agent.id,
    {
      title: example.title,
      input: {
        text:
          answerFields.length === 0
            ? text
            : `${text}\n\nReturn your final answer as a JSON object with these top-level keys: ${encodeJson(answerFields)}.`,
        attachments: files,
      },
      uploader: workflow === undefined ? BENCHMARK_USER : null,
    },
  );
  const settled = yield* Effect.repeat(
    repository
      .get(chatId)
      .pipe(
        Effect.flatMap((chat) =>
          chat?.status === "running"
            ? Stream.runHead(events).pipe(Effect.as(null))
            : Effect.succeed(chat),
        ),
      ),
    { until: (chat) => chat !== null },
  );
  const elapsedMs = (yield* Clock.currentTimeMillis) - start;
  const transcript = yield* repository.transcript(chatId);
  const messages = transcript.map(({ message }) => message);
  const rootId = rootSessionId(chatId);
  const root = transcript.filter(({ sessionId }) => sessionId === rootId);
  const reply = root
    .map(({ message }) => message)
    .findLast((message) => message.type === "assistant");
  const answer =
    root.toReversed().flatMap(({ message }) => {
      if (message.type !== "assistant") return [];
      const text = message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .trim();
      return text === "" ? [] : [text];
    })[0] ?? "";
  const actualModel =
    reply?.type === "assistant"
      ? `${reply.model.providerID}/${reply.model.id}${reply.model.variant === undefined ? "" : `#${reply.model.variant}`}`
      : null;
  const requested = parseModelReference(model);
  const actual = actualModel === null ? null : parseModelReference(actualModel);
  const failure =
    settled?.status !== null
      ? (settled?.reports?.at(-1)?.message ?? "The execution did not finish.")
      : reply?.type === "assistant" && reply.error !== undefined
        ? reply.error.message
        : actual === null ||
            actual.slug !== requested.slug ||
            (requested.effort !== null && requested.effort !== actual.effort)
          ? "The runner did not report the requested model and effort."
          : null;
  return {
    answer,
    transcript: encodeTranscript(transcript),
    measurement: {
      model: actualModel,
      cost: yield* repository.measurement(chatId),
      elapsedMs,
      failure,
      ...(failure === null ? {} : { rootSessionId: rootId }),
    },
    checks:
      failure === null
        ? yield* Effect.forEach(example.checks, (check) =>
            evaluate(check, messages, answer, workflow?.version),
          )
        : [],
  } satisfies SandboxResult;
}, Effect.scoped);
