import type { AttachmentId } from "@t45/contracts/models/Attachment";
import type { Agent } from "@t45/contracts/models/Agent";
import { type Chat, type ChatId, type Input, InputId, titleOf } from "@t45/contracts/models/Chat";
import { InputMetadata } from "@t45/contracts/resources/Chats";
import type { SessionMessage } from "@opencode/schema/session-message";
import {
  REPORTING_CAPABILITY_ID,
  RUN_REPORTING_CAPABILITY_ID,
} from "@t45/contracts/resources/AgentTools";
import type { ChatOrigin } from "@t45/contracts/models/ChatOrigin";
import { findStep, stepInTicket } from "@t45/contracts/models/Workflow";
import { isKeyRefusal, runModel } from "@t45/contracts/models/Provider";
import {
  ExecutionFailed,
  type ExecutionRequest,
  type ExecutionUpdate,
} from "@t45/contracts/resources/Runner";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { apiKeys, refuseKey } from "../agents/ApiKeys.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { SkillRepository } from "../agents/SkillRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { OwnApi } from "../runner/OwnApi.ts";
import { RunnerService } from "../runner/RunnerService.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import { ChatDisks } from "./ChatDisks.ts";
import { ChatEvents } from "./ChatEvents.ts";
import { inputMessageId, rootSessionId } from "./ChatIds.ts";
import { ChatRepository } from "./ChatRepository.ts";
import * as PromptService from "./PromptService.ts";
import { Restarts } from "./Restarts.ts";
import * as ServerConfig from "../config.ts";

const encodeInputMetadata = Schema.encodeSync(InputMetadata);

export type Posted = Pick<Input, "inputId" | "payload">;

const messageOf = (chatId: ChatId, { inputId, payload }: Posted) => ({
  id: inputMessageId(chatId, inputId),
  text: PromptService.format(payload),
  metadata: encodeInputMetadata({ t45: payload }),
});

const decodeInputMetadata = Schema.decodeUnknownOption(InputMetadata);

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

/** The report of an execution the runner dropped, being unreachable or stopping: no fault of the run. */
export const RUNNER_LOST_REPORT = "Failed: the runner stopped before the run finished.";

/** The only one running a chat's executions; a stop asks it to end the current one. */
interface Owner {
  stop: Deferred.Deferred<void>;
  readonly token: string;
}

/**
 * One execution at a time per chat while it is owed one. It starts from the agent's current setup,
 * the disk the last finished execution left, and inputs missing from that disk. Stored messages
 * and sessions are retained when execution stops or fails.
 */
export interface ExecutionModel {
  readonly model: string;
  readonly key: Redacted.Redacted<string>;
}

const RESULT_REMINDER_ID = InputId.make("result-reminder");
const RESULT_REMINDER =
  "You ended your run without calling run_return_result. Call it now, once, with your result as your input asked, then end.";

