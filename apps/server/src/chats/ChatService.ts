import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { canChatWithMembers, canUse, type Agent } from "@t45/contracts/models/Agent";
import { limitRefusal } from "@t45/contracts/models/Attachment";
import { RUN_REPORTS } from "@t45/contracts/models/Collection";
import {
  ChatId,
  InputId,
  InputPayload,
  inputRefusal,
  titleFromText,
  Refused,
  titleOf,
  type Chat,
} from "@t45/contracts/models/Chat";
import {
  AgentRunInput,
  INTERRUPT,
  MESSAGE,
  type RunOrigin,
} from "@t45/contracts/models/AgentProgram";
import { initiatorOf, type Principal, type Scope } from "@t45/contracts/models/Grant";
import type { Refused as ProgramRefused } from "@t45/contracts/models/Program";
import { StringId } from "@t45/contracts/models/primitives";
import { canWorkOnOrConsultStep, stepInTicket } from "@t45/contracts/models/Workflow";
import {
  type ChatEvent,
  ChatList,
  ChatMessage,
  type ChatSession,
  type PendingInput,
  type Question,
  type Chats,
  type WriteRunReport,
} from "@t45/contracts/resources/Chats";
import { NotFound } from "@t45/contracts/resources/errors";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as SqlClient from "effect/sql/SqlClient";

import { makeAccess as makeProjectAccess } from "../workflows/ProjectAssistant.ts";
import { ProjectRepository } from "../workflows/ProjectRepository.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import * as AgentRepository from "../agents/AgentRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import * as AttachmentRepository from "../attachments/AttachmentRepository.ts";
import { CommandLogRepository } from "../persistence/CommandLogRepository.ts";
import { RunnerService } from "../runner/RunnerService.ts";
import { Runtime } from "../runtime/Runtime.ts";
import * as AgentRuns from "./AgentRuns.ts";
import * as ChatEvents from "./ChatEvents.ts";
import { rootSessionId } from "./ChatIds.ts";
import { ChatDisks } from "./ChatDisks.ts";
import * as ChatRepository from "./ChatRepository.ts";
import * as PromptService from "./PromptService.ts";

import { replaceComposerContextReferences } from "@t45/core/composerContextReferences";
import type { Role } from "@t45/contracts/models/User";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";

export interface Member {
  readonly userId: StringId;
  readonly role: Role;
}

type ChatRpc = RpcGroup.Rpcs<typeof Chats>;
type Payload<Tag extends ChatRpc["_tag"]> = Rpc.Payload<Rpc.ExtractTag<ChatRpc, Tag>>;

/** A member's message, starting their conversation with `agentId` when the chat is new. */
interface Post {
  readonly chatId: ChatId;
  readonly inputId: InputId;
  readonly member: Member;
  readonly input: InputPayload;
  readonly start?: {
    readonly agentId: string;
    readonly origin: Extract<RunOrigin, { readonly kind: "conversation" }>;
    /** What the conversation, and everything it starts, may touch. */
    readonly scope: Scope;
  };
}
const refuse = (reason: Refused["reason"]) => new Refused({ reason });
const notFound = () => new NotFound();
const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const encodePayload = Schema.encodeSync(Schema.fromJsonString(InputPayload));
const encodeRunInput = Schema.encodeSync(Schema.toCodecJson(AgentRunInput));
const chainOf = (userId: string): ReadonlyArray<Principal> => [{ kind: "user", id: userId }];

/** What the runtime's refusal of a chat's command means for the chat. */
const chatRefusal = (refused: ProgramRefused): Effect.Effect<never, Refused> => {
  switch (refused.reason) {
    case "unknown_program":
    case "unavailable":
      return Effect.fail(refuse("agent_unavailable"));
    case "id_taken":
      return Effect.fail(refuse("id_taken"));
    case "not_running":
      return Effect.fail(refuse("not_running"));
    default:
      return Effect.die(refused);
  }
};
/**
 * What the runtime's refusal of a chat's stop means: the chat ended meanwhile, or what it runs
 * can't take the stop now, such as a chart over its limits or a newer T45's program.
 */
const stopRefusal = (refused: ProgramRefused) =>
  Effect.fail(refuse(refused.reason === "not_running" ? "not_running" : "unavailable"));

const PAGE_MESSAGES = 50;
const PAGE_BYTES = 512 * 1024;

const READ_STRING_LIMIT = 8_000;

const cut = (value: unknown, key: string | undefined, cutAny: { cut: boolean }): unknown => {
  if (typeof value === "string") {
    if (key === "data" && value.length > 0) {
      cutAny.cut = true;
      return "";
    }
    if (value.length <= READ_STRING_LIMIT) return value;
    cutAny.cut = true;
    return value.slice(0, READ_STRING_LIMIT);
  }
  if (Array.isArray(value)) return value.map((item) => cut(item, undefined, cutAny));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([entry, item]) => [entry, cut(item, entry, cutAny)]),
    );
  }
  return value;
};

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeWireMessage = Schema.decodeUnknownEffect(SessionMessage.Info);

