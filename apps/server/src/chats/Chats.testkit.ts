import * as AutomationRepository from "../automations/AutomationRepository.ts";
import * as AutomationRuns from "../automations/AutomationRuns.ts";
import * as WorkflowRepository from "../workflows/WorkflowRepository.ts";
import * as NotificationRepository from "../workflows/NotificationRepository.ts";
import * as UserRepository from "../org/UserRepository.ts";
import { AgentRunInput } from "@t45/contracts/models/AgentProgram";
import { AutomationId } from "@t45/contracts/models/Automation";
import { LAST_RESORT_MODEL } from "@t45/contracts/models/Agent";
import { API_KEYS } from "@t45/contracts/models/Collection";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { Session } from "@opencode/schema/session";
import { agents as presets } from "@t45/capabilities/agents";
import { stepOperations } from "@t45/capabilities/steps";
import { stepScripts } from "@t45/capabilities/step-scripts";
import { projectOperations } from "@t45/capabilities/projects";
import { workflowDrafting } from "@t45/capabilities/workflows";
import { webBrowser } from "@t45/capabilities/browser";
import { collections } from "@t45/capabilities/collections";
import { ChatId, type Refused } from "@t45/contracts/models/Chat";

import type { ChatEvent, ChatMessage } from "@t45/contracts/resources/Chats";
import type { NotFound } from "@t45/contracts/resources/errors";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as AgentRepository from "../agents/AgentRepository.ts";
import * as SkillRepository from "../agents/SkillRepository.ts";
import * as CapabilityRepository from "../capabilities/CapabilityRepository.ts";
import * as AttachmentRepository from "../attachments/AttachmentRepository.ts";
import * as BlobStore from "../attachments/BlobStore.ts";
import * as CollectionRecordRepository from "../collections/CollectionRecordRepository.ts";
import * as CollectionRepository from "../collections/CollectionRepository.ts";
import * as CollectionService from "../collections/CollectionService.ts";
import * as ServerConfig from "../config.ts";
import * as CommandLogRepository from "../persistence/CommandLogRepository.ts";
import * as Postgres from "../persistence/Postgres.ts";
import * as FakeRunner from "../runner/FakeRunner.testkit.ts";
import * as ChatRepository from "./ChatRepository.ts";
import { ChatService, type Member } from "./ChatService.ts";
import * as TicketRepository from "../workflows/TicketRepository.ts";
import * as ProjectRepository from "../workflows/ProjectRepository.ts";

import * as WorkflowService from "../workflows/WorkflowService.ts";
import * as OwnApi from "../runner/OwnApi.ts";
import * as Schedules from "../automations/Schedules.ts";
import * as Authority from "../runtime/Authority.ts";
import * as ProgramRepository from "../runtime/ProgramRepository.ts";
import * as Runtime from "../runtime/Runtime.ts";
import * as ChatDisks from "./ChatDisks.ts";

