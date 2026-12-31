/**
 * What the turns of members' conversations, of automations' runs and of statecharts' steps share:
 * the request that their agent gets, and what T45 keeps of what it streams.
 */
import type { Agent } from "@t45/contracts/models/Agent";
import { attachmentFile, type AttachmentId } from "@t45/contracts/models/Attachment";
import { type Chat, type ChatId, type Input, InputId, titleOf } from "@t45/contracts/models/Chat";
import type { ChatOrigin } from "@t45/contracts/models/ChatOrigin";
import { isKeyRefusal, runModel } from "@t45/contracts/models/Provider";
import { findStep, stepInTicket } from "@t45/contracts/models/Workflow";
import {
  PLAYWRIGHT_CLI_CAPABILITY_ID,
  REPORTING_CAPABILITY_ID,
  RUN_REPORTING_CAPABILITY_ID,
} from "@t45/contracts/resources/AgentTools";
import { InputMetadata } from "@t45/contracts/resources/Chats";
import {
  ExecutionFailed,
  type ExecutionRequest,
  type ExecutionUpdate,
} from "@t45/contracts/resources/Runner";
import { RUNNER_LOST } from "@t45/charts/automation-run";
import type { AgentSetup } from "@t45/charts/definition";
import type { SessionMessage } from "@opencode/schema/session-message";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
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
import { apiKeys, refuseKey } from "../agents/ApiKeys.ts";
import { SkillRepository } from "../agents/SkillRepository.ts";
import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import * as ServerConfig from "../config.ts";
import { OwnApi } from "../runner/OwnApi.ts";
import { RunnerService } from "../runner/RunnerService.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import { ChatDisks } from "./ChatDisks.ts";
import { ChatEvents } from "./ChatEvents.ts";
import { inputMessageId, rootSessionId } from "./ChatIds.ts";
import { ChatRepository } from "./ChatRepository.ts";
import * as PromptService from "./PromptService.ts";

const encodeInputMetadata = Schema.encodeSync(InputMetadata);

export type Posted = Pick<Input, "inputId" | "payload">;