const readMessage = (
  sessionId: string,
  row: ChatRepository.MessageRow,
  options?: { readonly whole: boolean },
) =>
  Effect.gen(function* () {
    const flag = { cut: false };
    const raw = decodeJson(row.json);
    const message = yield* decodeWireMessage(
      options?.whole === true ? raw : cut(raw, undefined, flag),
    );
    return {
      sessionId: Session.ID.make(sessionId),
      state: row.isLive === 1 ? "live" : "settled",
      isTruncated: flag.cut,
      message,
    } satisfies ChatMessage;
  }).pipe(Effect.orDie);

const encodeChatMessage = Schema.encodeSync(Schema.fromJsonString(ChatMessage));

const readBytes = (message: ChatMessage) =>
  new TextEncoder().encode(encodeChatMessage(message)).byteLength;

const make = Effect.fnUntraced(function* (model?: AgentRuns.ExecutionModel) {
  const sql = yield* SqlClient.SqlClient;
  const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql.withTransaction(effect).pipe(Effect.catchTags({ SqlError: Effect.die }));
  const repository = yield* ChatRepository.ChatRepository;
  const disks = yield* ChatDisks;
  const changes = yield* ChatEvents.ChatEvents;
  const runtime = yield* Runtime;
  const runner = yield* RunnerService;
  const agents = yield* AgentRepository.AgentRepository;
  const capabilities = yield* CapabilityRepository;
  const records = yield* CollectionRecordRepository;
  const commandLog = yield* CommandLogRepository;
  const requiresProject = (agent: Agent) =>
    capabilities
      .listForAgent(agent.id)
      .pipe(
        Effect.map((selected) =>
          selected.some((capability) => capability.requiredContext?.includes("projectId")),
        ),
      );
  const projects = yield* ProjectRepository;
  const projectAccess = yield* makeProjectAccess;
  const tickets = yield* TicketRepository;
  const workflows = yield* WorkflowRepository;
  const attachments = yield* AttachmentRepository.AttachmentRepository;
  const origins = repository.origins;
  const publish = (chatId: ChatId, kind: "chat" | "sessions" | "inputs" | "posted" | "deleted") =>
    changes.publish({ kind, chatId });
  const scope = yield* Effect.scope;
  const runs = yield* AgentRuns.make(model);
  /** Refuses when the runner didn't answer. */
  const unavailable = (chatId: ChatId) => (error: unknown) =>
    Effect.logWarning("The runner refused a chat's request", { chatId, error }).pipe(
      Effect.andThen(refuse("unavailable")),
    );

  /**
   * A member's message is held by the chat and handed to the conversation's execution as an event,
   * in one transaction; a new chat starts the execution first.
   */
  const post = Effect.fnUntraced(function* (post: Post) {
    const chat = yield* repository.get(post.chatId);
    const at = yield* nowIso;
    if (chat === null) {
      const start = post.start;
      if (start === undefined || (yield* repository.exists(post.chatId))) return yield* notFound();
      const agent = yield* agents.get(start.agentId);
      if (agent === null || !canChatWithMembers(agent) || !canUse(agent, start.origin.ownerUserId))
        return yield* refuse("agent_unavailable");
      if (start.origin.projectId !== null) {
        yield* projectAccess.load(start.origin.ownerUserId, start.origin.projectId);
        // A step's conversation takes the agents working the step; the project's takes those
        // with project tools.
        if (start.origin.stepId === null && !(yield* requiresProject(agent)))
          return yield* refuse("agent_unavailable");
      } else if (yield* requiresProject(agent)) return yield* refuse("agent_unavailable");
      yield* runtime
        .start({
          executionId: post.chatId,
          programId: agent.id,
          input: encodeRunInput({
            title: null,
            origin: start.origin,
            message: null,
            uploader: null,
            resultSchema: null,
            queue: null,
          }),
          starter: { chain: chainOf(post.member.userId), scope: start.scope },
        })
        // An agent's program has no host effects to refuse it.
        .pipe(Effect.catchTags({ ProgramRefused: chatRefusal, EffectRefused: Effect.die }));
    }
    const payloadJson = encodePayload(post.input);
    if (chat !== null) {
      const sent = yield* repository.input(post.chatId, post.inputId);
      if (sent !== null) {
        if (encodePayload(sent.payload) !== payloadJson) {
          return yield* refuse("input_conflict");
        }
        return;
      }
      // An archived agent takes no new message, in a chat it already has either; what it is
      // running finishes.
      if ((yield* agents.get(chat.agentId))?.status !== "active")
        return yield* refuse("agent_unavailable");
    }
    const refusal = inputRefusal(post.input, PromptService.format(post.input).length);
    if (refusal !== null) return yield* refuse(refusal);

    yield* attachments.bindToChat(post.chatId, post.input.attachments, post.member.userId);
    yield* repository.addInput(post.chatId, { inputId: post.inputId, payload: post.input, at });
    if ((chat?.title ?? null) === null) {
      const plainText = replaceComposerContextReferences(post.input.text, () => "");
      yield* repository.setTitleIfUntitled(
        post.chatId,
        titleFromText(plainText, post.input.attachments),
      );
    }
    yield* runtime
      .send({
        executionId: post.chatId,
        event: { type: MESSAGE, payload: { inputId: post.inputId } },
        sender: chainOf(post.member.userId),
        commandId: `${post.chatId}:${post.inputId}`,
      })
      .pipe(Effect.catchTags({ ProgramRefused: chatRefusal, EffectRefused: Effect.die }));
    yield* sql.afterCommit(publish(post.chatId, "posted"));
  }, transaction);

  /**
   * A member stops their conversation's turn, and the runs its agent started and still waits for;
   * the conversation goes on with its next message.
   */
  const requestStop = Effect.fnUntraced(function* (chatId: ChatId, member: Member) {
    if ((yield* repository.get(chatId))?.status !== "running") return;
    yield* runtime
      .send({
        executionId: chatId,
        event: { type: INTERRUPT, payload: null },
        sender: chainOf(member.userId),
      })
      .pipe(Effect.catchTags({ ProgramRefused: stopRefusal, EffectRefused: Effect.die }));
    for (const child of yield* runtime.runningChildrenOf(chatId)) {
      // The member controls their conversation; what it started stops with its own authority.
      const execution = yield* runtime.read(child);
      if (execution !== null)
        yield* runtime
          .stop({ executionId: child, actor: execution.grant.chain })
          .pipe(Effect.catchTags({ ProgramRefused: stopRefusal, EffectRefused: Effect.die }));
    }
  }, transaction);

  /**
   * Removes a deleted chat's files, disk and copy, and its conversation's executions, which its
   * delete stopped. The runs its agent started, stopped with it, stay as trees of their own.
   */
  const cleanup = (chatId: ChatId) =>
    Effect.gen(function* () {
      yield* attachments.release(chatId);
      const diskId = yield* repository.diskId(chatId);
      if (diskId !== null) yield* disks.remove(diskId);
      yield* repository.finishDelete(chatId);
      yield* runtime.forget(chatId);
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Cleaning up a deleted chat failed", {
              chatId,
              cause,
            }),
      ),
    );

  const liveChat = (chatId: ChatId) =>
    repository.get(chatId).pipe(Effect.filterOrFail((chat) => chat !== null, notFound));
  /**
   * The conversations among `held` that their owner `userId` still reads: one held in a project
   * while they are a member of one of its steps, and one held on a ticket step while they work on or
   * consult it, as `canWorkOnOrConsultStep` decides. Each shows that work; unlike a run on a step,
   * it stays readable once the ticket moves on, as its owner may still send to it.
   */
  const filterReadable = <
    Held extends { readonly projectId: string | null; readonly stepId: string | null },
  >(
    userId: string,
    held: ReadonlyArray<Held>,
  ) =>
    Effect.gen(function* () {
      const [memberships, onSteps] = yield* Effect.all(
        [
          projects.members.listForUser(userId),
          tickets.listLightByStepIds(
            held.flatMap(({ stepId }) => (stepId === null ? [] : [stepId])),
          ),
        ],
        { concurrency: "unbounded" },
      );
      return yield* Effect.filter(held, ({ projectId, stepId }) =>
        Effect.gen(function* () {
          if (projectId === null) return true;
          const memberOf = new Set(
            memberships.flatMap((each) => (each.projectId === projectId ? [each.stepId] : [])),
          );
          if (stepId === null) return memberOf.size > 0;
          const ticket = onSteps.find((each) => stepInTicket(each, stepId) !== null);
          const step = ticket === undefined ? null : stepInTicket(ticket, stepId);
          if (ticket === undefined || step === null) return false;
          const [project, version] = yield* Effect.all([
            projects.get(ticket.projectId),
            workflows.versions.get(ticket.workflowVersionId),
          ]);
          return (
            project !== null &&
            version !== null &&
            canWorkOnOrConsultStep(memberOf, project, version, ticket, step)
          );
        }),
      );
    });
  /**
   * `member`'s own conversation while they still read it, else null: whatever they do with it,
   * from posting to it to downloading its files, follows reading it.
   */
  const access = (member: Pick<Member, "userId">, chatId: ChatId) =>
    Effect.gen(function* () {
      const origin = yield* origins.get(chatId);
      if (origin?.kind !== "conversation" || origin.ownerUserId !== member.userId) return null;
      const [readable] = yield* filterReadable(member.userId, [origin]);
      return readable === undefined ? null : yield* repository.get(chatId);
    });
  const memberChat = (member: Member, chatId: ChatId) =>
    access(member, chatId).pipe(Effect.filterOrFail((chat) => chat !== null, notFound));
  // Through the runtime too, a conversation reaches its owner as `access` decides, and so does
  // everything it started.
  yield* runtime.registerAccess("agent", {
    ...runtime.defaultAccess,
    mayInitiatorReach: (root) =>
      Effect.gen(function* () {
        const chatId = ChatId.make(root.id);
        if ((yield* origins.get(chatId))?.kind !== "conversation") return true;
        return (yield* access({ userId: initiatorOf(root.grant).id }, chatId)) !== null;
      }),
  });
  /**
   * A chat someone reads: their own conversation, while they still read it; an automation's run
   * on a step they see, or, for an admin, a run off any step. The run shows its agent's setup, so
   * it reads only to those who can use that agent, as running it does.
   */
  const readableChat = (member: Member, chatId: ChatId) =>
    Effect.gen(function* () {
      const origin = yield* origins.get(chatId);
      if (origin?.kind !== "automation") return yield* memberChat(member, chatId);
      const chat = yield* liveChat(chatId);
      const agent = yield* agents.get(chat.agentId);
      const { trigger } = origin;
      const isReadable =
        agent !== null &&
        canUse(agent, member.userId) &&
        (trigger.type === "step"
          ? yield* projectAccess.seesStep(member.userId, trigger.ticketId, trigger.stepId)
          : member.role === "admin");
      return isReadable ? chat : yield* notFound();
    });
  const summaryOf = (chat: Chat, agentName: string | null) =>
    Effect.gen(function* () {
      const origin = yield* origins.get(chat.id);
      const projectId = origin?.kind === "conversation" ? origin.projectId : null;
      return {
        ...chat,
        agentName,
        projectId,
        projectName: projectId === null ? null : ((yield* projects.get(projectId))?.name ?? null),
      };
    });
  const openChatOf = (chat: Chat) =>
    agents.get(chat.agentId).pipe(Effect.flatMap((agent) => summaryOf(chat, agent?.name ?? null)));

  const sessionsOf = (chat: Chat) =>
    Effect.gen(function* () {
      const root = rootSessionId(chat.id);
      const rows = yield* repository.sessions(chat.id);
      const sessions: Array<ChatSession> = [];
      if (!rows.some((row) => row.sessionId === root)) {
        sessions.push({ id: root, title: titleOf(chat) });
      }
      for (const row of rows) {
        sessions.push({
          id: Session.ID.make(row.sessionId),
          parentID: row.parentSessionId === null ? undefined : Session.ID.make(row.parentSessionId),
          title: row.sessionId === root ? titleOf(chat) : row.info.title,
        });
      }
      return sessions;
    });

  const sessionOf = (chat: Chat, sessionId: string) =>
    Effect.gen(function* () {
      if (sessionId === rootSessionId(chat.id)) return sessionId;
      const rows = yield* repository.sessions(chat.id);
      if (!rows.some((row) => row.sessionId === sessionId)) {
        return yield* notFound();
      }
      return sessionId;
    });

  const inputsOf = (chatId: ChatId) =>
    repository.pendingInputs(chatId).pipe(
      Effect.map((rows) =>
        rows.map((row): PendingInput => ({
          inputId: row.inputId,
          text: row.payload.text,
          attachments: row.payload.attachments,
          state: row.state,
          createdAt: row.createdAt,
        })),
      ),
    );

  const questionsOf = (chatId: ChatId) =>
    repository
      .questions(chatId)
      .pipe(
        Effect.map((rows) => rows.map(({ sessionId, form }): Question => ({ sessionId, form }))),
      );

  const pageOf = (chatId: ChatId, sessionId: string, beforeOrdinal: number | null) =>
    Effect.gen(function* () {
      const page = yield* repository.page(chatId, sessionId, beforeOrdinal, PAGE_MESSAGES);
      const messages: Array<ChatMessage> = [];
      let bytes = 0;
      for (const row of page.rows) {
        const message = yield* readMessage(sessionId, row);
        const size = readBytes(message);
        if (messages.length > 0 && bytes + size > PAGE_BYTES) break;
        messages.push(message);
        bytes += size;
      }
      return {
        messages: messages.toReversed(),
        hasEarlier: page.earlier || messages.length < page.rows.length,
      };
    });

  /** The conversation ends with its chat: what runs for it stops in the same transaction. */
  const remove = Effect.fnUntraced(function* (chatId: ChatId, member: Member) {
    // Stopped while its owner still reads it: a deleted chat reads to no one.
    yield* runtime
      .stop({ executionId: chatId, actor: chainOf(member.userId) })
      .pipe(Effect.catchTags({ ProgramRefused: stopRefusal, EffectRefused: Effect.die }));
    yield* repository.markDeleted(chatId, yield* nowIso);
    yield* sql.afterCommit(
      publish(chatId, "deleted").pipe(Effect.andThen(cleanup(chatId).pipe(Effect.forkIn(scope)))),
    );
  }, transaction);

  return {
    /** Adds a running chat's progress report; the command log names the run, never the text. */
    report: Effect.fnUntraced(function* (chatId: ChatId, agentId: string, message: string) {
      const saved = yield* repository.appendReport(chatId, { message, at: yield* DateTime.now });
      if (!saved) return yield* refuse("not_running");
      yield* commandLog.append({ command: "chats.report", actorId: agentId, details: {} });
      yield* sql.afterCommit(publish(chatId, "chat"));
    }, transaction),
    /** Saves a running chat's report of its run, replacing the one it wrote before. */
    writeRunReport: Effect.fnUntraced(function* (
      chatId: ChatId,
      agentId: string,
      { content, translations }: typeof WriteRunReport.payloadSchema.Type,
    ) {
      if ((yield* repository.get(chatId))?.status !== "running")
        return yield* refuse("not_running");
      const now = yield* DateTime.now;
      yield* records.save({
        collectionId: RUN_REPORTS.collectionId,
        key: chatId,
        values: {
          [RUN_REPORTS.runIdFieldId]: chatId,
          [RUN_REPORTS.contentFieldId]: content,
          [RUN_REPORTS.translationFieldIds.de]: translations.de,
          [RUN_REPORTS.translationFieldIds.it]: translations.it,
        },
        createdAt: now,
        updatedAt: now,
      });
      yield* commandLog.append({
        command: "chats.writeRunReport",
        actorId: agentId,
        details: { collectionId: RUN_REPORTS.collectionId, recordKey: chatId },
      });
      yield* sql.afterCommit(publish(chatId, "chat"));
    }, transaction),
    /** Saves the result a run returned, replacing the one it returned before. */
    saveRunResult: Effect.fnUntraced(function* (
      chatId: ChatId,
      agentId: string,
      result: Schema.Json,
    ) {
      yield* origins.saveResult(chatId, result);
      yield* commandLog.append({ command: "chats.returnRunResult", actorId: agentId, details: {} });
    }, transaction),
    /** The run or conversation a tool token authenticates, while the claim that issued it holds. */
    authenticateAgent: Effect.fnUntraced(function* (token: string) {
      const leaf = yield* runtime.leafOfToken(token);
      if (leaf === null || leaf.version.implementation.kind !== "agent") return yield* notFound();
      return {
        chatId: ChatId.make(leaf.executionId),
        agentId: leaf.version.programId,
        grant: leaf.grant,
      };
    }),
    listTargets: (member: Member) =>
      Effect.gen(function* () {
        const [allAgents, memberProjects] = yield* Effect.all(
          [agents.listSummaries, projectAccess.list(member.userId)],
          { concurrency: "unbounded" },
        );
        const available = allAgents.filter(
          (agent) => canChatWithMembers(agent) && canUse(agent, member.userId),
        );
        const contextsByAgent = yield* capabilities.listRequiredContextsForAgents(
          available.map((agent) => agent.id),
        );
        const scoped = available.map((agent) => {
          const selected = contextsByAgent.get(agent.id) ?? [];
          return {
            agent,
            requiresProject: selected.some((requiredContext) =>
              requiredContext.includes("projectId"),
            ),
            selected,
          };
        });
        // An agent whose every tool works a step is chatted with on its steps only.
        const plain = scoped
          .filter(
            (entry) =>
              !entry.requiresProject &&
              (entry.selected.length === 0 ||
                !entry.selected.every((requiredContext) => requiredContext.includes("stepId"))),
          )
          .map(({ agent }) => ({
            agentId: agent.id,
            name: agent.name,
            projectId: null,
          }));
        const assistants = scoped
          .filter((entry) => entry.requiresProject)
          .map((entry) => entry.agent);
        if (assistants.length === 0) return plain;
        const bound = memberProjects.flatMap((project) =>
          assistants.map((agent) => ({
            agentId: agent.id,
            name: assistants.length === 1 ? project.name : `${project.name} · ${agent.name}`,
            projectId: project.id,
          })),
        );
        return [...plain, ...bound];
      }),
    access,
    subscribe: (member: Member) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const listed = yield* changes.subscribe(
            (change) =>
              change.kind === "chat" || change.kind === "posted" || change.kind === "deleted",
          );
          // Each list shows only the conversations their owner still reads, and a change to a
          // project holding one of them, such as its owner leaving a step, sends it again. Each such
          // project is watched from the first list that holds it, and its watch starts by sending
          // the list again, so a change made before the watch began is never missed.
          const watched = new Set<string>();
          const toWatch = yield* Queue.unbounded<string>();
          const load = Effect.gen(function* () {
            const chats = yield* repository.list(member);
            for (const { projectId } of chats)
              if (projectId !== null && !watched.has(projectId)) {
                watched.add(projectId);
                Queue.offerUnsafe(toWatch, projectId);
              }
            const readable = yield* filterReadable(member.userId, chats);
            return { chats: readable.map((chat) => Struct.omit(chat, ["stepId"])) };
          });
          const projectChanged = Stream.fromQueue(toWatch).pipe(
            Stream.flatMap(
              (projectId) => tickets.watch({ id: projectId, projectId }, Effect.void),
              { concurrency: "unbounded" },
            ),
          );
          return Stream.concat(
            Stream.fromEffect(load),
            Stream.merge(listed, projectChanged).pipe(
              Stream.groupedWithin(1_000, "1 second"),
              Stream.mapEffect(() => load),
            ),
          ).pipe(Stream.changesWith(Schema.toEquivalence(ChatList)));
        }),
      ),

    open: (input: Payload<"chats.watch">, member: Member) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const requested = input.sessionId ?? rootSessionId(input.chatId);
          const changed = yield* changes.subscribe(
            (change) =>
              change.chatId === input.chatId &&
              (change.kind === "messages"
                ? change.sessionId === requested
                : change.kind !== "delta" || change.event.sessionId === requested),
          );
          const chat = yield* readableChat(member, input.chatId);
          const origin = yield* origins.get(chat.id);
          const sessionId = yield* sessionOf(chat, requested);
          const snapshotOf = Effect.gen(function* () {
            const now = yield* readableChat(member, chat.id);
            const first = yield* pageOf(chat.id, sessionId, null);
            return {
              _tag: "snapshot",
              chat: yield* openChatOf(now),
              sessions: yield* sessionsOf(now),
              messages: first.messages,
              hasEarlier: first.hasEarlier,
              inputs: yield* inputsOf(chat.id),
              questions: yield* questionsOf(chat.id),
            } satisfies ChatEvent;
          });
          const eventsOf = (
            change: ChatEvents.ChatChange | ChatEvents.Missed,
          ): Effect.Effect<ReadonlyArray<ChatEvent>, Refused | NotFound> => {
            switch (change.kind) {
              case "missed":
                return snapshotOf.pipe(Effect.map((snapshot) => [snapshot]));
              case "deleted":
                return Effect.fail(notFound());
              case "chat":
                return liveChat(chat.id).pipe(
                  Effect.flatMap((chat) => openChatOf(chat)),
                  Effect.map((now) => [{ _tag: "chat", chat: now }]),
                );
              case "sessions":
                return liveChat(chat.id).pipe(
                  Effect.flatMap(sessionsOf),
                  Effect.map((sessions) => [{ _tag: "sessions", sessions }]),
                );
              case "messages":
                return repository.messages(chat.id, sessionId, change.messageIds).pipe(
                  Effect.flatMap((rows) =>
                    Effect.forEach(rows, (row) => readMessage(sessionId, row)),
                  ),
                  Effect.map((messages) =>
                    messages.length === 0 ? [] : [{ _tag: "messages", messages }],
                  ),
                );
              case "delta":
                return Effect.succeed([change.event]);
              case "inputs":
                return inputsOf(chat.id).pipe(Effect.map((inputs) => [{ _tag: "inputs", inputs }]));
              case "posted":
                return Effect.all([
                  inputsOf(chat.id),
                  liveChat(chat.id).pipe(Effect.flatMap((chat) => openChatOf(chat))),
                ]).pipe(
                  Effect.map(([inputs, now]) => [
                    { _tag: "inputs", inputs },
                    { _tag: "chat", chat: now },
                  ]),
                );
              case "questions":
                return questionsOf(chat.id).pipe(
                  Effect.map((questions) => [{ _tag: "questions", questions }]),
                );
            }
          };
          // What the chat's readability follows: its run's ticket, or the project whose step members
          // decide who reads its conversation. A change there, such as someone leaving a step,
          // checks again, and the stream ends once the viewer no longer reads the chat.
          const followed =
            origin?.kind === "conversation"
              ? origin.projectId === null
                ? null
                : { id: origin.projectId, projectId: origin.projectId }
              : origin?.kind === "automation" && origin.trigger.type === "step"
                ? yield* tickets.get(origin.trigger.ticketId)
                : null;
          const events = Stream.concat(
            Stream.fromEffect(snapshotOf),
            changed.pipe(Stream.mapEffect(eventsOf), Stream.flattenIterable),
          );
          // The check runs beside the events rather than merged with them, so each event is still
          // read only when the viewer pulls it, and one who fell behind gets a fresh snapshot.
          return followed === null
            ? events
            : events.pipe(
                Stream.interruptWhen(
                  Stream.runDrain(tickets.watch(followed, readableChat(member, chat.id))),
                ),
              );
        }),
      ),

    history: (input: Payload<"chats.getHistory">, member: Member) =>
      Effect.gen(function* () {
        const chat = yield* readableChat(member, input.chatId);
        const sessionId = yield* sessionOf(chat, input.sessionId);
        if (input.before === undefined) return yield* pageOf(chat.id, sessionId, null);
        const before = yield* repository.message(chat.id, sessionId, input.before);
        if (before === null) return yield* notFound();
        return yield* pageOf(chat.id, sessionId, before.ordinal);
      }),

    message: (input: Payload<"chats.getMessage">, member: Member) =>
      Effect.gen(function* () {
        const chat = yield* readableChat(member, input.chatId);
        const sessionId = yield* sessionOf(chat, input.sessionId);
        const row = yield* repository.message(chat.id, sessionId, input.messageId);
        if (row === null) return yield* notFound();
        return yield* readMessage(sessionId, row, { whole: true });
      }),

    getStepChat: Effect.fnUntraced(function* (input: Payload<"chats.getStepChat">, member: Member) {
      const [viewerAccess, allAgents, chats] = yield* Effect.all(
        [
          projectAccess.stepViewerAccess(member.userId, input.stepId),
          agents.listSummaries,
          origins.listOnStep(member.userId, input.stepId),
        ],
        { concurrency: "unbounded" },
      );
      if (viewerAccess === null) return yield* notFound();
      const assistants = allAgents.filter(
        (agent) =>
          canChatWithMembers(agent) &&
          canUse(agent, member.userId) &&
          viewerAccess.canActiveAgentSee(agent.id),
      );
      return {
        assistants: assistants.map((agent) => ({ agentId: agent.id, name: agent.name })),
        chats,
      };
    }),

    send: Effect.fnUntraced(function* (input: Payload<"chats.send">, member: Member) {
      const origin = yield* origins.get(input.chatId);
      if (origin !== null) {
        const existing = yield* memberChat(member, input.chatId);
        if (origin.kind === "conversation" && origin.projectId !== null)
          yield* projectAccess.load(member.userId, origin.projectId);
        if (
          (input.agentId !== undefined && existing.agentId !== input.agentId) ||
          (input.projectId !== undefined &&
            (origin.kind !== "conversation" || origin.projectId !== input.projectId)) ||
          (input.step !== undefined &&
            (origin.kind !== "conversation" || origin.stepId !== input.step.stepId))
        )
          return yield* refuse("id_taken");
      }
      // Both the member and the agent see the step a conversation is held on.
      const stepProjectId =
        origin === null && input.step !== undefined && input.agentId !== undefined
          ? yield* projectAccess.projectOfStep(
              member.userId,
              input.step.ticketId,
              input.step.stepId,
            )
          : null;
      if (
        input.step !== undefined &&
        origin === null &&
        (stepProjectId === null ||
          input.agentId === undefined ||
          !(yield* projectAccess.seesStep(input.agentId, input.step.ticketId, input.step.stepId)))
      )
        return yield* refuse("agent_unavailable");
      const payload = {
        text: input.text,
        attachments: input.attachments,
      };
      const projectId = stepProjectId ?? input.projectId ?? null;
      const step = stepProjectId === null ? undefined : input.step;
      yield* post({
        chatId: input.chatId,
        inputId: input.inputId,
        member,
        input: payload,
        ...(origin === null && input.agentId !== undefined
          ? {
              start: {
                agentId: input.agentId,
                origin: {
                  kind: "conversation" as const,
                  ownerUserId: member.userId,
                  projectId,
                  stepId: step?.stepId ?? null,
                },
                // A step's conversation works on the step: so does what its agent starts.
                scope: {
                  ...(projectId === null ? {} : { projectId }),
                  ...(step === undefined ? {} : { ticketId: step.ticketId, stepId: step.stepId }),
                },
              },
            }
          : {}),
      });
    }, transaction),

    /**
     * Withdraws an input no turn holds. Withdrawing and a turn taking it are one statement each on
     * its row, so a taken input is never withdrawn, and a withdrawn one never reaches the runner.
     */
    cancel: (input: Payload<"chats.cancel">, member: Member) =>
      Effect.gen(function* () {
        const chat = yield* memberChat(member, input.chatId);
        if (yield* repository.withdrawInput(chat.id, input.inputId))
          return yield* publish(chat.id, "inputs");
        if ((yield* repository.input(chat.id, input.inputId)) === null) return yield* notFound();
        return yield* refuse("already_taken");
      }),

    /** Queues an input its turn left interrupted again, for the conversation's next turn. */
    resend: Effect.fnUntraced(function* (input: Payload<"chats.resend">, member: Member) {
      const chat = yield* memberChat(member, input.chatId);
      const origin = yield* origins.get(chat.id);
      if (origin?.kind === "conversation" && origin.projectId !== null)
        yield* projectAccess.load(member.userId, origin.projectId);
      // As with a new message: an archived agent takes none.
      if ((yield* agents.get(chat.agentId))?.status !== "active")
        return yield* refuse("agent_unavailable");
      if (!(yield* repository.requeueInput(chat.id, input.inputId))) {
        if ((yield* repository.input(chat.id, input.inputId)) === null) return yield* notFound();
        return yield* refuse("already_taken");
      }
      yield* runtime
        .send({
          executionId: chat.id,
          event: { type: MESSAGE, payload: { inputId: input.inputId } },
          sender: chainOf(member.userId),
        })
        .pipe(Effect.catchTags({ ProgramRefused: chatRefusal, EffectRefused: Effect.die }));
      yield* sql.afterCommit(publish(chat.id, "posted"));
    }, transaction),

    answer: (input: Payload<"chats.answer">, member: Member) =>
      Effect.gen(function* () {
        const chat = yield* memberChat(member, input.chatId);
        const origin = yield* origins.get(chat.id);
        if (origin?.kind === "conversation" && origin.projectId !== null)
          yield* projectAccess.load(member.userId, origin.projectId);
        const asked = (yield* repository.questions(chat.id)).find(
          (question) => question.sessionId === input.sessionId && question.form.id === input.formId,
        );
        if (asked === undefined) return yield* refuse("question_gone");
        const files = Object.entries(input.attachments).filter(([, list]) => list.length > 0);
        for (const [key] of files) {
          const field = asked.form.fields.find((each) => each.key === key);
          if (
            field === undefined ||
            field.type !== "string" ||
            (field.options !== undefined && field.options.length > 0 && field.custom !== true)
          ) {
            return yield* refuse("answer_files_need_text");
          }
        }
        const sent = files.flatMap(([, list]) => list);
        if (sent.length > 0) {
          const refusal = limitRefusal(sent);
          if (refusal !== null) return yield* refuse(refusal);
          yield* transaction(attachments.bindToChat(chat.id, sent, member.userId));
        }
        const answer = PromptService.formatAnswers({
          answers: input.answers,
          attachmentsByField: Object.fromEntries(files),
        });
        const executionId = yield* repository.runnerExecutionId(chat.id);
        if (executionId === null) return yield* refuse("question_gone");
        yield* runner
          .answer({
            rootId: rootSessionId(chat.id),
            executionId,
            sessionId: input.sessionId,
            formId: input.formId,
            answer,
            files: yield* runs.filesOf(sent.map((file) => file.id)),
          })
          .pipe(
            Effect.catchTags({
              QuestionGone: () => refuse("question_gone"),
              AnswerInvalid: () => refuse("answer_invalid"),
              RpcClientError: unavailable(chat.id),
            }),
          );
      }),

    dismiss: (input: Payload<"chats.dismiss">, member: Member) =>
      Effect.gen(function* () {
        const chat = yield* memberChat(member, input.chatId);
        const executionId = yield* repository.runnerExecutionId(chat.id);
        if (executionId === null) return yield* refuse("question_gone");
        yield* runner
          .dismiss({
            rootId: rootSessionId(chat.id),
            executionId,
            sessionId: input.sessionId,
            formId: input.formId,
          })
          .pipe(
            Effect.catchTags({
              QuestionGone: () => refuse("question_gone"),
              RpcClientError: unavailable(chat.id),
            }),
          );
      }),

    stop: (input: Payload<"chats.stop">, member: Member) =>
      Effect.gen(function* () {
        const chat = yield* memberChat(member, input.chatId);
        yield* requestStop(chat.id, member);
      }),

    rename: (input: Payload<"chats.rename">, member: Member) =>
      Effect.gen(function* () {
        const chat = yield* memberChat(member, input.chatId);
        yield* repository.rename(chat.id, input.title);
        yield* publish(chat.id, "chat");
        yield* publish(chat.id, "sessions");
      }),

    delete: Effect.fnUntraced(function* (input: Payload<"chats.delete">, member: Member) {
      const chat = yield* memberChat(member, input.chatId);
      yield* remove(chat.id, member);
    }, transaction),
  };
});

export class ChatService extends Context.Service<
  ChatService,
  Effect.Success<ReturnType<typeof make>>
>()("t45/chats/ChatService") {
  static get layer() {
    return layer;
  }

  static forModel(model: AgentRuns.ExecutionModel) {
    return makeLayer(model);
  }
}
const makeLayer = (model?: AgentRuns.ExecutionModel) =>
  Layer.effect(ChatService, make(model)).pipe(Layer.provideMerge(ChatEvents.layer));

const layer = makeLayer();
