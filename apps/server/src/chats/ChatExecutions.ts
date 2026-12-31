import type { Chat, ChatId } from "@t45/contracts/models/Chat";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { RunnerService } from "../runner/RunnerService.ts";
import { type AgentTurns, messageOf, type Posted, RUNNER_LOST_REPORT } from "./AgentTurns.ts";
import { ChatDisks } from "./ChatDisks.ts";
import { ChatEvents } from "./ChatEvents.ts";
import { rootSessionId } from "./ChatIds.ts";
import { ChatRepository } from "./ChatRepository.ts";
import { Restarts } from "./Restarts.ts";

/** The only one running a chat's executions; a stop asks it to end the current one. */
interface Owner {
  stop: Deferred.Deferred<void>;
  readonly token: string;
}

/**
 * One execution at a time per conversation while it is owed one. It starts from the agent's current
 * setup, the disk the last finished execution left, and inputs missing from that disk. Stored
 * messages and sessions are retained when execution stops or fails. Automations' runs have their own
 * lifecycle, in `AutomationRuns.ts`.
 */
export const make = Effect.fnUntraced(function* (turns: AgentTurns) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const restarts = yield* Restarts;
  const disks = yield* ChatDisks;
  const repository = yield* ChatRepository;
  const changes = yield* ChatEvents;
  const runner = yield* RunnerService;
  const scope = yield* Effect.scope;
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const owners = new Map<ChatId, Owner>();

  const publish = (chatId: ChatId, kind: "chat" | "questions") => changes.publish({ kind, chatId });

  const clearQuestions = (chatId: ChatId) =>
    Effect.gen(function* () {
      if (yield* repository.setQuestions(chatId, [])) yield* publish(chatId, "questions");
    });

  /** Commits what a finished execution wrote; the chat stays owed while an input is pending. */
  const end = (chatId: ChatId, status: "failed" | null, disk?: Uint8Array) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          if ((yield* repository.get(chatId))?.status !== "running") return;
          yield* turns.settleMessages(chatId);
          if (disk !== undefined) {
            // SQL rollback cannot undo this replacement; a failed commit can leave the disk ahead of the rows.
            yield* disks.save(chatId, disk);
            yield* repository.commit(chatId);
            if ((yield* repository.pendingInputs(chatId)).length > 0) return;
          }
          yield* repository.setStatus(chatId, status, yield* nowIso);
          yield* sql.afterCommit(publish(chatId, "chat"));
        }),
      )
      .pipe(Effect.orDie);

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
  const execute = (chat: Chat, token: string) =>
    Effect.gen(function* () {
      const chatId = chat.id;
      yield* clearQuestions(chatId);
      const setup = (yield* turns.setupOf(chat.agentId))!;
      const { model, key } = yield* turns.chooseKey(setup.agent);
      const request = yield* turns.requestOf(chat, setup, { model, key: key.secret, token });
      let isKeyRefused = false;
      yield* runner.execute(request).pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (event._tag !== "finished") {
              if (yield* turns.keepUpdate({ chatId, keyName: key.name }, event))
                isKeyRefused = true;
            }
            // Refused its key, its owner runs the chat again, from the disk before this execution.
            else if (event.outcome !== "failed" || !isKeyRefused)
              yield* end(chatId, event.outcome, event.disk);
          }),
        ),
      );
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
            yield* end(chat.id, "failed");
          }),
      ),
    );

  /** A stop ends the current execution and clears its transient questions. */
  const own = (chatId: ChatId, owner: Owner) =>
    Effect.gen(function* () {
      while (true) {
        const chat = yield* owed(chatId);
        if (chat === null) return;
        const stopped = yield* execute(chat, owner.token).pipe(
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
      return yield* turns.filesOf(posted.payload.attachments.map((file) => file.id)).pipe(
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
