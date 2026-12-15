/**
 * Works the leaves of agent programs: an agent's runs and conversations, on the runner. The chat
 * under the execution's id is the leaf's projection: its inputs, transcript, status and reports,
 * written only while the claim holds the leaf. A claim runs turns while the chat holds input the
 * agent has not committed; then a run ends with its result and a conversation waits for its next
 * message.
 */
import type { AttachmentId } from "@t45/contracts/models/Attachment";
import type { AgentDefinition } from "@t45/contracts/models/Agent";
import {
  AgentRunInput,
  AgentRunOutput,
  INTERRUPT,
  isConversation,
  MESSAGE,
} from "@t45/contracts/models/AgentProgram";
import {
  type Chat,
  ChatId,
  type Input,
  InputId,
  titleFromText,
  titleOf,
} from "@t45/contracts/models/Chat";
import type { ChatOrigin } from "@t45/contracts/models/ChatOrigin";
import { RUN_REPORTS } from "@t45/contracts/models/Collection";
import { InputMetadata } from "@t45/contracts/resources/Chats";
import type { SessionMessage } from "@opencode/schema/session-message";
import {
  REPORTING_CAPABILITY_ID,
  RUN_REPORTING_CAPABILITY_ID,
} from "@t45/contracts/resources/AgentTools";
import { findStep, stepInTicket, stepsOf } from "@t45/contracts/models/Workflow";
import { isKeyRefusal, runModel } from "@t45/contracts/models/Provider";
import {
  ExecutionFailed,
  type ExecutionRequest,
  type ExecutionUnknown,
  type ExecutionUnreachable,
  type ExecutionUpdate,
  RUNNER_REQUEST_MAX_BYTES,
  type SandboxUnavailable,
} from "@t45/contracts/resources/Runner";
import { replaceComposerContextReferences } from "@t45/core/composerContextReferences";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { apiKeys, refuseKey } from "../agents/ApiKeys.ts";
import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import * as ServerConfig from "../config.ts";
import { isDatabaseFailure } from "../persistence/DatabaseFailure.ts";
import { OwnApi } from "../runner/OwnApi.ts";
import { type ExecutionAddress, RunnerService } from "../runner/RunnerService.ts";
import type { LeafOutcome, LeafRun } from "../runtime/Runtime.ts";
import { Runtime } from "../runtime/Runtime.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import { ChatDisks } from "./ChatDisks.ts";
import { ChatEvents } from "./ChatEvents.ts";
import { inputMessageId, isInputMessage, rootSessionId } from "./ChatIds.ts";
import { ChatRepository } from "./ChatRepository.ts";
import * as PromptService from "./PromptService.ts";

const encodeInputMetadata = Schema.encodeSync(InputMetadata);
const decodeInputMetadata = Schema.decodeUnknownOption(InputMetadata);
const decodeRunInput = Schema.decodeUnknownSync(Schema.toCodecJson(AgentRunInput));
const encodeRunOutput = Schema.encodeSync(Schema.toCodecJson(AgentRunOutput));
/** What an agent's answer holds, as its chat keeps it. */
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("assistant"),
      content: Schema.Array(
        Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
      ),
    }),
  ),
);

const messageOf = (chatId: ChatId, { inputId, payload }: Pick<Input, "inputId" | "payload">) => ({
  id: inputMessageId(chatId, inputId),
  text: PromptService.format(payload),
  metadata: encodeInputMetadata({ t45: payload }),
});

const utf8 = new TextEncoder();
/** The most the runner's encoding adds around one value, such as its length. */
const FRAMING_BYTES = 8;

/**
 * About the bytes `value` takes in a request to the runner, rounded up rather than down: its texts,
 * secrets and bytes as they travel, and framing for each value.
 */
const requestBytes = (value: unknown): number => {
  if (typeof value === "string") return FRAMING_BYTES + utf8.encode(value).byteLength;
  if (value instanceof Uint8Array) return FRAMING_BYTES + value.byteLength;
  if (Redacted.isRedacted(value)) return requestBytes(Redacted.value(value));
  if (typeof value !== "object" || value === null) return FRAMING_BYTES;
  const parts: ReadonlyArray<unknown> = Array.isArray(value) ? value : Object.entries(value).flat();
  return parts.reduce<number>((total, each) => total + requestBytes(each), FRAMING_BYTES);
};

/** What an input adds to a turn's request: its message, and its files at their uploaded size. */
const inputBytes = (chatId: ChatId, input: Input) =>
  input.payload.attachments.reduce(
    (total, file) =>
      total + requestBytes(PromptService.attachmentFile(file.id)) + FRAMING_BYTES + file.sizeBytes,
    requestBytes(messageOf(chatId, input)),
  );

const toMiB = (bytes: number) => Math.ceil((bytes / 1024 / 1024) * 10) / 10;

/**
 * The main conversation as text, oldest first: what the member wrote, as they wrote it, and what
 * the agent answered.
 */
