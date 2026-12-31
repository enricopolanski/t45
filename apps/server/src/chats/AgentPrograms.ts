/**
 * The work that agents do in statecharts' runs, each an actor of an `agentProgram` chart under the
 * run's own. The chart decides what comes next; here is what T45 writes when it does: the chat that
 * the agent works in, with its task, its status and its reports.
 */
import type { AskedForAnswer, Done, Working } from "@t45/charts/agent-program";
import { OpenCode } from "@t45/charts/capabilities/OpenCode";
import type { AgentSetup } from "@t45/charts/definition";
import { ResultRefused } from "@t45/contracts/models/Automation";
import type { ChartAutomationId } from "@t45/contracts/models/ChartAutomation";
import { type ChartRun, ChartRunId } from "@t45/contracts/models/ChartRun";
import { ChatId, type InputPayload, Refused } from "@t45/contracts/models/Chat";
import type { CapabilitySettings, ExecutionUpdate } from "@t45/contracts/resources/Runner";
import { nameApart, readAnswer, writeTask } from "@t45/dynamic-renderer/model/agentTask";
import { findFiles } from "@t45/dynamic-renderer/model/files";
import type { Contract } from "@t45/dynamic-renderer/model/programs";
import type { Failed, Reply } from "@t45/execution-engine/core";
import type { SavedChange } from "@t45/execution-engine/host";
import type { StartedRun } from "@t45/execution-engine/programs";
import { rootOf } from "@t45/execution-engine/saved";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Struct from "effect/Struct";

import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { ActorRepository } from "../engine/ActorRepository.ts";
import { type AgentTurns, UPDATED } from "./AgentTurns.ts";
import { ChatRepository } from "./ChatRepository.ts";

/** What an agent does for one step, as the run's definition has it. */
export interface AgentWork {
  readonly runId: ChartRunId;
  /** What the run is of. */
  readonly automationId: ChartAutomationId;
  readonly step: ChartRun["step"];
  /** What the work is called in the drawing. */
  readonly program: string;
  /** What the chat is called. */
  readonly title: string;
  readonly setup: AgentSetup;
  readonly contract: Contract;
  /** What the work is about, in people's words. */
  readonly brief: string;
}

/** The host of the statecharts' runs, which the agents' actors belong to. */
interface Runs {
  /** Also in the transaction that starts the actor. */
  readonly workOf: (actor: string) => Effect.Effect<AgentWork>;
  /** Sends to an agent's actor. */
  readonly send: (actor: string, tag: string, payload: Schema.Json) => Effect.Effect<Reply>;
}

type AgentState = { readonly _tag: "Unstarted" } | Working | AskedForAnswer | Done | Failed;

