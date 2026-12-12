import type { AttachmentId } from "@t45/contracts/models/Attachment";
import type { Agent } from "@t45/contracts/models/Agent";
import { CurrentActor } from "@t45/contracts/auth/Authorization";
import {
  type Chat,
  type ChatId,
  type ChatStatus,
  type Input,
  InputId,
  titleOf,
} from "@t45/contracts/models/Chat";
import { InputMetadata } from "@t45/contracts/resources/Chats";
import type { SessionMessage } from "@opencode/schema/session-message";
import {
  REPORTING_CAPABILITY_ID,
  RUN_REPORTING_CAPABILITY_ID,
} from "@t45/contracts/resources/AgentTools";
import type { ChatOrigin, AutomationOrigin } from "@t45/contracts/models/ChatOrigin";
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
import * as FiberMap from "effect/FiberMap";
import * as Fiber from "effect/Fiber";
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
import { makeAuthority } from "../auth/Authority.ts";
import { makeAccess as makeProjectAccess } from "../workflows/ProjectAssistant.ts";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { apiKeys, refuseKey } from "../agents/ApiKeys.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { SkillRepository } from "../agents/SkillRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { OwnApi } from "../runner/OwnApi.ts";
import { RunnerService } from "../runner/RunnerService.ts";
import { makeWorker } from "../persistence/PendingWork.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import { ChatDisks } from "./ChatDisks.ts";
import { ChatEvents } from "./ChatEvents.ts";
import { inputMessageId, rootSessionId } from "./ChatIds.ts";
import { ChatRepository } from "./ChatRepository.ts";
import type { Execution } from "./ExecutionRepository.ts";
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