const conversationOf = (
  transcript: ReadonlyArray<{ readonly sessionId: string; readonly message: SessionMessage.Info }>,
  rootId: string,
) =>
  transcript.flatMap(({ sessionId, message }) => {
    if (sessionId !== rootId) return [];
    const text =
      message.type === "user"
        ? Option.match(decodeInputMetadata(message.metadata), {
            onNone: () => message.text,
            onSome: ({ t45 }) => t45.text,
          })
        : message.type === "assistant"
          ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
          : "";
    if (text.trim() === "") return [];
    return [`${message.type === "user" ? "Member" : "You"}: ${text.trim()}`];
  });

const INTERRUPTED_TURN =
  "Interrupted: this turn lost its runner or server before it finished, and it may have acted. Its messages wait for you to send them again or discard them.";

const UNCERTAIN_RUN =
  "Interrupted: this run lost its runner or server before it finished, and it may have acted. Someone who controls it decides whether it runs again.";

/** The model and key every run uses instead of its agent's, as a benchmark attempt runs. */
export interface ExecutionModel {
  readonly model: string;
  readonly key: Redacted.Redacted<string>;
}

/** How long a turn keeps trying to follow its execution again while the runner is out of reach. */
const REATTACH_WINDOW_MS = 2 * 60_000;
const REATTACH_PAUSE = Duration.seconds(2);

const RESULT_REMINDER_ID = InputId.make("result-reminder");
const RESULT_REMINDER =
  "You ended your run without calling run_return_result. Call it now, once, with your result as your input asked, then end.";
const MISSING_RESULT = "The agent didn't return its result.";

/** How a turn ended: another turn follows, or the claim's work is done. */
/** `lost`: the runner went out of reach before the turn finished, and the turn may have acted. */
type TurnEnd =
  | "again"
  | "lost"
  | { readonly status: null }
  | { readonly status: "failed"; readonly message: string };

const originOf = (chatId: ChatId, input: AgentRunInput): ChatOrigin =>
  input.origin.kind === "conversation"
    ? { ...input.origin, chatId }
    : { kind: "automation", chatId, trigger: input.origin.trigger };

const definitionOf = (leaf: Pick<LeafRun, "version">): AgentDefinition => {
  const implementation = leaf.version.implementation;
  if (implementation.kind !== "agent")
    throw new Error(`${leaf.version.programId} is not an agent.`);
  return implementation.definition;
};

