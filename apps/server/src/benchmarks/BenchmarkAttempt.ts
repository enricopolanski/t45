import type { SessionMessage } from "@opencode/schema/session-message";
import { isBrowserCapability, replayBrowser } from "@t45/capabilities/browser-replay";
import { parseModelReference } from "@t45/contracts/models/Agent";
import { AgentRunInput } from "@t45/contracts/models/AgentProgram";
import { AutomationId, formatHandoff } from "@t45/contracts/models/Automation";
import { ChatId, inputRefusal, Refused as ChatRefused } from "@t45/contracts/models/Chat";
import type { ChatAttachment } from "@t45/contracts/models/Attachment";
import {
  type BenchmarkCase,
  type Check,
  createReplayTicket,
  getOutputFields,
  getRecordOutputFields,
  getReplayRecordKeys,
  type GradedRecord,
  meetsExpected,
  readAnswerValues,
  readRecordOutput,
  readStepOutput,
} from "@t45/contracts/models/Benchmark";
import { resolveFieldPath, type Field } from "@t45/contracts/models/Field";
import {
  findStep,
  putTicketStep,
  type Step,
  StepDefinition,
  stepInTicket,
  topLevelStep,
  type WorkflowVersion,
} from "@t45/contracts/models/Workflow";
import { runSlotOf } from "@t45/contracts/models/WorkflowProgram";
import { BenchmarkTranscript } from "@t45/contracts/resources/Benchmarks";
import { generateId } from "@t45/contracts/models/primitives";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { SkillRepository } from "../agents/SkillRepository.ts";
import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { rootSessionId } from "../chats/ChatIds.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import * as PromptService from "../chats/PromptService.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { CollectionRepository } from "../collections/CollectionRepository.ts";
import { UserRepository } from "../org/UserRepository.ts";
import { Runtime } from "../runtime/Runtime.ts";
import { ProjectRepository } from "../workflows/ProjectRepository.ts";
import { startTicketAt } from "../workflows/TicketProgram.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import { WorkflowService } from "../workflows/WorkflowService.ts";
import { listRecordImages } from "./BenchmarkCases.ts";
import { makeFailedResult, type SandboxJob, type SandboxResult } from "./BenchmarkSandbox.ts";

const BENCHMARK_AUTOMATION = AutomationId.make("benchmark");
const encodeAgentInput = Schema.encodeSync(Schema.toCodecJson(AgentRunInput));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
const show = (value: unknown) => (value === undefined ? "no value" : encodeJson(value));
const encodeTranscript = Schema.encodeSync(BenchmarkTranscript);

const readStep = Effect.fnUntraced(function* (ticketId: string, stepId: string) {
  const ticket = yield* (yield* TicketRepository).get(ticketId);
  return ticket === null ? null : stepInTicket(ticket, stepId);
});
/**
 * Stops the execution an attempt started once a stopped run or a timeout interrupts the attempt, so
 * the runner frees its machine now rather than once nobody follows the run.
 */
const stopRun = (executionId: string, initiatorId: string) =>
  Effect.gen(function* () {
    yield* (yield* Runtime).stop({ executionId, actor: [{ kind: "user", id: initiatorId }] });
  }).pipe(Effect.ignore);

/** How the step stands, with its block reason. */
const outcomeOf = (step: Step | null) =>
  step === null
    ? undefined
    : step.status.type === "blocked"
      ? { status: step.status.type, reason: step.status.reason }
      : { status: step.status.type };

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

/** The steps with the automation offered on the step definition, as a benchmarked variant needs. */
const offerAutomation = (
  steps: ReadonlyArray<StepDefinition>,
  stepDefinitionId: string,
  automationId: AutomationId,
): ReadonlyArray<StepDefinition> =>
  steps.map(
    (step) =>
      new StepDefinition({
        ...step,
        automationIds:
          step.id === stepDefinitionId && !step.automationIds.includes(automationId)
            ? [...step.automationIds, automationId]
            : step.automationIds,
        subSteps: offerAutomation(step.subSteps, stepDefinitionId, automationId),
      }),
  );