export const make = Effect.fnUntraced(function* (executionModel?: ExecutionModel) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const serverUrl = yield* ServerConfig.serverUrl;
  const isServerUrlReachable = yield* ServerConfig.isServerUrlReachable;
  const ownApi = yield* OwnApi;
  const restarts = yield* Restarts;
  const disks = yield* ChatDisks;
  const toolInstance = yield* ServerConfig.toolInstance;
  const repository = yield* ChatRepository;
  const changes = yield* ChatEvents;
  const runner = yield* RunnerService;
  const agents = yield* AgentRepository;
  const automations = yield* AutomationRepository;
  const collectionRecords = yield* CollectionRecordRepository;
  const skills = yield* SkillRepository;
  const capabilities = yield* CapabilityRepository;
  const attachments = yield* AttachmentRepository;
  const tickets = yield* TicketRepository;
  const workflows = yield* WorkflowRepository;
  const scope = yield* Effect.scope;
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const endHandler = yield* Deferred.make<(chatId: ChatId) => Effect.Effect<void>>();
  const owners = new Map<ChatId, Owner>();

  const publish = (chatId: ChatId, kind: "chat" | "sessions" | "inputs" | "questions") =>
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
   * Whether a run that ends well still owes the result its input asked for (only agents' and
   * webhooks' runs are told the schema) and was not reminded yet. Benchmark attempts are not.
   */
  const owesResult = (chatId: ChatId) =>
    Effect.gen(function* () {
      if (executionModel !== undefined) return false;
      const origin = yield* repository.origins.get(chatId);
      if (origin?.kind !== "automation") return false;
      if (origin.trigger.type !== "agent" && origin.trigger.type !== "webhook") return false;
      const automation = yield* automations.get(origin.trigger.automationId);
      return (
        automation?.resultSchema !== undefined &&
        (yield* repository.origins.result(chatId)) === null &&
        (yield* repository.input(chatId, RESULT_REMINDER_ID)) === null
      );
    });

  /** Commits what a finished execution wrote; the chat stays owed while an input is pending. */
  const end = (
    chatId: ChatId,
    onEnd: (chatId: ChatId) => Effect.Effect<void>,
    status: "failed" | null,
    disk?: Uint8Array,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          if ((yield* repository.get(chatId))?.status !== "running") return;
          yield* settleMessages(chatId);
          if (disk !== undefined) {
            // SQL rollback cannot undo this replacement; a failed commit can leave the disk ahead of the rows.
            yield* disks.save(chatId, disk);
            yield* repository.commit(chatId);
            if ((yield* repository.pendingInputs(chatId)).length > 0) return;
          }
          if (status === null && (yield* owesResult(chatId))) {
            // Asked once more, and only once: models end a run without their result now and then.
            yield* repository.addInput(chatId, {
              inputId: RESULT_REMINDER_ID,
              payload: { text: RESULT_REMINDER, attachments: [] },
              at: yield* nowIso,
            });
            yield* sql.afterCommit(publish(chatId, "inputs"));
            return;
          }
          yield* repository.setStatus(chatId, status, yield* nowIso);
          yield* onEnd(chatId);
          yield* sql.afterCommit(publish(chatId, "chat"));
        }),
      )
      .pipe(Effect.orDie);

  /** What a summarizer is told a run is for: its step as people read it, or its chat's title. */
  const summarizerGoalOf = Effect.fnUntraced(function* (chat: Chat, origin: ChatOrigin | null) {
    const stepId =
      origin?.kind === "automation" && origin.trigger.type === "step"
        ? origin.trigger.stepId
        : null;
    const ticket = stepId === null ? null : yield* tickets.getByStepId(stepId);
    const step = ticket === null ? null : stepInTicket(ticket, stepId);
    const version =
      ticket === null ? null : yield* workflows.versions.get(ticket.workflowVersionId);
    const definition =
      step === null || version === null ? null : findStep(version.steps, step.stepDefinitionId);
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
  const runKeyFor = Effect.fnUntraced(function* (agent: Agent) {
    const chosen = runModel(
      [agent.model, agent.fallbackModel, agent.lastResortModel],
      yield* apiKeys(collectionRecords),
    );
    if (chosen === null)
      return yield* new ExecutionFailed({
        reason: `No key in the API keys collection works for ${agent.name}'s models: add one, or clear a key's refusal.`,
      });
    return { model: chosen.model, key: yield* Random.choice(chosen.keys) };
  });

  const requestOf = (chat: Chat, token: string) =>
    Effect.gen(function* () {
      const agent = (yield* agents.get(chat.agentId))!;
      const { model, key } =
        executionModel !== undefined
          ? {
              model: executionModel.model,
              key: { secret: executionModel.key, name: null },
            }
          : yield* runKeyFor(agent);
      const origin = yield* repository.origins.get(chat.id);
      const inputs = yield* repository.executionInputs(chat.id);
      const messages = inputs.map((input) => messageOf(chat.id, input));
      const disk = yield* disks.read(chat.id);
      // An empty disk: the runner keeps nothing between executions, so this one starts a new
      // session whose first message carries the conversation so far.
      const isFresh = disk !== null && disk.length === 0;
      const earlier = isFresh
        ? conversationOf(yield* repository.transcript(chat.id), rootSessionId(chat.id))
        : [];
      const selected = [...(yield* capabilities.listForAgent(agent.id))];
      // A summarizer reports for the agent, so the agent gets no reporting of its own.
      const supplied = agent.hasSummarizer
        ? [RUN_REPORTING_CAPABILITY_ID]
        : [REPORTING_CAPABILITY_ID, RUN_REPORTING_CAPABILITY_ID];
      for (const id of supplied) {
        const capability = yield* capabilities.get(id);
        if (capability !== null && !selected.some((each) => each.id === capability.id))
          selected.push(capability);
      }
      const context: Record<string, string> = {
        serverUrl,
        instanceId: toolInstance,
        stepId:
          origin?.kind === "automation" && origin.trigger.type === "step"
            ? origin.trigger.stepId
            : origin?.kind === "conversation"
              ? (origin.stepId ?? "")
              : "",
        projectId: origin?.kind === "conversation" ? (origin.projectId ?? "") : "",
      };
      const request = {
        agent: {
          ...Struct.pick(agent, ["instructions", "permissions", "files", "isContainerless"]),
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
          skills: (yield* skills.listForAgent(agent.id)).map((skill) =>
            Struct.pick(skill, ["name", "description", "content", "files"]),
          ),
        },
        serverUrl,
        isServerUrlReachable,
        context,
        toolToken: Redacted.make(token),
        providerKey: key.secret,
        rootId: rootSessionId(chat.id),
        title: titleOf(chat),
        summarizerGoal: agent.hasSummarizer ? yield* summarizerGoalOf(chat, origin) : null,
        allowQuestions: origin?.kind === "conversation",
        disk: isFresh ? null : disk,
        files: yield* filesOf(
          inputs.flatMap((input) => input.payload.attachments.map((file) => file.id)),
        ),
        messages: messages.map((message, index) =>
          index === 0 && earlier.length > 0
            ? {
                ...message,
                text: `The conversation so far, which this session doesn't have:\n\n${earlier.join("\n\n")}\n\n---\n\n${message.text}`,
              }
            : message,
        ),
      } satisfies ExecutionRequest;
      return { request, keyName: key.name };
    });

  /**
   * Sends a request the agent made to this server, for a runner whose sandboxes can't reach it, and
   * returns the answer to the runner. Only the API is reachable, as it is from the agent's tools.
   */
  const relay = (
    rootId: ExecutionRequest["rootId"],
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
        Effect.logWarning("Relaying an agent's request failed", { rootId, error }).pipe(
          Effect.as({ status: 502, headers: {}, body: new Uint8Array() }),
        ),
      ),
      Effect.flatMap((response) =>
        runner.respond({ rootId, requestId: event.requestId, ...response }),
      ),
      Effect.catchTags({
        RpcClientError: (error) =>
          Effect.logWarning("Answering an agent's request failed", { rootId, error }),
      }),
    );

  /** Atomic with posts: one that commits after this finds no owner and starts one. */
  const owed = (chatId: ChatId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const chat = yield* repository.get(chatId);
          if (chat?.status === "running") return chat;
          owners.delete(chatId);
          return null;
        }),
      )
      .pipe(Effect.orDie);

  /**
   * Run again only when a provider refused the run's key, on the next key or model: otherwise chat
   * output may already have caused workflow or external tool effects.
   */
  const execute = (chat: Chat, token: string, onEnd: (chatId: ChatId) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      const chatId = chat.id;
      yield* clearQuestions(chatId);
      const { request, keyName } = yield* requestOf(chat, token);
      let isKeyRefused = false;
      const handle = (event: ExecutionUpdate): Effect.Effect<void> => {
        switch (event._tag) {
          case "sessions":
            return Effect.gen(function* () {
              let changed = false;
              for (const info of event.sessions) {
                const parentSessionId = info.id === request.rootId ? null : (info.parentID ?? null);
                changed =
                  (yield* repository.putSession(chatId, {
                    sessionId: info.id,
                    parentSessionId,
                    info,
                  })) || changed;
              }
              if (changed) yield* publish(chatId, "sessions");
            });
          case "messages":
            return Effect.gen(function* () {
              const saved = yield* repository.saveMessages(chatId, event.sessionId, event.messages);
              // The run starts again on another key or model, skipping a key its provider refused.
              // Only new messages: a resumed session reads its old ones again.
              const refusal = event.messages.find(
                (message) =>
                  saved.messageIds.includes(message.id) &&
                  message.type === "assistant" &&
                  message.error !== undefined &&
                  isKeyRefusal(message.error),
              );
              if (
                keyName !== null &&
                refusal?.type === "assistant" &&
                refusal.error !== undefined
              ) {
                isKeyRefused = true;
                const { status, message } = refusal.error;
                yield* refuseKey(
                  collectionRecords,
                  keyName,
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
              if (yield* repository.appendReport(chatId, report)) yield* publish(chatId, "chat");
            });
          case "heartbeat":
            return Effect.void;
          case "serverRequest":
            // Concurrent: the agent's tools can wait on several answers while the run goes on.
            return relay(request.rootId, event).pipe(Effect.forkChild, Effect.asVoid);
          case "finished":
            // Its owner runs the chat again, from the disk before this execution.
            if (event.outcome === "failed" && isKeyRefused) return Effect.void;
            return end(chatId, onEnd, event.outcome, event.disk);
        }
      };
      yield* runner.execute(request).pipe(Stream.runForEach(handle));
      if (executionModel !== undefined && (yield* repository.get(chatId))?.status === "running")
        return yield* new ExecutionFailed({
          reason: "The runner ended without finishing its execution.",
        });
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.gen(function* () {
            yield* Effect.logError("A chat's execution failed; it waits for its next input", {
              chatId: chat.id,
              cause,
            });
            // The last report says why, where a run shows what it is doing.
            const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
            yield* repository.appendReport(chat.id, {
              message:
                failure?._tag === "ExecutionFailed"
                  ? `Failed: ${failure.reason}`
                  : failure?._tag === "RpcClientError"
                    ? `${RUNNER_LOST_REPORT} ${failure.message}`
                    : "Failed: the run stopped unexpectedly. The server log has the details.",
              at: yield* DateTime.now,
            });
            yield* clearQuestions(chat.id);
            yield* end(chat.id, onEnd, "failed");
          }),
      ),
    );

  /** The runs going in each run queue, and the signal its waiting runs get when one ends. */
  const queues = new Map<string, { running: number; ended: Deferred.Deferred<void> }>();

  /**
   * Runs a chat's execution once its automation's run queue has room, reporting that it waits;
   * each run waits until fewer than its own automation's `maxRuns` runs of the queue run.
   * its place frees when the execution ends, fails or is stopped. In memory: a server start runs
   * the owed chats again, so they queue again.
   */
  const inRunQueue = <A, E, R>(chat: Chat, execution: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const origin = yield* repository.origins.get(chat.id);
      const runQueue =
        origin?.kind === "automation"
          ? (yield* automations.get(origin.trigger.automationId))?.runQueue
          : undefined;
      if (runQueue === undefined) return yield* execution;
      const queue = queues.get(runQueue.name) ?? {
        running: 0,
        ended: Deferred.makeUnsafe<void>(),
      };
      queues.set(runQueue.name, queue);
      const waits = queue.running >= runQueue.maxRuns;
      if (waits) {
        const report = {
          message: `Waiting in the queue "${runQueue.name}", which runs ${runQueue.maxRuns} at a time.`,
          at: yield* DateTime.now,
        };
        if (yield* repository.appendReport(chat.id, report)) yield* publish(chat.id, "chat");
      }
      // Only the wait can be interrupted: a place taken is always given back.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          while (queue.running >= runQueue.maxRuns) yield* restore(Deferred.await(queue.ended));
          queue.running += 1;
          const started = Effect.gen(function* () {
            if (!waits) return;
            const report = {
              message: "Started: its turn in the queue came.",
              at: yield* DateTime.now,
            };
            if (yield* repository.appendReport(chat.id, report)) yield* publish(chat.id, "chat");
          });
          return yield* restore(Effect.andThen(started, execution)).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                queue.running -= 1;
                const ended = queue.ended;
                queue.ended = Deferred.makeUnsafe<void>();
                return Deferred.succeed(ended, undefined);
              }),
            ),
          );
        }),
      );
    });

  /** A stop ends the current execution and clears its transient questions. */
  const own = (chatId: ChatId, owner: Owner) =>
    Effect.gen(function* () {
      const onEnd = yield* Deferred.await(endHandler);
      while (true) {
        const chat = yield* owed(chatId);
        if (chat === null) return;
        const stopped = yield* inRunQueue(chat, execute(chat, owner.token, onEnd)).pipe(
          Effect.as(false),
          Effect.raceFirst(Deferred.await(owner.stop).pipe(Effect.as(true))),
        );
        if (stopped) {
          yield* clearQuestions(chatId);
          owner.stop = yield* Deferred.make<void>();
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (owners.get(chatId) === owner) owners.delete(chatId);
        }),
      ),
    );

  /** Starts the chat's owner unless it has one, which gets the input just posted. */
  const deliver = (chatId: ChatId, posted?: Posted): Effect.Effect<void> =>
    Effect.gen(function* () {
      const token = yield* random.uuidV4();
      if (!owners.has(chatId)) {
        const owner: Owner = { stop: Deferred.makeUnsafe<void>(), token };
        owners.set(chatId, owner);
        yield* restarts.whileRunning;
        return yield* Effect.forkIn(own(chatId, owner), scope).pipe(Effect.asVoid);
      }
      if (posted === undefined) return;
      return yield* filesOf(posted.payload.attachments.map((file) => file.id)).pipe(
        Effect.flatMap((files) =>
          runner.send({ rootId: rootSessionId(chatId), message: messageOf(chatId, posted), files }),
        ),
        Effect.catchTags({
          RpcClientError: (error) =>
            Effect.logWarning("Sending a chat's message failed", { chatId, error }),
        }),
      );
    });

  return {
    deliver,
    settleMessages,
    filesOf,
    onEnd: (handler: (chatId: ChatId) => Effect.Effect<void>) =>
      Deferred.succeed(endHandler, handler),
    /** Hands a run that ended with no owner to the end handler, once one is set. */
    ended: (chatId: ChatId) =>
      Deferred.await(endHandler).pipe(
        Effect.flatMap((onEnd) => onEnd(chatId)),
        Effect.forkIn(scope),
        Effect.asVoid,
      ),
    chatForToken: (token: string) =>
      [...owners].find(([, owner]) => owner.token === token)?.[0] ?? null,
    /** The owner runs again only for an input posted since. */
    stop: (chatId: ChatId) =>
      Effect.suspend(() => {
        const owner = owners.get(chatId);
        return owner === undefined ? Effect.void : Deferred.succeed(owner.stop, undefined);
      }).pipe(Effect.asVoid),
  };
});