export const testChatId = (n: number) =>
  ChatId.make(`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);

const seedPresets = Effect.gen(function* () {
  yield* (yield* CapabilityRepository.CapabilityRepository).saveImported([
    stepOperations,
    stepScripts,
    projectOperations,
    workflowDrafting,
    webBrowser,
    collections,
  ]);
  const agents = yield* AgentRepository.AgentRepository;
  const now = yield* DateTime.now;
  for (const preset of presets) {
    yield* agents.save({
      ...preset,
      hasSummarizer: false,
      isContainerless: false,
      fallbackModel: null,
      lastResortModel: LAST_RESORT_MODEL,
      creatorUserId: null,
      isPublished: true,
      status: "active",
      role: "member",
      createdAt: now,
      updatedAt: now,
    });
  }
}).pipe(Effect.orDie);

const layerPersistence = Layer.effectDiscard(seedPresets).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      AutomationRepository.layer,
      ChatRepository.layer,
      UserRepository.layer,
      TicketRepository.layer,
      ProjectRepository.layer,
      WorkflowRepository.layer,
      NotificationRepository.layer,
      CommandLogRepository.layer,
      AttachmentRepository.layer,
      AgentRepository.layer,
      SkillRepository.layer,
      CapabilityRepository.layer,
      CollectionRepository.layer,
      CollectionRecordRepository.layer,
    ).pipe(
      // Saving an agent publishes its program.
      Layer.provideMerge(ProgramRepository.layer),
      Layer.provideMerge(Postgres.testLayer),
      Layer.provideMerge(ChatDisks.layerDirectory),
      Layer.provideMerge(BlobStore.layer),
      // The fake runner relays no requests, so its own API is never called.
      Layer.provideMerge(OwnApi.layerLoopback),
      Layer.provideMerge(ServerConfig.testLayer("t3-chats-")),
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(FetchHttpClient.layer),
    ),
  ),
);

/** The presets' provider's key, saved as an admin saves one: a run without one fails before the runner. */
const seedApiKey = Effect.gen(function* () {
  yield* (yield* CollectionService.CollectionService).saveRecords(
    { id: "test-admin", role: "admin" },
    {
      collectionId: API_KEYS.collectionId,
      records: [
        {
          [API_KEYS.nameFieldId]: "Test",
          [API_KEYS.providerFieldId]: "opencode-go",
          [API_KEYS.keyFieldId]: "test-key",
        },
      ],
    },
  );
}).pipe(Effect.orDie);

/** Chats over a fresh database, with the runtime's dispatcher started once every worker registered. */
export const layer = Runtime.layerDispatcher.pipe(
  Layer.provideMerge(
    WorkflowService.layer.pipe(
      Layer.provideMerge(Layer.effectDiscard(seedApiKey)),
      Layer.provideMerge(CollectionService.layer),
      Layer.provideMerge(Layer.merge(ChatService.layer, AutomationRuns.layer)),
      Layer.provideMerge(Runtime.layer),
      Layer.provideMerge(Layer.merge(Authority.layer, Schedules.layerWakeupsNode)),
      Layer.provideMerge(FakeRunner.layer),
      Layer.provideMerge(layerPersistence),
    ),
  ),
);

const AT = "2026-10-23T09:00:00.000Z";
const RUN_STARTER = "run-starter";

const encodeRunInput = Schema.encodeSync(Schema.toCodecJson(AgentRunInput));

/** A run of the agent that an admin's automation started by hand, with `text` first; returns its chat. */
export const startRun = (agentId: string, run: { readonly title: string; readonly text: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // No run acts for its program alone: the automation runs for the admin who started it.
    yield* sql`INSERT INTO users (id, role, state, email, display_name, created_at, updated_at)
      VALUES (${RUN_STARTER}, 'admin', 'active', ${`${RUN_STARTER}@example.test`}, ${RUN_STARTER},
        ${AT}, ${AT}) ON CONFLICT (id) DO NOTHING`;
    const { executionId } = yield* (yield* Runtime.Runtime).start({
      programId: agentId,
      input: encodeRunInput({
        title: run.title,
        origin: {
          kind: "automation",
          trigger: {
            type: "manual",
            automationId: AutomationId.make("fixture"),
            startedByActorId: RUN_STARTER,
          },
        },
        message: { text: run.text, attachments: [] },
        uploader: null,
        resultSchema: null,
        queue: null,
      }),
      starter: { chain: [{ kind: "user", id: RUN_STARTER }], scope: {} },
    });
    return ChatId.make(executionId);
  }).pipe(Effect.orDie);

/** An active member with `role`; returns the user id. */
export const addUser = (userId: string, role: "admin" | "member" = "member") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO users (id, role, state, email, display_name, created_at, updated_at)
      VALUES (${userId}, ${role}, 'active', ${`${userId}@example.test`}, ${userId}, ${AT}, ${AT})`;
    return userId;
  });