/** A run whose caller asked for a machine-readable result. */
const requiresResult = (origin: ChatOrigin | null): origin is AutomationOrigin =>
  origin?.kind === "automation" &&
  origin.trigger.type !== "step" &&
  !origin.trigger.hasNextPhase &&
  (origin.trigger.type === "agent" ||
    origin.trigger.type === "webhook" ||
    origin.trigger.executionId !== undefined);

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
  const authority = yield* makeAuthority;
  const projects = yield* makeProjectAccess;
  const automations = yield* AutomationRepository;
  const collectionRecords = yield* CollectionRecordRepository;
  const skills = yield* SkillRepository;
  const capabilities = yield* CapabilityRepository;
  const attachments = yield* AttachmentRepository;
  const tickets = yield* TicketRepository;
  const workflows = yield* WorkflowRepository;
  const scope = yield* Effect.scope;
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const running = yield* FiberMap.make<ChatId>();
  const tokens = new Map<string, Execution>();
  const jobs = repository.executions;
  const dispatcher = yield* makeWorker;
  const receiver = yield* makeWorker;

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
      const sessions = Map.groupBy(settled, ({ sessionId }) => sessionId);
      yield* sql.afterCommit(
        Effect.forEach(sessions, ([sessionId, messages]) =>
          changes.publish({
            kind: "messages",
            chatId,
            sessionId,
            messageIds: messages.map(({ messageId }) => messageId),
          }),
        ),
      );
    });

  /**
   * Whether a run that ends well still owes the result its input asked for and was not
   * reminded yet. Benchmark attempts are not asked again.
   */
  const owesResult = (chatId: ChatId) =>
    Effect.gen(function* () {
      if (executionModel !== undefined) return false;
      const origin = yield* repository.origins.get(chatId);
      if (!requiresResult(origin)) return false;
      const automation = yield* automations.get(origin.trigger.automationId);
      return (
        automation?.resultSchema !== undefined &&
        (yield* repository.origins.returned(chatId)) === undefined &&
        (yield* repository.input(chatId, RESULT_REMINDER_ID)) === null
      );
    });

  const finish = Effect.fnUntraced(function* (
    chatId: ChatId,
    status: Exclude<ChatStatus, "running"> | null,
  ) {
    if (!(yield* jobs.finish(chatId, status, yield* nowIso))) return false;
    yield* sql.afterCommit(clearQuestions(chatId).pipe(Effect.andThen(receiver.wake)));
    return true;
  });

  /** Stop the whole delegation in one transaction. Capture the old fibers before releasing the
   * chats, but never wait here for a runner that can itself be asking us to stop. */
  const stop = Effect.fnUntraced(function* (chatId: ChatId): Effect.fn.Return<boolean> {
    if (!(yield* finish(chatId, "interrupted"))) return false;
    yield* settleMessages(chatId);
    const current = yield* FiberMap.get(running, chatId);
    yield* sql.afterCommit(
      Option.isSome(current)
        ? Effect.forkIn(Fiber.interrupt(current.value), scope).pipe(Effect.asVoid)
        : dispatcher.wake,
    );
    for (const child of yield* repository.origins.listRunningChildren(chatId)) yield* stop(child);
    return true;
  });

  /** Commits the outcome with a delivery to its parent, releasing the chat before delivery. */
  const end = (
    job: Execution,
    resolve: Effect.Effect<{
      readonly outcome: "failed" | null;
      readonly disk?: Uint8Array;
      readonly report?: string;
    }>,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const { chatId } = job;
          if (
            (yield* repository.getForUpdate(chatId))?.status !== "running" ||
            !(yield* jobs.isCurrent(job))
          )
            return;
          const { outcome, disk, report } = yield* resolve;
          if (report !== undefined)
            yield* repository.appendReport(chatId, { message: report, at: yield* DateTime.now });
          yield* settleMessages(chatId);
          if (disk !== undefined) {
            // SQL rollback cannot undo this replacement; a failed commit can leave the disk ahead of the rows.
            yield* disks.save(chatId, disk);
            yield* repository.commit(chatId);
            if (outcome === null && (yield* repository.pendingInputs(chatId)).length > 0)
              return yield* jobs.resume(job);
          }
          if (outcome === null && (yield* owesResult(chatId))) {
            // Asked once more, and only once: models end a run without their result now and then.
            yield* repository.addInput(chatId, {
              inputId: RESULT_REMINDER_ID,
              payload: { text: RESULT_REMINDER, attachments: [] },
              at: yield* nowIso,
            });
            yield* sql.afterCommit(publish(chatId, "inputs"));
            return yield* jobs.resume(job);
          }
          yield* finish(chatId, outcome);
        }),
      )
      .pipe(Effect.orDie);

  /**
   * Only a committed result can reconcile an interrupted dispatch. Never replay a runner
   * whose tools may have taken effect. Queued work has not reached a runner and can start.
   */
  for (const job of yield* jobs.dispatched) {
    const { chatId } = job;
    yield* end(
      job,
      Effect.gen(function* () {
        if (
          requiresResult(yield* repository.origins.get(chatId)) &&
          (yield* repository.origins.returned(chatId)) !== undefined &&
          (yield* repository.pendingInputs(chatId)).length === 0
        )
          return { outcome: null };
        for (const child of yield* repository.origins.listRunningChildren(chatId))
          yield* stop(child);
        return {
          outcome: "failed" as const,
          report: "The server restarted during the run. Check its effects before running it again.",
        };
      }),
    );
  }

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
      // A queue can outlive a delegation. Check before giving the runner its files and prompt.
      const origin = yield* repository.origins.get(chat.id);
      const caller = yield* authority.execution(chat.id, chat.agentId);
      const agent = yield* agents.get(chat.agentId);
      if (!caller || !agent)
        return yield* new ExecutionFailed({
          reason: "This execution no longer has permission to run.",
        });
      if (origin?.kind === "automation" && origin.trigger.type === "step") {
        const { ticketId, stepId } = origin.trigger;
        const accessible = yield* projects
          .seesStep(agent.id, ticketId, stepId)
          .pipe(Effect.provideService(CurrentActor, caller));
        if (!accessible)
          return yield* new ExecutionFailed({
            reason: "This execution no longer has access to the step.",
          });
        if (executionModel === undefined)
          yield* repository.origins.recordPosition(chat.id, ticketId);
      }
      const { model, key } =
        executionModel !== undefined
          ? {
              model: executionModel.model,
              key: { secret: executionModel.key, name: null },
            }
          : yield* runKeyFor(agent);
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

  /**
   * Run again only when a provider refused the run's key, on the next key or model: otherwise chat
   * output may already have caused workflow or external tool effects.
   */
  const execute = (job: Execution, token: string) =>
    Effect.gen(function* () {
      const { chatId } = job;
      const chat = yield* repository.get(chatId);
      if (chat?.status !== "running" || !(yield* jobs.isCurrent(job))) return;
      const { request, keyName } = yield* requestOf(chat, token);
      if (!(yield* jobs.isCurrent(job))) return;
      let isKeyRefused = false;
      let usedTools = false;
      let isFinished = false;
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
              // A resumed session sends old messages too. A refused key is safe to replace
              // only before this execution may have made any tool calls.
              for (const message of event.messages) {
                if (message.type !== "assistant" || !saved.messageIds.includes(message.id))
                  continue;
                if (message.content.some((part) => part.type === "tool")) usedTools = true;
                const error = message.error;
                if (keyName !== null && error && isKeyRefusal(error) && !isKeyRefused) {
                  isKeyRefused = true;
                  yield* refuseKey(collectionRecords, keyName, `${error.status} ${error.message}`);
                }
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
            usedTools = true;
            // Concurrent: the agent's tools can wait on several answers while the run goes on.
            return relay(request.rootId, event).pipe(Effect.forkChild, Effect.asVoid);
          case "finished":
            isFinished = true;
            if (event.outcome === "failed" && isKeyRefused && !usedTools) return jobs.resume(job);
            return end(job, Effect.succeed(event));
        }
      };
      yield* runner.execute(request).pipe(Stream.runForEach(handle));
      if (!isFinished)
        return yield* new ExecutionFailed({
          reason: "The runner ended without finishing its execution.",
        });
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.gen(function* () {
            yield* Effect.logError("A chat's execution failed; it waits for its next input", {
              chatId: job.chatId,
              cause,
            });
            // The last report says why, where a run shows what it is doing.
            const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
            const report =
              failure?._tag === "ExecutionFailed"
                ? `Failed: ${failure.reason}`
                : failure?._tag === "RpcClientError"
                  ? `${RUNNER_LOST_REPORT} ${failure.message}`
                  : "Failed: the run stopped unexpectedly. The server log has the details.";
            yield* end(job, Effect.succeed({ outcome: "failed", report }));
          }),
      ),
    );

  /** A queue wait consumes no fiber. Only admitted executions own runner streams and tool tokens. */
  const dispatch = Effect.gen(function* () {
    for (;;) {
      const job = yield* jobs.admit([...tokens.values()].map(({ chatId }) => chatId));
      if (job === null) return;
      const { chatId } = job;
      if (job.isWaiting || job.wasWaiting) {
        const message = job.isWaiting
          ? `Waiting in the queue "${job.queue}", which runs ${job.maxRuns} at a time.`
          : "Started: its turn in the queue came.";
        if (yield* repository.appendReport(chatId, { message, at: yield* DateTime.now }))
          yield* publish(chatId, "chat");
        if (job.isWaiting) continue;
      }
      const token = yield* random.uuidV4();
      tokens.set(token, job);
      yield* FiberMap.run(
        running,
        chatId,
        execute(job, token).pipe(
          Effect.ensuring(clearQuestions(chatId)),
          Effect.ensuring(
            Effect.sync(() => tokens.delete(token)).pipe(Effect.andThen(dispatcher.wake)),
          ),
        ),
      );
    }
  });

  const deliver = (chatId: ChatId, posted?: Posted) =>
    Effect.gen(function* () {
      yield* restarts.whileRunning;
      yield* dispatcher.wake;
      if (posted === undefined || !(yield* FiberMap.has(running, chatId))) return;
      yield* filesOf(posted.payload.attachments.map((file) => file.id)).pipe(
        Effect.flatMap((files) =>
          runner.send({ rootId: rootSessionId(chatId), message: messageOf(chatId, posted), files }),
        ),
        Effect.catchTags({
          RpcClientError: (error) =>
            Effect.logWarning("Sending a chat's message failed", { chatId, error }),
        }),
      );
    });

  const receive = (handler: (chatId: ChatId) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      for (const event of yield* jobs.pending) {
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (!(yield* jobs.receive(event))) return;
              yield* handler(event.chatId);
              yield* sql.afterCommit(publish(event.chatId, "chat"));
            }),
          )
          .pipe(
            Effect.orDie,
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logError("A chat outcome is still pending", { chatId: event.chatId, cause }),
            ),
          );
      }
    });

  return {
    deliver,
    requestStop: (chatId: ChatId) => sql.withTransaction(stop(chatId)).pipe(Effect.orDie),
    filesOf,
    onEnd: Effect.fnUntraced(function* (handler: (chatId: ChatId) => Effect.Effect<void>) {
      yield* receiver.start(receive(handler));
      yield* dispatcher.start(dispatch);
    }),
    chatForToken: Effect.fnUntraced(function* (token: string) {
      const job = tokens.get(token);
      return job !== undefined && (yield* jobs.isCurrent(job)) ? job.chatId : null;
    }),
    awaitStop: (chatId: ChatId) => FiberMap.remove(running, chatId),
  };
});