const seed = Effect.fnUntraced(function* (job: SandboxJob) {
  const { example } = job;
  const automation = "automation" in job ? job.automation : undefined;
  const { agents, capabilities, skills } =
    "automation" in job
      ? job.automation
      : { ...job.configuration, agents: [job.configuration.agent] };
  const agentIds = new Set(agents.map(({ id }) => id));
  const pages = example.capturedPages;
  yield* (yield* CapabilityRepository).saveImported(
    capabilities.map((c) =>
      pages !== undefined && isBrowserCapability(c) ? replayBrowser(c, pages.har) : c,
    ),
  );
  for (const skill of skills) yield* (yield* SkillRepository).save(skill);
  for (const agent of agents)
    // Each later phase starts only with an agent the automation's runner may use.
    yield* (yield* AgentRepository).save({
      ...agent,
      creatorUserId: null,
      ...(automation === undefined ? {} : { isPublished: true }),
    });

  const state = example.state;
  let workflow = state?.workflow;
  if (workflow !== undefined) {
    const ticket = createReplayTicket(workflow.ticket, workflow.version, workflow.stepId);
    const target = ticket === null ? null : stepInTicket(ticket, workflow.stepId);
    if (ticket === null || target === null)
      return yield* Effect.die(new Error("The benchmark step could not be created."));
    workflow = {
      ...workflow,
      ticket,
      ...(automation === undefined
        ? {}
        : {
            version: {
              ...workflow.version,
              steps: offerAutomation(
                workflow.version.steps,
                target.stepDefinitionId,
                automation.automation.id,
              ),
            },
          }),
    };
  }
  if (automation !== undefined) {
    if (workflow === undefined)
      return yield* Effect.die(new Error("An automation runs only on a recorded step."));
    // It runs only when started on the step, as a person starts it, so it runs for no admin.
    yield* (yield* AutomationRepository).save({
      ...Struct.omit(automation.automation, [
        "schedule",
        "nextRunAt",
        "webhookToken",
        "sponsorUserId",
      ]),
      isArchived: false,
    });
  }
  const collections = yield* CollectionRepository;
  const records = yield* CollectionRecordRepository;
  for (const collection of state?.collections ?? []) yield* collections.save(collection);
  const inputRecords =
    workflow === undefined ? null : getReplayRecordKeys(workflow.ticket, workflow.version);
  const wholeCollections = new Set(state?.wholeCollectionIds ?? []);
  const isPinned = (collectionId: string, key: string) =>
    (state?.pinnedRecords ?? []).some(
      (entry) => entry.collectionId === collectionId && entry.keys.includes(key),
    );
  for (const record of state?.records ?? [])
    if (
      inputRecords === null ||
      wholeCollections.has(record.collectionId) ||
      inputRecords.get(record.collectionId)?.has(record.key) ||
      isPinned(record.collectionId, record.key)
    )
      yield* records.save(record);

  // The admin the attempt acts for registers first, so the attempt's database has them as its one
  // active admin; the people the recorded step names join as pending members.
  const actors = new Set([
    job.initiatorId,
    ...(workflow === undefined
      ? []
      : [
          workflow.workflow.creatorUserId,
          ...workflow.workflow.editorUserIds,
          ...workflow.project.adminUserIds,
          ...Object.values(workflow.project.defaultAssignees),
          workflow.ticket.creatorUserId,
          ...workflow.ticket.steps.map((step) => step.assignee),
          ...(workflow.members ?? []).map(({ userId }) => userId),
        ]),
  ]);
  const at = workflow?.ticket.createdAt ?? (yield* DateTime.now);
  for (const id of actors)
    if (id !== null && !agentIds.has(id))
      yield* (yield* UserRepository).register({
        id,
        email: `${encodeURIComponent(id)}@benchmark.invalid`,
        displayName: id,
        createdAt: at,
      });

  if (workflow !== undefined) {
    const repository = yield* WorkflowRepository;
    yield* repository.save(workflow.workflow);
    yield* repository.versions.save(workflow.version);
    const projects = yield* ProjectRepository;
    yield* projects.insert(workflow.project);
    for (const { stepId, userId } of workflow.members ?? [])
      if (!agentIds.has(userId))
        yield* projects.members.add({ projectId: workflow.project.id, stepId, userId });
    const target = stepInTicket(workflow.ticket, workflow.stepId);
    // The admin the attempt acts for must be in the step's project, as each phase agent must see
    // the step.
    if (target !== null)
      for (const userId of [...agentIds, job.initiatorId])
        yield* projects.members.add({
          projectId: workflow.project.id,
          stepId: topLevelStep(workflow.ticket, target).stepDefinitionId,
          userId,
        });
    yield* (yield* TicketRepository).insert(workflow.ticket);
  }

  const attachments = yield* AttachmentRepository;
  const tickets = yield* TicketRepository;
  let ticket = workflow?.ticket;
  let text = example.input;
  const handoff = example.handoff && { ...example.handoff };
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
    const file = yield* attachments.upload(upload, job.initiatorId, Stream.succeed(bytes));
    if (workflow !== undefined && ticket !== undefined) {
      const claimed = yield* attachments.claimForStep({
        id: file.id,
        actor: job.initiatorId,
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
    // The recorded documents get new IDs here, so the text naming them follows, the handoff too.
    if (sourceId !== undefined) {
      text = text.replaceAll(sourceId, file.id);
      if (handoff) handoff.answer = handoff.answer.replaceAll(sourceId, file.id);
    }
    if (!stepOnly) files.push({ ...upload, id: file.id, name: file.name, contextId });
  }
  if (ticket !== undefined && ticket !== workflow?.ticket) yield* tickets.update(ticket);
  // The ticket runs as any does, so that what its step's tools change reaches it.
  if (workflow !== undefined && ticket?.status.type === "open")
    yield* startTicketAt(workflow.workflow, workflow.version.steps, ticket);
  return { text, handoff, files, workflow };
});

/** The state of each call of the tool, in any session. */
const toolCalls = (messages: ReadonlyArray<SessionMessage.Info>, name: string) =>
  messages.flatMap((message) =>
    message.type === "assistant"
      ? message.content.flatMap((part) =>
          part.type === "tool" && part.name === name ? [part.state] : [],
        )
      : [],
  );

const evaluate = Effect.fnUntraced(function* (
  check: Check,
  messages: ReadonlyArray<SessionMessage.Info>,
  answer: string,
  version: WorkflowVersion | undefined,
) {
  if (check._tag === "tool") {
    const calls = toolCalls(messages, check.name).flatMap((state) =>
      state.status === "completed" ? [state.input] : [],
    );
    return {
      label: check.label,
      kind: check._tag,
      isCorrect: calls.some((input) => Equal.equals(input, check.input)),
      detail: `Expected a completed ${check.name} call with ${show(check.input)}. Received ${show(calls)}.`,
    };
  }
  if (check._tag === "toolNotUsed") {
    const calls = toolCalls(messages, check.name)
      .map(({ input }) => input)
      .filter(
        (input) =>
          check.inputContains === undefined ||
          show(input).toLowerCase().includes(check.inputContains.toLowerCase()),
      );
    return {
      label: check.label,
      kind: check._tag,
      isCorrect: calls.length === 0,
      detail: `Expected no ${check.name} call${check.inputContains === undefined ? "" : ` containing "${check.inputContains}"`}. Received ${show(calls)}.`,
    };
  }
  if (check._tag === "stepComments") {
    const comments = yield* (yield* TicketRepository).comments(check.stepId);
    const isCorrect = comments.some(
      ({ body }) =>
        check.contains === undefined || body.toLowerCase().includes(check.contains.toLowerCase()),
    );
    return {
      label: check.label,
      kind: check._tag,
      isCorrect,
      detail: `Expected a step comment${check.contains === undefined ? "" : ` containing "${check.contains}"`}. Received ${show(comments.map(({ body }) => body))}.`,
    };
  }
  if (check._tag === "recordCount") {
    const repository = yield* CollectionRecordRepository;
    const records = yield* repository.listByKeys(
      check.collectionId,
      yield* repository.keys(check.collectionId),
    );
    const matching = records.filter(({ values }) =>
      Object.entries(check.values).every(([field, expected]) =>
        meetsExpected(values[field], expected),
      ),
    );
    return {
      label: check.label,
      kind: check._tag,
      isCorrect: matching.length === check.count,
      detail: `Expected ${check.count} matching record${check.count === 1 ? "" : "s"}. Received ${matching.length}: ${show(matching.map(({ key }) => key))}.`,
    };
  }
  if (check._tag === "answerValue") {
    const values = readAnswerValues(answer, check.path);
    const matching = (values ?? []).filter(
      (value) => check.expected === undefined || meetsExpected(value, check.expected),
    );
    return {
      label: check.label,
      kind: check._tag,
      isCorrect:
        values !== null &&
        (check.count === undefined ? matching.length > 0 : matching.length === check.count),
      detail:
        values === null
          ? "The answer holds no JSON."
          : `Expected ${check.count ?? "at least 1"} matching value${check.count === 1 ? "" : "s"} at ${check.path}. Received ${show(values)}.`,
    };
  }
  if (check._tag === "recordImage") {
    const isCorrect = yield* hasRecordImage(check);
    return {
      label: check.label,
      kind: check._tag,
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
    kind: check._tag,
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

/**
 * The message without the data of the files its tools returned, as OpenCode returns each PDF or image
 * an agent reads: nothing shows it, and a few make a result too large for a Durable Object call.
 */
const dropFileData = (message: SessionMessage.Info): SessionMessage.Info => {
  if (message.type !== "assistant") return message;
  const content = message.content.map((part) => {
    if (part.type !== "tool" || !("content" in part.state) || part.state.content === undefined)
      return part;
    const returned = Arr.map(part.state.content, (item) =>
      item.type === "file" ? { ...item, uri: item.uri.replace(/^(data:[^,]*,).*$/su, "$1") } : item,
    );
    return { ...part, state: { ...part.state, content: returned } };
  });
  return { ...message, content };
};

/** A chat's transcript, and what its main conversation answered last with which model. */
const readChat = Effect.fnUntraced(function* (chatId: ChatId) {
  const transcript = (yield* (yield* ChatRepository).transcript(chatId)).map((entry) => ({
    ...entry,
    message: dropFileData(entry.message),
  }));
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
  const model =
    reply?.type === "assistant"
      ? `${reply.model.providerID}/${reply.model.id}${reply.model.variant === undefined ? "" : `#${reply.model.variant}`}`
      : null;
  return {
    transcript,
    rootId,
    answer,
    model,
    error: reply?.type === "assistant" ? (reply.error?.message ?? null) : null,
  };
});

/** Whether the runner reported another model or effort than requested; a blocked run may report none. */
const isOtherModel = (requested: string, reported: string | null, isBlocked: boolean) => {
  const wanted = parseModelReference(requested);
  const actual = reported === null ? null : parseModelReference(reported);
  return actual === null
    ? !isBlocked
    : actual.slug !== wanted.slug || (wanted.effort !== null && wanted.effort !== actual.effort);
};
const OTHER_MODEL = "The runner did not report the requested model and effort.";

/** The records the attempt saved in the collections its grader reads, as the grader reads them. */
const readSavedRecords = Effect.fnUntraced(function* (job: SandboxJob) {
  const collectionIds = job.collectionIds ?? [];
  if (collectionIds.length === 0) return {};
  const collections = yield* CollectionRepository;
  const repository = yield* CollectionRecordRepository;
  const seeded = new Map(
    (job.example.state?.records ?? []).map((record) => [
      `${record.collectionId}/${record.key}`,
      encodeJson(record.values),
    ]),
  );
  const records: Array<GradedRecord> = [];
  for (const collectionId of collectionIds) {
    const collection = yield* collections.get(collectionId);
    if (collection === null) continue;
    for (const record of yield* repository.listByKeys(
      collectionId,
      yield* repository.keys(collectionId),
    ))
      if (seeded.get(`${collectionId}/${record.key}`) !== encodeJson(record.values))
        records.push({
          collectionId,
          key: record.key,
          values: readRecordOutput(collection, record.values),
        });
  }
  return { records };
});

export const runAttempt = Effect.fnUntraced(function* (job: SandboxJob) {
  const { example, model } = job;
  const seeded = yield* seed(job);
  const repository = yield* ChatRepository;
  const runtime = yield* Runtime;
  const workflow = seeded.workflow;
  if ("automation" in job)
    return {
      ...(yield* runAutomation(
        job.automation.automation.id,
        example.checks,
        workflow!,
        model,
        job.initiatorId,
      )),
      ...(yield* readSavedRecords(job)),
    } satisfies SandboxResult;
  const { configuration } = job;

  const text =
    seeded.handoff === undefined
      ? seeded.text
      : `${seeded.text}\n\n${formatHandoff(seeded.handoff)}`;
  const answerFields = example.checks.flatMap((check) =>
    check._tag === "answerField" ? [check.fieldId] : [],
  );
  const message = {
    text:
      answerFields.length === 0
        ? text
        : `${text}\n\nReturn your final answer as a JSON object with these top-level keys: ${encodeJson(answerFields)}.`,
    attachments: seeded.files,
  };
  const refusal = inputRefusal(message, PromptService.format(message).length);
  if (refusal !== null) return yield* Effect.die(new ChatRefused({ reason: refusal }));
  const start = yield* Clock.currentTimeMillis;
  // The agent runs alone for the admin, as the phase it stands for would on the step.
  const { executionId } = yield* runtime
    .start({
      programId: configuration.agent.id,
      input: encodeAgentInput({
        title: example.title,
        origin: {
          kind: "automation",
          trigger:
            workflow === undefined
              ? {
                  type: "manual",
                  automationId: BENCHMARK_AUTOMATION,
                  startedByActorId: job.initiatorId,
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
        },
        message,
        uploader: workflow === undefined ? job.initiatorId : null,
        resultSchema: null,
        queue: null,
      }),
      // Its run works where its grant's scope says, the step as its phase would.
      starter: {
        chain: [{ kind: "user", id: job.initiatorId }],
        scope:
          workflow === undefined
            ? {}
            : {
                projectId: workflow.project.id,
                ticketId: workflow.ticket.id,
                stepId: workflow.stepId,
              },
      },
    })
    .pipe(Effect.orDie);
  const chatId = ChatId.make(executionId);
  const settled = yield* runtime
    .awaitOutcome(executionId, Duration.infinity)
    .pipe(Effect.onInterrupt(() => stopRun(executionId, job.initiatorId)));
  const ended = settled?.execution;
  const isHeld = settled?.heldBy != null;
  const elapsedMs = (yield* Clock.currentTimeMillis) - start;
  const chat = yield* readChat(chatId);
  const outcome =
    workflow === undefined
      ? undefined
      : outcomeOf(yield* readStep(workflow.ticket.id, workflow.stepId));
  const failure = isHeld
    ? "The run was interrupted before it finished."
    : ended?.status !== "done"
      ? (ended?.failure?.message ?? "The execution did not finish.")
      : (chat.error ?? (isOtherModel(model, chat.model, false) ? OTHER_MODEL : null));
  return {
    answer: chat.answer,
    transcript: encodeTranscript(chat.transcript),
    measurement: {
      model: chat.model,
      cost: yield* repository.measurement(chatId),
      elapsedMs,
      failure,
      ...(failure === null ? {} : { rootSessionId: chat.rootId }),
    },
    ...(outcome === undefined ? {} : { outcome }),
    ...(yield* readSavedRecords(job)),
    ...(isHeld ? { isHeld } : {}),
    checks:
      failure === null
        ? yield* Effect.forEach(example.checks, (check) =>
            evaluate(
              check,
              chat.transcript.map(({ message }) => message),
              chat.answer,
              workflow?.version,
            ),
          )
        : [],
  } satisfies SandboxResult;
});

/**
 * Starts the automation on the case's step as a person does, so each phase gets the real prompt
 * and the next starts when it ends, then grades the step once none of its runs is running.
 */
const runAutomation = Effect.fnUntraced(function* (
  automationId: AutomationId,
  checks: ReadonlyArray<Check>,
  workflow: NonNullable<NonNullable<BenchmarkCase["state"]>["workflow"]>,
  model: string,
  initiatorId: string,
) {
  const repository = yield* ChatRepository;
  const start = yield* Clock.currentTimeMillis;
  const refusal = yield* (yield* WorkflowService)
    .runStepAutomation(initiatorId, {
      stepId: workflow.stepId,
      automationId,
      commandId: generateId(),
    })
    .pipe(
      Effect.as(null),
      Effect.catch((error) =>
        Effect.succeed(
          `The automation could not start on the case's step (${"reason" in error ? error.reason : error._tag}).`,
        ),
      ),
    );
  if (refusal !== null) return makeFailedResult(refusal);
  // A run goes on between its phases, so the step is graded once its run ended.
  const reference = { ticketId: workflow.ticket.id, stepId: workflow.stepId };
  const runtime = yield* Runtime;
  const target = stepInTicket(workflow.ticket, workflow.stepId);
  const slot =
    target === null
      ? null
      : runSlotOf(workflow.version.steps, target.stepDefinitionId, automationId, false);
  const runId =
    slot === null ? undefined : (yield* runtime.lastChildren(workflow.ticket.id))[slot]?.id;
  const isHeld =
    runId !== undefined &&
    (yield* runtime
      .awaitOutcome(runId, Duration.infinity)
      .pipe(Effect.onInterrupt(() => stopRun(workflow.ticket.id, initiatorId))))?.heldBy != null;
  const elapsedMs = (yield* Clock.currentTimeMillis) - start;
  const runs = yield* Effect.forEach(yield* repository.origins.listByTrigger(reference), (run) =>
    Effect.map(readChat(run.chatId), (chat) => ({
      run,
      chat,
      phase: run.trigger.type === "step" ? (run.trigger.phase ?? 1) : 1,
    })),
  );
  const step = yield* readStep(workflow.ticket.id, workflow.stepId);
  const outcome = outcomeOf(step);
  // Blocking the step stops its runs, so a phase stopped there is an outcome to grade.
  const isBlocked = outcome?.status === "blocked";
  const unfinished = runs.find(
    ({ run }) => run.status === "failed" || (run.status === "stopped" && !isBlocked),
  );
  const errored = isBlocked ? undefined : runs.find(({ chat }) => chat.error !== null);
  // Other automations the step lists aren't seeded, so only this one's skipped phases count.
  const skipped = (step?.skippedAutomations ?? []).filter(
    (entry) => entry.automationId === automationId,
  );
  const failure =
    runs.length === 0
      ? "The automation started no run."
      : unfinished !== undefined
        ? `Phase ${unfinished.phase}: ${unfinished.run.latestReport?.message ?? "The execution did not finish."}`
        : errored !== undefined
          ? `Phase ${errored.phase}: ${errored.chat.error}`
          : skipped.length > 0
            ? `A phase was skipped: ${skipped.map(({ reason }) => reason).join(", ")}.`
            : runs.some(({ chat }) => isOtherModel(model, chat.model, isBlocked))
              ? OTHER_MODEL
              : null;
  const transcript = runs.flatMap(({ chat, phase }) =>
    chat.transcript.map((entry) => ({ ...entry, phase })),
  );
  const answer = runs.at(-1)?.chat.answer ?? "";
  const failing = unfinished ?? errored;
  const costs = yield* Effect.forEach(runs, ({ run }) => repository.measurement(run.chatId));
  const cost = costs.reduce((total, each) => total + each, 0);
  return {
    answer,
    transcript: encodeTranscript(transcript),
    measurement: {
      model: runs.at(-1)?.chat.model ?? null,
      cost,
      elapsedMs,
      failure,
      ...(failing === undefined ? {} : { rootSessionId: failing.chat.rootId }),
    },
    ...(isHeld ? { isHeld } : {}),
    phases: runs.map(({ run, phase, chat }, index) => ({
      phase,
      agentId: run.agentId,
      rootSessionId: chat.rootId,
      status: run.status,
      cost: costs[index]!,
      ...(run.endedAt === null
        ? {}
        : {
            elapsedMs: DateTime.toEpochMillis(run.endedAt) - DateTime.toEpochMillis(run.startedAt),
          }),
      answer: chat.answer,
    })),
    ...(outcome === undefined ? {} : { outcome }),
    checks:
      failure === null
        ? yield* Effect.forEach(checks, (check) =>
            evaluate(
              check,
              transcript.map(({ message }) => message),
              answer,
              workflow.version,
            ),
          )
        : [],
  } satisfies SandboxResult;
});