/** A published agent members can chat with; returns its id. */
export const addAgent = (
  name: string,
  options: {
    readonly chat?: boolean;
    readonly status?: "active" | "archived";
    readonly stepTools?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const id = `agent-${name.toLowerCase()}`;
    const at = DateTime.makeUnsafe(AT);
    yield* (yield* AgentRepository.AgentRepository).save({
      id,
      name,
      instructions: "Be brief.",
      model: "opencode-go/test-model",
      fallbackModel: null,
      lastResortModel: LAST_RESORT_MODEL,
      files: {},
      skills: [],
      capabilities: options.stepTools === true ? [stepOperations.id] : [],
      permissions: { network: "provider" },
      isConversational: options.chat !== false,
      hasSummarizer: false,
      isContainerless: false,
      creatorUserId: null,
      isPublished: true,
      status: options.status ?? "active",
      role: "member",
      createdAt: at,
      updatedAt: at,
    });
    return id;
  }).pipe(Effect.orDie);

export const seedChat = (chat: {
  readonly id: ChatId;
  readonly ownerUserId: string | null;
  readonly agentId: string;
  readonly stepId?: string;
}) =>
  Effect.gen(function* () {
    yield* (yield* ChatRepository.ChatRepository).insert({
      id: chat.id,
      agentId: chat.agentId,
      title: chat.id,
      at: AT,
    });
    const origins = (yield* ChatRepository.ChatRepository).origins;
    const ticket =
      chat.stepId === undefined
        ? null
        : yield* (yield* TicketRepository.TicketRepository).getByStepId(chat.stepId);
    yield* origins.insert(
      chat.ownerUserId !== null
        ? {
            kind: "conversation",
            chatId: chat.id,
            ownerUserId: chat.ownerUserId,
            projectId: null,
            stepId: null,
          }
        : {
            kind: "automation",
            chatId: chat.id,
            trigger:
              ticket !== null && chat.stepId !== undefined
                ? {
                    type: "step",
                    ticketId: ticket.id,
                    stepId: chat.stepId,
                    automationId: AutomationId.make(chat.id),
                    startedByActorId: RUN_STARTER,
                    isAutomatic: false,
                  }
                : {
                    type: "manual",
                    automationId: AutomationId.make("fixture"),
                    startedByActorId: RUN_STARTER,
                  },
          },
    );
    return chat.id;
  });

/** Follows a chat's events from its snapshot on; `next` reads them. */
export const follow = (chatId: ChatId, member: Member, sessionId?: Session.ID) =>
  Effect.gen(function* () {
    const chats = yield* ChatService;
    return yield* chats
      .open({ chatId, ...(sessionId === undefined ? {} : { sessionId }) }, member)
      .pipe(Stream.toQueue({ capacity: "unbounded" }));
  });

/** The next event that matches `predicate`, skipping the rest. */
export const next = <A extends ChatEvent, E>(
  events: Queue.Dequeue<ChatEvent, E>,
  predicate: (event: ChatEvent) => event is A,
) =>
  Effect.gen(function* () {
    while (true) {
      const event = yield* Queue.take(events).pipe(Effect.orDie);
      if (predicate(event)) return event;
    }
  });

/** Snapshots and messages events showing the message `id`, and, when given, in `state`. */
export const showing =
  (id: string, state?: ChatMessage["state"]) =>
  (event: ChatEvent): event is Extract<ChatEvent, { _tag: "snapshot" | "messages" }> =>
    (event._tag === "snapshot" || event._tag === "messages") &&
    event.messages.some(
      (each) => each.message.id === id && (state === undefined || each.state === state),
    );

export const isSnapshot = (event: ChatEvent): event is Extract<ChatEvent, { _tag: "snapshot" }> =>
  event._tag === "snapshot";

/** The chat's execution ended: its status is no longer running. */
export const isEnded = (event: ChatEvent): event is Extract<ChatEvent, { _tag: "chat" }> =>
  event._tag === "chat" && event.chat.status !== "running";

export const texts = (event: { readonly messages: ReadonlyArray<ChatMessage> }) =>
  event.messages.flatMap((each) =>
    each.message.type === "assistant"
      ? each.message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      : [],
  );

export const failureOf = (error: Refused | NotFound) =>
  error._tag === "ChatRefused" ? error.reason : error._tag;