export const make = Effect.fnUntraced(function* (executionModel?: ExecutionModel) {
  const scope = yield* Effect.scope;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const serverUrl = yield* ServerConfig.serverUrl;
  const isServerUrlReachable = yield* ServerConfig.isServerUrlReachable;
  const toolInstance = yield* ServerConfig.toolInstance;
  const ownApi = yield* OwnApi;
  const disks = yield* ChatDisks;
  const repository = yield* ChatRepository;
  const changes = yield* ChatEvents;
  const runner = yield* RunnerService;
  const runtime = yield* Runtime;
  const agents = yield* AgentRepository;
  const collectionRecords = yield* CollectionRecordRepository;
  const capabilities = yield* CapabilityRepository;
  const attachments = yield* AttachmentRepository;
  const tickets = yield* TicketRepository;
  const workflows = yield* WorkflowRepository;
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  /**
   * The chats whose turns run in this process, each with the signal that a member posted to it: a
   * running execution gets the message at once.
   */
  const local = new Map<ChatId, Queue.Queue<void>>();

  const publish = (chatId: ChatId, kind: "chat" | "sessions" | "inputs" | "questions" | "posted") =>
    changes.publish({ kind, chatId });

  const filesOf = (ids: ReadonlyArray<AttachmentId>) =>
    Effect.forEach(ids, (id) =>
      Effect.gen(function* () {
        const stored = yield* attachments.read(id);
        if (stored === null) return yield* Effect.die(new Error(`Attachment ${id} has no bytes.`));
        return [
          PromptService.attachmentFile(id),
          yield* Stream.mkUint8Array(stored.stream),
        ] as const;
      }),
    ).pipe(Effect.map(Object.fromEntries));

  /** Writes a turn's projection while its claim holds the leaf; a claim that lost it stops its work. */
  const held = <A, E, R>(leaf: LeafRun, effect: Effect.Effect<A, E, R>) =>
    leaf.whileHeld(effect).pipe(Effect.catchTags({ LeafLost: () => Effect.interrupt }));

  const clearQuestions = (chatId: ChatId) =>
    Effect.gen(function* () {
      if (yield* repository.setQuestions(chatId, [])) yield* publish(chatId, "questions");
    });

  const settleMessages = (chatId: ChatId) =>
    Effect.gen(function* () {
      const settled = yield* repository.settleMessages(chatId);
      const sessions = new Map<string, Array<string>>();
      for (const { sessionId, messageId } of settled) {
        const ids = sessions.get(sessionId) ?? [];
        ids.push(messageId);
        sessions.set(sessionId, ids);
      }
      yield* sql.afterCommit(
        Effect.forEach(sessions, ([sessionId, messageIds]) =>
          changes.publish({ kind: "messages", chatId, sessionId, messageIds }),
        ),
      );
    });

  /**
   * Lets the chat's runner execution go, once the transaction this is in commits: the server needs
   * nothing more from it. In the background, so whoever committed doesn't wait on the runner.
   */
  const releaseExecution = (chatId: ChatId) =>
    Effect.gen(function* () {
      const executionId = yield* repository.runnerExecutionId(chatId);
      if (executionId === null) return;
      yield* repository.setRunnerExecutionId(chatId, null);
      yield* sql.afterCommit(
        runner.release({ rootId: rootSessionId(chatId), executionId }).pipe(
          Effect.catchTags({
            // It lets the execution go at its own deadline.
            RpcClientError: (error) =>
              Effect.logWarning("Releasing a chat's execution failed", { chatId, error }),
          }),
          Effect.forkIn(scope),
          Effect.asVoid,
        ),
      );
    });

  /**
   * Interrupts the inputs of the chat's turn, for their member to send again or discard: those it
   * took or, when it ended before it took any, all that wait, which would otherwise go along with
   * the next message. Returns the ones it left queued, for the next turn to start on.
   */
  const interruptTurnInputs = (chatId: ChatId) =>
    Effect.gen(function* () {
      // A turn takes its inputs in the commit that names its execution: this one hadn't yet.
      if ((yield* repository.runnerExecutionId(chatId)) === null)
        yield* repository.takeInputs(chatId);
      if (yield* repository.interruptInputs(chatId))
        yield* sql.afterCommit(publish(chatId, "inputs"));
      return yield* repository.inputsToSend(chatId);
    });

  /** The text of the last answer in a chat's main conversation. */
  const finalAnswer = Effect.fnUntraced(function* (chatId: ChatId) {
    const root = (yield* repository.sessions(chatId)).find(
      (session) => session.parentSessionId === null,
    );
    if (root === undefined) return null;
    const { rows } = yield* repository.page(chatId, root.sessionId, null, 20);
    for (const row of rows) {
      const message = decodeAnswer(row.json);
      if (Option.isNone(message)) continue;
      const answer = message.value.content
        .flatMap(({ type, text }) => (type === "text" && text ? [text] : []))
        .join("\n\n")
        .trim();
      if (answer) return answer;
    }
    return null;
  });

  /** What a run that ended well hands back: its last answer, the report it wrote, and its result. */
  const outputOf = Effect.fnUntraced(function* (chatId: ChatId) {
    const report = (yield* collectionRecords.get(RUN_REPORTS.collectionId, chatId))?.values[
      RUN_REPORTS.contentFieldId
    ];
    return encodeRunOutput({
      answer: yield* finalAnswer(chatId),
      report: typeof report === "string" ? report : null,
      result: yield* repository.origins.result(chatId),
    });
  });

  /**
   * Ends a turn while its claim holds the leaf. A finished execution's disk becomes the chat's and
   * the inputs it holds are committed; a turn that failed without one has its inputs interrupted.
   * Another turn follows while an input waits or the run owes its result; otherwise a conversation
   * records how its turn ended. The execution is released, except a run's last one: a claim that
   * takes over before the run ends reads its end again.
   */
  const endTurn = (
    leaf: LeafRun,
    input: AgentRunInput,
    outcome: "failed" | null,
    finished?: { readonly disk: Uint8Array; readonly delivered: ReadonlySet<string> },
  ) =>
    Effect.gen(function* () {
      const chatId = ChatId.make(leaf.executionId);
      // Under a new key, which the chat takes as its rows commit: a commit that fails leaves the
      // chat on its last disk, with the inputs this one holds still to send.
      const saved =
        finished === undefined
          ? null
          : { ...finished, diskId: ChatId.make(yield* random.uuidV4()) };
      if (saved !== null) yield* disks.save(saved.diskId, saved.disk);
      return yield* leaf
        .whileHeld(
          Effect.gen(function* (): Effect.fn.Return<TurnEnd> {
            yield* settleMessages(chatId);
            if (saved !== null) {
              const previous = yield* repository.diskId(chatId);
              yield* repository.setDiskId(chatId, saved.diskId);
              if (previous !== null) yield* sql.afterCommit(disks.remove(previous));
              yield* repository.commitInputs(chatId, [...saved.delivered]);
            } else if (outcome === "failed") yield* interruptTurnInputs(chatId);
            if (yield* repository.hasInputsToSend(chatId)) return "again";
            if (
              outcome === null &&
              input.resultSchema !== null &&
              (yield* repository.origins.result(chatId)) === null
            ) {
              if ((yield* repository.input(chatId, RESULT_REMINDER_ID)) === null) {
                // Asked once more, and only once: models end a run without their result now and then.
                yield* repository.addInput(chatId, {
                  inputId: RESULT_REMINDER_ID,
                  payload: { text: RESULT_REMINDER, attachments: [] },
                  at: yield* nowIso,
                });
                yield* sql.afterCommit(publish(chatId, "inputs"));
                return "again";
              }
              yield* repository.appendReport(chatId, {
                message: `Failed: ${MISSING_RESULT}`,
                at: yield* DateTime.now,
              });
              yield* sql.afterCommit(publish(chatId, "chat"));
              return { status: "failed", message: MISSING_RESULT };
            }
            if (isConversation(input)) {
              yield* repository.setStatus(chatId, outcome, yield* nowIso);
              yield* sql.afterCommit(publish(chatId, "chat"));
            }
            return outcome === null
              ? { status: null }
              : { status: "failed", message: "The agent's run failed." };
          }).pipe(
            Effect.tap((end) =>
              end === "again" || isConversation(input) ? releaseExecution(chatId) : Effect.void,
            ),
          ),
        )
        .pipe(
          // Nothing committed, so the new disk is no one's.
          Effect.catchTags({
            LeafLost: () =>
              Effect.andThen(
                saved === null ? Effect.void : disks.remove(saved.diskId),
                Effect.interrupt,
              ),
          }),
        );
    });

  /** What a summarizer is told a run is for: its step as people read it, or its chat's title. */
  const summarizerGoalOf = Effect.fnUntraced(function* (chat: Chat, stepId: string | null) {
    const ticket = stepId === null ? null : yield* tickets.getByStepId(stepId);
    const step = ticket === null ? null : stepInTicket(ticket, stepId);
    const version =
      ticket === null ? null : yield* workflows.versions.get(ticket.workflowVersionId);
    const definition =
      step === null || version === null ? null : findStep(stepsOf(version), step.stepDefinitionId);
    if (ticket === null || definition === null) return `Work titled "${titleOf(chat)}".`;
    return [
      `Item: ${ticket.title}`,
      `Step: ${definition.step.name}`,
      definition.step.summary,
      definition.step.instructions,
    ]
      .filter((part) => part !== undefined && part !== "")
      .join("\n\n");
  });

  /**
   * The agent's first model whose provider has a key no provider refused, and one of those keys at
   * random: its preferred model, then its fallback, then its last resort.
   */
  const runKeyFor = Effect.fnUntraced(function* (agentId: string, definition: AgentDefinition) {
    const chosen = runModel(
      [definition.model, definition.fallbackModel, definition.lastResortModel],
      yield* apiKeys(collectionRecords),
    );
    if (chosen === null) {
      const name = (yield* agents.get(agentId))?.name ?? "this agent";
      return yield* new ExecutionFailed({
        reason: `No key in the API keys collection works for ${name}'s models: add one, or clear a key's refusal.`,
      });
    }
    return { model: chosen.model, key: yield* Random.choice(chosen.keys) };
  });

  /**
   * Takes the inputs a turn's request carries beside `envelopeBytes`: those turns took and haven't
   * committed and the queued ones, oldest first, while they fit in what the runner takes in one
   * request; the rest wait queued for the next turn. The first goes even when it fits nowhere, so
   * its turn fails and says why. Taken in a commit before the runner has them: a cancel either
   * withdrew one first or finds it taken.
   */
  const takeInputsThatFit = (chatId: ChatId, envelopeBytes: number) =>
    Effect.gen(function* () {
      const sending: Array<Input> = [];
      let bytes = envelopeBytes;
      let isLeavingInputs = false;
      for (const each of yield* repository.inputsToSend(chatId)) {
        const added = inputBytes(chatId, each);
        if (sending.length > 0 && bytes + added > RUNNER_REQUEST_MAX_BYTES) {
          yield* repository.requeueInputsFrom(chatId, each.ordinal);
          isLeavingInputs = true;
          break;
        }
        // One withdrawn since it was read isn't taken, and doesn't go.
        if (each.state === "queued" && !(yield* repository.takeInput(chatId, each.inputId)))
          continue;
        bytes += added;
        sending.push(each);
      }
      yield* sql.afterCommit(publish(chatId, "inputs"));
      return { sending, isLeavingInputs };
    });

  /**
   * The request that starts a turn's execution: the pinned setup, the disk the last turn left, and
   * the inputs it takes, as many as fit beside the rest; null when every input was withdrawn before
   * the turn took it. The chat names the execution from the commit that takes its inputs on: a
   * claim that takes over follows the one it names, or starts its own.
   */
  const requestOf = (chat: Chat, leaf: LeafRun, input: AgentRunInput) =>
    Effect.gen(function* () {
      const definition = definitionOf(leaf);
      const diskId = yield* repository.diskId(chat.id);
      const disk = diskId === null ? null : yield* disks.read(diskId);
      // An empty disk, since the runner keeps nothing between executions, or one gone since, as
      // after a restore from a backup older than later turns: this execution starts a new session
      // whose first message carries the conversation so far.
      const isFresh = diskId !== null && (disk === null || disk.length === 0);
      const earlier = isFresh
        ? conversationOf(yield* repository.transcript(chat.id), rootSessionId(chat.id))
        : [];
      const preamble =
        earlier.length === 0
          ? ""
          : `The conversation so far, which this session doesn't have:\n\n${earlier.join("\n\n")}\n\n---\n\n`;
      // A summarizer reports for the agent, so the agent gets no reporting of its own.
      const supplied = definition.hasSummarizer
        ? [RUN_REPORTING_CAPABILITY_ID]
        : [REPORTING_CAPABILITY_ID, RUN_REPORTING_CAPABILITY_ID];
      // Imported capabilities come as the version pinned them; T45's own from this release.
      const imported = new Map(definition.importedCapabilities.map((each) => [each.id, each]));
      const selectedIds = [...imported.keys(), ...definition.builtInCapabilityIds].toSorted();
      const selected = (yield* Effect.forEach(
        [...selectedIds, ...supplied.filter((id) => !selectedIds.includes(id))],
        (id) => {
          const pinned = imported.get(id);
          return pinned === undefined ? capabilities.get(id) : Effect.succeed(pinned);
        },
      )).filter((capability) => capability !== null);
      // Where the run works is what its grant may touch, whoever started it: what it starts
      // inherits that scope.
      const { scope } = leaf.grant;
      const context: Record<string, string> = {
        serverUrl,
        instanceId: toolInstance,
        projectId: scope.projectId ?? "",
        ticketId: scope.ticketId ?? "",
        stepId: scope.stepId ?? "",
      };
      const { model, key } =
        executionModel !== undefined
          ? { model: executionModel.model, key: { secret: executionModel.key, name: null } }
          : yield* runKeyFor(leaf.version.programId, definition);
      const executionId = yield* random.uuidV4();
      // The request before its inputs, which take what it leaves of the limit, and without its disk.
      const envelope = {
        rootId: rootSessionId(chat.id),
        executionId,
        agent: {
          ...Struct.pick(definition, ["instructions", "permissions", "files", "isContainerless"]),
          model,
          capabilities: selected
            .filter((capability) => (capability.requiredContext ?? []).every((key) => context[key]))
            .map((capability) =>
              Struct.pick(capability, [
                "files",
                "mcpServers",
                "environment",
                "hosts",
                "secrets",
                "note",
                "skill",
              ]),
            ),
          skills: definition.skills,
        },
        serverUrl,
        isServerUrlReachable,
        context,
        toolToken: Redacted.make(yield* leaf.token),
        providerKey: key.secret,
        title: titleOf(chat),
        summarizerGoal: definition.hasSummarizer
          ? yield* summarizerGoalOf(chat, scope.stepId ?? null)
          : null,
        allowQuestions: isConversation(input),
        disk: null,
        files: {},
        messages: [],
      } satisfies ExecutionRequest;
      const { sending, isLeavingInputs } = yield* held(
        leaf,
        Effect.gen(function* () {
          const taken = yield* takeInputsThatFit(
            chat.id,
            requestBytes(envelope) + requestBytes(preamble),
          );
          if (taken.sending.length > 0)
            yield* repository.setRunnerExecutionId(chat.id, executionId);
          return taken;
        }),
      );
      if (sending.length === 0) return null;
      const request = {
        ...envelope,
        files: yield* filesOf(
          sending.flatMap((each) => each.payload.attachments.map((file) => file.id)),
        ),
        messages: sending.map((each, index) => {
          const message = messageOf(chat.id, each);
          return index === 0 ? { ...message, text: `${preamble}${message.text}` } : message;
        }),
      };
      // Only an input that fits nowhere goes past the runner's limit, alone: it fails its turn here
      // instead of in a request the runner refuses, which would read as lost.
      const bytes = requestBytes(request);
      if (bytes > RUNNER_REQUEST_MAX_BYTES)
        return yield* new ExecutionFailed({
          reason: `The message's attachments and the agent's setup come to ${toMiB(bytes)} MiB, more than the ${toMiB(RUNNER_REQUEST_MAX_BYTES)} MiB the runner takes at once. Send smaller files, or fewer at once.`,
        });
      return {
        executionId,
        // The disk doesn't count toward the limit: only the Node runner keeps one, and it takes
        // requests of any size.
        request: { ...request, disk: isFresh ? null : disk } satisfies ExecutionRequest,
        key: key.name === null ? null : key,
        isLeavingInputs,
      };
    });

  /**
   * Sends a request the agent made to this server, for a runner whose sandboxes can't reach it, and
   * returns the answer to the runner. Only the API is reachable, as it is from the agent's tools.
   */
  const relay = (
    address: ExecutionAddress,
    event: Extract<ExecutionUpdate, { _tag: "serverRequest" }>,
  ) =>
    Effect.gen(function* () {
      const method = event.method;
      if (!event.path.startsWith("/api/") || !HttpMethod.isHttpMethod(method))
        return { status: 404, headers: {}, body: new Uint8Array() };
      const response = yield* ownApi.execute(
        HttpClientRequest.make(method)(event.path, {
          headers: event.headers,
          ...(method === "GET" || method === "HEAD"
            ? {}
            : { body: HttpBody.uint8Array(event.body, event.headers["content-type"]) }),
        }),
      );
      const {
        "content-encoding": _encoding,
        "content-length": _length,
        ...headers
      } = response.headers;
      return {
        status: response.status,
        headers,
        body: new Uint8Array(yield* response.arrayBuffer),
      };
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Relaying an agent's request failed", { ...address, error }).pipe(
          Effect.as({ status: 502, headers: {}, body: new Uint8Array() }),
        ),
      ),
      Effect.flatMap((response) =>
        runner.respond({ ...address, requestId: event.requestId, ...response }),
      ),
      Effect.catchTags({
        RpcClientError: (error) =>
          Effect.logWarning("Answering an agent's request failed", { ...address, error }),
      }),
    );

  /**
   * Hands what members post while a turn runs to its execution. Each input is taken in a commit
   * before the runner gets it, so a cancel either withdrew it first or finds it taken; one the
   * runner never took in stays sent, and the next turn sends it.
   */
  const sendPosted = (
    leaf: LeafRun,
    chatId: ChatId,
    address: ExecutionAddress,
    posted: Queue.Dequeue<void>,
  ) =>
    Effect.forever(
      Effect.gen(function* () {
        yield* Queue.take(posted);
        const taken = yield* held(leaf, repository.takeInputs(chatId));
        if (taken.length > 0) yield* publish(chatId, "inputs");
        for (const each of taken)
          yield* runner
            .send({
              ...address,
              message: messageOf(chatId, each),
              files: yield* filesOf(each.payload.attachments.map((file) => file.id)),
            })
            .pipe(
              Effect.catchTags({
                RpcClientError: (error) =>
                  Effect.logWarning("Sending a chat's message failed", { chatId, error }),
              }),
            );
      }),
    );

  /**
   * One execution on the runner: started with the inputs the turn takes, or the one
   * `followedExecutionId` names, which an earlier claim started, from where it stands. A stream cut
   * short follows it again while the runner answers. A provider refusing the run's key runs it
   * again on the next key or model; nothing else runs again, since chat output may already have
   * caused workflow or external tool effects. A followed execution's key is unknown, so its refusal
   * fails the run as any failure does.
   */
  const turn = (
    chat: Chat,
    leaf: LeafRun,
    input: AgentRunInput,
    posted: Queue.Dequeue<void>,
    followedExecutionId: string | null,
  ) =>
    Effect.gen(function* () {
      const chatId = chat.id;
      const rootId = rootSessionId(chatId);
      // A followed execution reads its questions again in full.
      if (followedExecutionId === null) yield* clearQuestions(chatId);
      const prepared =
        followedExecutionId === null
          ? yield* requestOf(chat, leaf, input)
          : { executionId: followedExecutionId, request: null, key: null, isLeavingInputs: false };
      // Every input was withdrawn before the turn took it: there is nothing to send.
      if (prepared === null) return yield* endTurn(leaf, input, null);
      const { executionId, request, key, isLeavingInputs } = prepared;
      const address = { rootId, executionId };
      let isKeyRefused = false;
      let finished = null as Extract<ExecutionUpdate, { _tag: "finished" }> | null;
      /** The inputs the execution holds, by its own account: those whose user message it reported. */
      const delivered = new Set<string>();
      const inputPrefix = inputMessageId(chatId, "");
      let heardAt = yield* Clock.currentTimeMillis;
      const handle = (event: ExecutionUpdate): Effect.Effect<void> => {
        switch (event._tag) {
          case "sessions":
            return Effect.gen(function* () {
              const changed = yield* held(
                leaf,
                Effect.gen(function* () {
                  let isChanged = false;
                  for (const info of event.sessions) {
                    const parentSessionId = info.id === rootId ? null : (info.parentID ?? null);
                    isChanged =
                      (yield* repository.putSession(chatId, {
                        sessionId: info.id,
                        parentSessionId,
                        info,
                      })) || isChanged;
                  }
                  return isChanged;
                }),
              );
              if (changed) yield* publish(chatId, "sessions");
            });
          case "messages":
            return Effect.gen(function* () {
              const saved = yield* held(
                leaf,
                repository.saveMessages(chatId, event.sessionId, event.messages),
              );
              if (event.sessionId === rootId)
                for (const message of event.messages)
                  if (message.type === "user" && isInputMessage(chatId, message.id))
                    delivered.add(message.id.slice(inputPrefix.length));
              // The run starts again on another key or model, skipping a key its provider refused.
              // Only new messages: a resumed session reads its old ones again.
              const refusal = event.messages.find(
                (message) =>
                  saved.messageIds.includes(message.id) &&
                  message.type === "assistant" &&
                  message.error !== undefined &&
                  isKeyRefusal(message.error),
              );
              if (key !== null && refusal?.type === "assistant" && refusal.error !== undefined) {
                isKeyRefused = true;
                const { status, message } = refusal.error;
                yield* refuseKey(
                  collectionRecords,
                  key,
                  status === undefined ? message : `${status} ${message}`,
                );
              }
              if (saved.inputsTaken) yield* publish(chatId, "inputs");
              if (saved.messageIds.length === 0) return;
              yield* changes.publish({
                chatId,
                kind: "messages",
                sessionId: event.sessionId,
                messageIds: saved.messageIds,
              });
            });
          case "delta":
            return changes.publish({ chatId, kind: "delta", event });
          case "questions":
            return repository
              .setQuestions(chatId, event.forms)
              .pipe(
                Effect.flatMap((changed) => (changed ? publish(chatId, "questions") : Effect.void)),
              );
          case "progress":
            return Effect.gen(function* () {
              const { message, translations } = event;
              const report = { message, translations, at: yield* DateTime.now };
              if (yield* held(leaf, repository.appendReport(chatId, report)))
                yield* publish(chatId, "chat");
            });
          case "heartbeat":
            return Effect.void;
          case "serverRequest":
            // Concurrent: the agent's tools can wait on several answers while the run goes on.
            return relay(address, event).pipe(Effect.forkChild, Effect.asVoid);
          case "finished":
            return Effect.sync(() => {
              finished = event;
            });
        }
      };
      const heard = (event: ExecutionUpdate) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => {
            heardAt = now;
            return handle(event);
          }),
        );
      type FollowError =
        | ExecutionFailed
        | SandboxUnavailable
        | ExecutionUnreachable
        | ExecutionUnknown
        | RpcClientError;
      const follow = (
        updates: Stream.Stream<ExecutionUpdate, FollowError>,
      ): Effect.Effect<void, FollowError> =>
        updates.pipe(
          Stream.runForEach(heard),
          Effect.catchTags({ RpcClientError: followAgain, ExecutionUnreachable: followAgain }),
        );
      /** The stream was cut, not necessarily the execution. */
      const followAgain = (error: RpcClientError | ExecutionUnreachable) =>
        Effect.gen(function* () {
          if ((yield* Clock.currentTimeMillis) - heardAt > REATTACH_WINDOW_MS) return yield* error;
          yield* Effect.sleep(REATTACH_PAUSE);
          return yield* follow(runner.attach(address));
        });
      // What members post meanwhile goes to the execution while it runs, and waits after. While
      // inputs wait for the next turn, it waits behind them, so the agent reads them in order.
      yield* Effect.scoped(
        Effect.gen(function* () {
          if (!isLeavingInputs) yield* Effect.forkScoped(sendPosted(leaf, chatId, address, posted));
          yield* follow(request === null ? runner.attach(address) : runner.execute(request));
        }),
      );
      if (finished === null)
        return yield* new ExecutionFailed({
          reason: "The runner ended without finishing its execution.",
        });
      // The next turn starts from the disk before this execution, on the next key.
      if (finished.outcome === "failed" && isKeyRefused) return "again" as const;
      return yield* endTurn(leaf, input, finished.outcome, { disk: finished.disk, delivered });
    }).pipe(
      Effect.catchCause((cause) =>
        // A database out of reach doesn't end the run: this claim runs out, and the next one
        // follows the execution from where it stands.
        Cause.hasInterruptsOnly(cause) || isDatabaseFailure(cause)
          ? Effect.orDie(Effect.failCause(cause))
          : Effect.gen(function* () {
              yield* Effect.logError("An agent's execution failed", { chatId: chat.id, cause });
              const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
              // Out of reach, gone from the runner, or its sandbox broke: it may have acted meanwhile.
              if (failure !== undefined && failure._tag !== "ExecutionFailed")
                return "lost" as const;
              // The last report says why, where a run shows what it is doing.
              const message =
                failure === undefined
                  ? "Failed: the run stopped unexpectedly. The server log has the details."
                  : `Failed: ${failure.reason}`;
              yield* held(
                leaf,
                repository.appendReport(chat.id, { message, at: yield* DateTime.now }),
              );
              yield* clearQuestions(chat.id);
              const ended = yield* endTurn(leaf, input, "failed");
              return ended === "again" ? ended : ({ status: "failed", message } as const);
            }),
      ),
    );

  /**
   * Starts a conversation's next turn on an input an interrupted one left queued, as posting it
   * would: under a claim of its own, since the interrupted turn's execution may still run somewhere
   * with the token of the claim that ends with it.
   */
  const startNextTurn = (leaf: Pick<LeafRun, "executionId" | "grant">, inputId: InputId) =>
    runtime
      .send({
        executionId: leaf.executionId,
        event: { type: MESSAGE, payload: { inputId } },
        // The conversation goes on with its own authority.
        sender: leaf.grant.chain,
      })
      .pipe(
        Effect.andThen(sql.afterCommit(publish(ChatId.make(leaf.executionId), "posted"))),
        Effect.catchTags({
          // The chat was deleted meanwhile.
          ProgramRefused: () => Effect.void,
          EffectRefused: Effect.die,
        }),
      );

  /**
   * A conversation whose turn lost its runner or server: the turn ends interrupted, and so do the
   * inputs it took, for its member to send again or discard.
   */
  const interruptLostTurn = (leaf: LeafRun) =>
    held(
      leaf,
      Effect.gen(function* () {
        const chatId = ChatId.make(leaf.executionId);
        yield* repository.appendReport(chatId, {
          message: INTERRUPTED_TURN,
          at: yield* DateTime.now,
        });
        yield* repository.setStatus(chatId, "interrupted", yield* nowIso);
        const [next] = yield* interruptTurnInputs(chatId);
        yield* settleMessages(chatId);
        yield* releaseExecution(chatId);
        yield* sql.afterCommit(
          publish(chatId, "chat").pipe(Effect.andThen(clearQuestions(chatId))),
        );
        if (next !== undefined) yield* startNextTurn(leaf, next.inputId);
      }),
    );

  yield* runtime.registerWorker("agent", {
    begin: (leaf, turnContext) =>
      Effect.gen(function* () {
        const chatId = ChatId.make(leaf.executionId);
        const input = decodeRunInput(leaf.input);
        const at = DateTime.formatIso(turnContext.now);
        const origin = originOf(chatId, input);
        yield* repository.insert({
          id: chatId,
          agentId: leaf.version.programId,
          title: input.title,
          at,
        });
        yield* repository.origins.insert(origin);
        if (input.message !== null) {
          yield* attachments.bindToChat(chatId, input.message.attachments, input.uploader);
          yield* repository.addInput(chatId, {
            inputId: InputId.make(yield* random.uuidV4()),
            payload: input.message,
            at,
          });
          yield* repository.markRunning(chatId, at);
          if (input.title === null)
            yield* repository.setTitleIfUntitled(
              chatId,
              titleFromText(
                replaceComposerContextReferences(input.message.text, () => ""),
                input.message.attachments,
              ),
            );
          yield* sql.afterCommit(publish(chatId, "posted"));
        }
        return input.queue === null
          ? {}
          : { queue: { name: input.queue.name, limit: input.queue.maxRuns } };
      }).pipe(Effect.orDie),

    run: (leaf) => {
      const chatId = ChatId.make(leaf.executionId);
      const input = decodeRunInput(leaf.input);
      return Effect.gen(function* (): Effect.fn.Return<LeafOutcome> {
        const posted = yield* Queue.dropping<void>(1);
        local.set(chatId, posted);
        // An earlier claim's execution may still run on the runner, or have ended unseen; none when
        // that claim was lost before it started one.
        let followedExecutionId = leaf.isResumed
          ? yield* repository.runnerExecutionId(chatId)
          : null;
        while (true) {
          const chat = yield* repository.get(chatId);
          if (chat?.status !== "running") return { type: "idle" };
          const ended = yield* turn(chat, leaf, input, posted, followedExecutionId);
          followedExecutionId = null;
          if (ended === "again") continue;
          if (ended === "lost") {
            // A run's tools may have acted: someone with authority over it reconciles it.
            if (!isConversation(input)) return { type: "lost" };
            yield* interruptLostTurn(leaf);
            return { type: "idle" };
          }
          if (isConversation(input)) return { type: "idle" };
          return ended.status === null
            ? { type: "done", output: yield* outputOf(chatId) }
            : { type: "failed", message: ended.message };
        }
      }).pipe(
        Effect.onInterrupt(() => clearQuestions(chatId)),
        Effect.ensuring(Effect.sync(() => local.delete(chatId))),
      );
    },

    deliver: (leaf, event, turnContext) =>
      Effect.gen(function* () {
        const chatId = ChatId.make(leaf.executionId);
        const at = DateTime.formatIso(turnContext.now);
        if (event.type === MESSAGE) {
          yield* repository.markRunning(chatId, at);
          // A turn running here takes it at once; otherwise the next turn does.
          yield* sql.afterCommit(
            Effect.sync(() => {
              const posted = local.get(chatId);
              if (posted !== undefined) Queue.offerUnsafe(posted, undefined);
            }),
          );
          return "work" as const;
        }
        if (event.type === INTERRUPT && isConversation(decodeRunInput(leaf.input))) {
          if (!(yield* repository.setStatus(chatId, "interrupted", at))) return "none" as const;
          yield* sql.afterCommit(publish(chatId, "chat"));
          const [next] = yield* interruptTurnInputs(chatId);
          yield* settleMessages(chatId);
          yield* releaseExecution(chatId);
          // After the commit: withdrawing the claim takes back the work any event before it brought.
          if (next !== undefined) yield* sql.afterCommit(startNextTurn(leaf, next.inputId));
          return "withdraw" as const;
        }
        return "none" as const;
      }).pipe(Effect.orDie),

    uncertain: (leaf, isUncertain) =>
      Effect.gen(function* () {
        const chatId = ChatId.make(leaf.executionId);
        const at = yield* DateTime.now;
        if (isUncertain) {
          yield* repository.appendReport(chatId, { message: UNCERTAIN_RUN, at });
          yield* repository.setStatus(chatId, "uncertain", DateTime.formatIso(at));
        } else yield* repository.markRunning(chatId, DateTime.formatIso(at));
        yield* sql.afterCommit(publish(chatId, "chat"));
      }).pipe(Effect.orDie),

    settle: (leaf, status) =>
      Effect.gen(function* () {
        const chatId = ChatId.make(leaf.executionId);
        yield* releaseExecution(chatId);
        const ended = status === "done" ? null : status === "failed" ? "failed" : "interrupted";
        if (!(yield* repository.setStatus(chatId, ended, yield* nowIso))) return;
        yield* settleMessages(chatId);
        yield* sql.afterCommit(
          publish(chatId, "chat").pipe(Effect.andThen(clearQuestions(chatId))),
        );
      }),
  });

  return { filesOf };
});