export const make = Effect.fnUntraced(function* (
  turns: AgentTurns,
  stopAutomation: (chatId: ChatId) => Effect.Effect<unknown>,
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const attachments = yield* AttachmentRepository;
  const actors = yield* ActorRepository;
  const repository = yield* ChatRepository;
  const { origins } = repository;
  const connected = yield* Deferred.make<Runs>();
  const workOf = (actor: string) =>
    Effect.flatMap(Deferred.await(connected), (runs) => runs.workOf(actor));

  /** The turn each agent is on. In memory, because it ends with the server. */
  const current = new Map<
    string,
    { readonly chatId: ChatId; readonly token: string; readonly keyName: string | null }
  >();

  const chatOf = (actor: string) =>
    Effect.map(
      origins.listForChartRun(ChartRunId.make(rootOf(actor))),
      (chats) => chats.get(actor) ?? null,
    );

  const createChat = Effect.fnUntraced(function* (actor: string, data: Schema.Json) {
    const { setup, title, brief, contract, ...place } = yield* workOf(actor);
    const wanted = findFiles(contract.input, data);
    const held = yield* attachments.forRun(place.runId);
    const files = nameApart(held.filter(({ id }) => wanted.includes(id)));
    const input: InputPayload = {
      text: writeTask({ brief, contract, data, files }),
      attachments: files.map((file) => ({
        type: "file",
        ...Struct.pick(file, ["id", "name", "mimeType", "sizeBytes"]),
      })),
    };
    const chatId = ChatId.make(yield* random.uuidV4());
    yield* turns.createChat(
      { kind: "program", chatId, ...place },
      { actor, agentId: setup.agent.id, title, input },
    );
  });

  return {
    /** Called once, by the service that hosts the statecharts' runs. */
    connect: (runs: Runs) => Effect.asVoid(Deferred.succeed(connected, runs)),

    /** The agent as it is set up now, for a run to keep. */
    setupOf: turns.setupOf,

    /** Keeps what a change of an agent's actor means for its chat, in the change's transaction. */
    save: Effect.fnUntraced(function* (change: SavedChange) {
      const { actor, crash, isCancelled } = change;
      const before = change.before as AgentState;
      const after = change.after as AgentState;
      if (before._tag === "Unstarted" && after._tag === "Working")
        return yield* createChat(actor, after.input);
      const chatId = yield* chatOf(actor);
      if (chatId === null) return;
      if (before._tag === "Working" && after._tag === "AskedForAnswer")
        return yield* turns.remindOfResult(chatId);
      if (isCancelled) {
        yield* turns.settle(chatId, "interrupted");
        // Its agent waited for them.
        for (const child of yield* origins.listRunningChildren(chatId))
          yield* stopAutomation(child);
      } else if (crash !== undefined) {
        yield* Effect.logError("The chart of an agent's work crashed", { chatId, crash });
        yield* turns.settleFailed(
          chatId,
          "the run stopped unexpectedly. The server log has the details.",
        );
      } else if (after._tag === "Failed") yield* turns.settleFailed(chatId, after.error);
      else if (after._tag === "Done") yield* turns.settle(chatId, null);
      else return;
      yield* sql.afterCommit(Effect.sync(() => current.delete(actor)));
    }),

    /** What a turn's program works with. */
    settingsOf: Effect.fnUntraced(
      function* ({ actor }: StartedRun) {
        const { setup } = yield* workOf(actor);
        const chat = (yield* repository.get((yield* chatOf(actor))!))!;
        const { model, key } = yield* turns.chooseKey(setup.agent);
        const token = yield* random.uuidV4();
        current.set(actor, { chatId: chat.id, token, keyName: key.name });
        const request = yield* turns.requestOf(chat, setup, { model, key: key.secret, token });
        return new Map<string, CapabilitySettings>([
          [OpenCode.key, { _tag: "OpenCode", request, canChangeKey: true }],
        ]);
      },
      Effect.mapError(({ reason }) => reason),
    ),

    onUpdate: Effect.fnUntraced(function* ({ actor }: StartedRun, update: ExecutionUpdate) {
      const turn = current.get(actor);
      if (turn === undefined) return;
      if (update._tag === "finished") yield* turns.saveTurn(turn.chatId, update.disk);
      else yield* turns.keepUpdate(turn, update);
    }),

    /** At start: settles the chats of agents that a new build stopped. */
    settleStopped: Effect.gen(function* () {
      for (const chatId of yield* repository.owed) {
        if ((yield* origins.get(chatId))?.kind !== "program") continue;
        const actor = yield* actors.get((yield* repository.automationRunId(chatId))!);
        if (actor?.stop === null) continue;
        yield* turns.settleFailed(chatId, UPDATED).pipe(
          sql.withTransaction,
          Effect.ignoreCause({
            log: "Error",
            message: `Settling the work in chat ${chatId} failed.`,
          }),
        );
      }
    }),

    /** The chats of a run's agents, by the actors whose work they do. */
    chatsOf: (runId: string) => origins.listForChartRun(ChartRunId.make(runId)),

    chatForToken: (token: string) =>
      [...current.values()].find((turn) => turn.token === token)?.chatId ?? null,

    /** Keeps the answer that a running agent returned, replacing the one before. */
    returnAnswer: Effect.fnUntraced(function* (chatId: ChatId, returned: Schema.Json) {
      const notRunning = new Refused({ reason: "not_running" });
      const actor = yield* repository.automationRunId(chatId);
      if (actor === null || (yield* repository.get(chatId))?.status !== "running")
        return yield* notRunning;
      const { contract } = yield* workOf(actor);
      // The files by the names that the agent knows them by.
      const files = (yield* repository.firstInput(chatId))?.attachments ?? [];
      const answer = readAnswer(contract, files, returned);
      if (Result.isFailure(answer)) return yield* new ResultRefused({ mismatch: answer.failure });
      const { send } = yield* Deferred.await(connected);
      const reply = yield* send(actor, "RETURN_ANSWER", answer.success);
      if (reply._tag === "Refused") return yield* notRunning;
    }),
  };
});