export const messageOf = (chatId: ChatId, { inputId, payload }: Posted) => ({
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

/** The report of a turn the runner dropped, being unreachable or stopping: no fault of its agent. */
export const RUNNER_LOST_REPORT = `Failed: ${RUNNER_LOST}`;
/** Why a run failed that a new build stopped. */
export const UPDATED = "T45 was updated during the run. Run it again.";

const RESULT_REMINDER_ID = InputId.make("result-reminder");
const RESULT_REMINDER =
  "You ended your run without calling run_return_result. Call it now, once, with your result as your input asked, then end.";

/** The step of a ticket that the chat's agent has tools for. */
const stepIdOf = (origin: ChatOrigin) => {
  switch (origin.kind) {
    case "conversation":
      return origin.stepId;
    case "automation":
      return origin.trigger.type === "step" ? origin.trigger.stepId : null;
    case "program":
      return origin.step?.stepId ?? null;
  }
};

type Turn = {
  readonly chatId: ChatId;
  /** The key's name in the API keys collection; null for a key that isn't from there. */
  readonly keyName: string | null;
};

export const make = Effect.gen(function* () {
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
  const agents = yield* AgentRepository;
  const collectionRecords = yield* CollectionRecordRepository;
  const skills = yield* SkillRepository;
  const capabilities = yield* CapabilityRepository;
  const attachments = yield* AttachmentRepository;
  const tickets = yield* TicketRepository;
  const workflows = yield* WorkflowRepository;

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const publish = (chatId: ChatId, kind: "chat" | "sessions" | "inputs" | "questions") =>
    changes.publish({ kind, chatId });
  const publishLater = (chatId: ChatId, kind: "chat" | "inputs" | "posted") =>
    sql.afterCommit(changes.publish({ kind, chatId }));

  const filesOf = (ids: ReadonlyArray<AttachmentId>) =>
    Effect.forEach(ids, (id) =>
      Effect.gen(function* () {
        const stored = yield* attachments.read(id);
        if (stored === null) return yield* Effect.die(new Error(`Attachment ${id} has no bytes.`));
        return [attachmentFile(id), yield* Stream.mkUint8Array(stored.stream)] as const;
      }),
    ).pipe(Effect.map(Object.fromEntries));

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

  /** The chat in which an agent does the work of `actor`, with the input it starts on. */
  const createChat = Effect.fnUntraced(function* (
    origin: Exclude<ChatOrigin, { kind: "conversation" }>,
    chat: {
      readonly actor: string;
      readonly agentId: Agent["id"];
      readonly title: string;
      readonly input: Input["payload"];
    },
  ) {
    const { chatId } = origin;
    const { actor, agentId, title, input } = chat;
    const at = yield* nowIso;
    yield* repository.insert({ id: chatId, agentId, title, at, automationRunId: actor });
    yield* repository.origins.insert(origin);
    const inputId = InputId.make(yield* random.uuidV4());
    yield* repository.addInput(chatId, { inputId, payload: input, at });
    yield* repository.markRunning(chatId, at);
    yield* publishLater(chatId, "posted");
  });

  const remindOfResult = Effect.fnUntraced(function* (chatId: ChatId) {
    yield* repository.addInput(chatId, {
      inputId: RESULT_REMINDER_ID,
      payload: { text: RESULT_REMINDER, attachments: [] },
      at: yield* nowIso,
    });
    yield* publishLater(chatId, "inputs");
  });

  const report = Effect.fnUntraced(function* (chatId: ChatId, message: string) {
    yield* repository.appendReport(chatId, { message, at: yield* DateTime.now });
    yield* publishLater(chatId, "chat");
  });

  const settle = Effect.fnUntraced(function* (
    chatId: ChatId,
    status: "failed" | "interrupted" | null,
  ) {
    yield* settleMessages(chatId);
    yield* repository.setStatus(chatId, status, yield* nowIso);
    yield* publishLater(chatId, "chat");
  });

  /** Without a reason, the agent's own messages say it. */
  const settleFailed = Effect.fnUntraced(function* (chatId: ChatId, reason: string | null) {
    // It can quote what a program printed, and reports are JSONB, which refuses a \u0000.
    if (reason !== null) yield* report(chatId, `Failed: ${reason.replaceAll("\u0000", "")}`.trim());
    yield* settle(chatId, "failed");
  });

  /** Keeps what a finished turn wrote, and the disk that the next one goes on from. */
  const saveTurn = (chatId: ChatId, disk: Uint8Array) =>
    Effect.gen(function* () {
      yield* settleMessages(chatId);
      // SQL rollback cannot undo this replacement; a failed commit can leave the disk ahead of the rows.
      yield* disks.save(chatId, disk);
      yield* repository.commit(chatId);
    }).pipe(sql.withTransaction, Effect.catchTags({ SqlError: Effect.die }));

  /** The agent as it is set up now, if there is one. */
  const setupOf = Effect.fnUntraced(function* (agentId: Agent["id"]) {
    const agent = yield* agents.get(agentId);
    if (agent === null) return null;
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
    return {
      agent,
      skills: yield* skills.listForAgent(agent.id),
      capabilities: selected,
    } satisfies AgentSetup;
  });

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
  const chooseKey = Effect.fnUntraced(function* (agent: Agent) {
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

  /** A turn on the inputs that the chat's saved disk doesn't have. */
  const requestOf = Effect.fnUntraced(function* (
    chat: Chat,
    { agent, skills, capabilities }: AgentSetup,
    {
      model,
      key,
      token,
    }: {
      readonly model: string;
      readonly key: Redacted.Redacted<string>;
      readonly token: string;
    },
  ) {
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
    const context: Record<string, string> = {
      serverUrl,
      instanceId: toolInstance,
      stepId: (origin && stepIdOf(origin)) ?? "",
      projectId: origin?.kind === "conversation" ? (origin.projectId ?? "") : "",
      program: origin?.kind === "program" ? origin.program : "",
      chartAutomationId: origin?.kind === "conversation" ? (origin.chartAutomationId ?? "") : "",
      browserId: origin?.kind === "program" ? origin.runId : "",
    };
    /** On the browser's machine, whatever the agent has otherwise. */
    const isInBrowser =
      context.browserId !== "" && agent.capabilities.includes(PLAYWRIGHT_CLI_CAPABILITY_ID);
    const isContainerless = agent.isContainerless && !isInBrowser;
    return {
      ...(isInBrowser && { browserId: context.browserId }),
      agent: {
        ...Struct.pick(agent, ["instructions", "permissions", "files"]),
        isContainerless,
        model,
        capabilities: capabilities
          .filter(({ requiredContext = [], isForPrograms }) =>
            // Without a container, the documents reach the model with the message.
            isForPrograms && origin?.kind === "program"
              ? !isContainerless
              : requiredContext.every((key) => context[key]),
          )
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
        skills: skills.map((skill) =>
          Struct.pick(skill, ["name", "description", "content", "files"]),
        ),
      },
      serverUrl,
      isServerUrlReachable,
      context,
      toolToken: Redacted.make(token),
      providerKey: key,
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
   * Keeps what the agent streams until its turn finishes, and publishes it. A key that its provider
   * refused is marked, so no turn takes it again until someone clears it; true if this update says so.
   */
  const keepUpdate = Effect.fnUntraced(function* (
    { chatId, keyName }: Turn,
    event: Exclude<ExecutionUpdate, { _tag: "finished" }>,
  ) {
    switch (event._tag) {
      case "sessions": {
        const rootId = rootSessionId(chatId);
        let changed = false;
        for (const info of event.sessions) {
          const parentSessionId = info.id === rootId ? null : (info.parentID ?? null);
          changed =
            (yield* repository.putSession(chatId, {
              sessionId: info.id,
              parentSessionId,
              info,
            })) || changed;
        }
        if (changed) yield* publish(chatId, "sessions");
        return false;
      }
      case "messages": {
        const saved = yield* repository.saveMessages(chatId, event.sessionId, event.messages);
        // Only new messages: a resumed session reads its old ones again.
        const refusal = event.messages.find(
          (message) =>
            saved.messageIds.includes(message.id) &&
            message.type === "assistant" &&
            message.error !== undefined &&
            isKeyRefusal(message.error),
        );
        const error = refusal?.type === "assistant" ? refusal.error : undefined;
        if (keyName !== null && error !== undefined)
          yield* refuseKey(
            collectionRecords,
            keyName,
            error.status === undefined ? error.message : `${error.status} ${error.message}`,
          );
        if (saved.inputsTaken) yield* publish(chatId, "inputs");
        if (saved.messageIds.length > 0)
          yield* changes.publish({
            chatId,
            kind: "messages",
            sessionId: event.sessionId,
            messageIds: saved.messageIds,
          });
        return keyName !== null && error !== undefined;
      }
      case "delta":
        yield* changes.publish({ chatId, kind: "delta", event });
        return false;
      case "questions":
        if (yield* repository.setQuestions(chatId, event.forms))
          yield* publish(chatId, "questions");
        return false;
      case "progress": {
        const { message, translations } = event;
        const report = { message, translations, at: yield* DateTime.now };
        if (yield* repository.appendReport(chatId, report)) yield* publish(chatId, "chat");
        return false;
      }
      case "heartbeat":
        return false;
      case "serverRequest":
        // Concurrent: the agent's tools can wait on several answers while the turn goes on.
        yield* relay(rootSessionId(chatId), event).pipe(Effect.forkChild);
        return false;
    }
  });

  return {
    filesOf,
    settleMessages,
    createChat,
    remindOfResult,
    report,
    settle,
    settleFailed,
    saveTurn,
    setupOf,
    chooseKey,
    requestOf,
    keepUpdate,
  };
});
export type AgentTurns = Effect.Success<typeof make>;
