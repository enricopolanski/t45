/**
 * Automations' runs, each an actor of the `automationRun` chart through its queue, its phases and
 * the reminder of its result. The chart decides what comes next; here is what T45 writes when it
 * does: a chat per phase, its status and reports, and what follows the run's end.
 */
import {
  type AskedForResult,
  automationRun,
  type BetweenPhases,
  type Waiting,
  type Working,
} from "@t45/charts/automation-run";
import { OpenCode } from "@t45/charts/capabilities/OpenCode";
import { AutomationDefinition, hashOf } from "@t45/charts/definition";
import type { RunAgent } from "@t45/charts/programs/run-agent";
import type { Agent } from "@t45/contracts/models/Agent";
import { checkResult, type Phase, ResultRefused } from "@t45/contracts/models/Automation";
import {
  ChatId,
  InputId,
  type InputPayload,
  inputRefusal,
  type Refusal,
  Refused,
} from "@t45/contracts/models/Chat";
import type { AutomationOrigin, Trigger } from "@t45/contracts/models/ChatOrigin";
import type { AutomationSkipReason } from "@t45/contracts/models/Workflow";
import type { CapabilitySettings, ExecutionUpdate } from "@t45/contracts/resources/Runner";
import type { ActorState } from "@t45/execution-engine/core";
import type { SavedChange } from "@t45/execution-engine/host";
import type { StartedRun } from "@t45/execution-engine/programs";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Struct from "effect/Struct";

import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { DefinitionRepository, definitionVersionOf } from "../engine/DefinitionRepository.ts";
import { Engine } from "../engine/Engine.ts";
import type { AgentTurns } from "./AgentTurns.ts";
import { ChatDisks } from "./ChatDisks.ts";
import { ChatEvents } from "./ChatEvents.ts";
import { ChatRepository } from "./ChatRepository.ts";
import * as PromptService from "./PromptService.ts";

/** The model and key that every run of a benchmark's instance takes. */
export interface ExecutionModel {
  readonly model: string;
  readonly key: Redacted.Redacted<string>;
}

type RunState = ActorState<(typeof automationRun)["definition"]["state"]>;
type OpenRun = Waiting | Working | AskedForResult | BetweenPhases;
const isOpen = (state: RunState): state is OpenRun => "chatId" in state;

/** What a phase's chat starts with. */
type PhaseStart = {
  readonly trigger: Trigger;
  readonly title: string;
  readonly input: InputPayload;
};

type NextPhaseHandler = (
  ended: AutomationOrigin,
  automation: NonNullable<AutomationDefinition["automation"]>,
  phase: AutomationDefinition["phases"][number],
) => Effect.Effect<PhaseStart, Refused>;

/** Why a phase or an automation of a step didn't start, by why its chat was refused. */
export const SKIP_REASON_OF_CHAT_REFUSAL: Partial<Record<Refusal, AutomationSkipReason>> = {
  agent_unavailable: "automation_unavailable",
  input_too_long: "step_too_large",
  too_many_files: "step_too_large",
  images_too_large: "step_too_large",
  file_unavailable: "file_unavailable",
};

const encodeDefinition = Schema.encodeSync(AutomationDefinition);
const decodeDefinition = Schema.decodeUnknownEffect(AutomationDefinition);

type EndHandler = (chatId: ChatId, skipReason: AutomationSkipReason | null) => Effect.Effect<void>;

const RESULT_REMINDER_ID = InputId.make("result-reminder");
const RESULT_REMINDER =
  "You ended your run without calling run_return_result. Call it now, once, with your result as your input asked, then end.";

export const make = Effect.fnUntraced(function* (
  turns: AgentTurns,
  {
    executionModel,
    continueConversations,
  }: {
    readonly executionModel: ExecutionModel | undefined;
    /** At start, once the runs that the update or restart ended are settled. */
    readonly continueConversations: Effect.Effect<void>;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const engine = yield* Engine;
  const definitions = yield* DefinitionRepository;
  const automations = yield* AutomationRepository;
  const attachments = yield* AttachmentRepository;
  const disks = yield* ChatDisks;
  const repository = yield* ChatRepository;
  const changes = yield* ChatEvents;
  const scope = yield* Effect.scope;
  const { origins } = repository;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql.withTransaction(effect).pipe(Effect.catchTags({ SqlError: Effect.die }));

  const endHandler = yield* Deferred.make<EndHandler>();
  const nextPhaseHandler = yield* Deferred.make<NextPhaseHandler>();
  /** The turn each run is on. In memory, because it ends with the server. */
  const current = new Map<
    string,
    { readonly chatId: ChatId; readonly token: string; readonly keyName: string | null }
  >();

  const publishLater = (chatId: ChatId, kind: "chat" | "inputs" | "posted") =>
    sql.afterCommit(changes.publish({ kind, chatId }));
  const report = Effect.fnUntraced(function* (chatId: ChatId, message: string) {
    yield* repository.appendReport(chatId, { message, at: yield* DateTime.now });
    yield* publishLater(chatId, "chat");
  });

  const definitionOf = (version: string) =>
    definitions
      .get(definitionVersionOf(version)!)
      .pipe(Effect.flatMap(decodeDefinition), Effect.orDie);

  const createChat = Effect.fnUntraced(function* (
    chatId: ChatId,
    runId: string,
    agentId: Agent["id"],
    { trigger, title, input }: PhaseStart,
    uploader: string | null,
  ) {
    const refusal = inputRefusal(input, PromptService.format(input).length);
    if (refusal !== null) return yield* new Refused({ reason: refusal });
    const at = yield* nowIso;
    yield* repository.insert({ id: chatId, agentId, title, at, automationRunId: runId });
    yield* origins.insert({ kind: "automation", chatId, trigger });
    yield* attachments.bindToChat(chatId, input.attachments, uploader);
    const inputId = InputId.make(yield* random.uuidV4());
    yield* repository.addInput(chatId, { inputId, payload: input, at });
    yield* repository.markRunning(chatId, at);
    yield* publishLater(chatId, "posted");
  });

  const settle = Effect.fnUntraced(function* (
    chatId: ChatId,
    status: "failed" | "interrupted" | null,
  ) {
    yield* turns.settleMessages(chatId);
    yield* repository.setStatus(chatId, status, yield* nowIso);
    yield* publishLater(chatId, "chat");
  });

  /** Ends a run in its last chat. */
  const complete = Effect.fnUntraced(function* (
    chatId: ChatId,
    skipReason: AutomationSkipReason | null,
  ) {
    yield* settle(chatId, null);
    yield* (yield* Deferred.await(endHandler))(chatId, skipReason);
  });
  const fail = Effect.fnUntraced(function* (chatId: ChatId, reason: string | null) {
    // It can quote what a program printed, and reports are JSONB, which refuses a \u0000.
    if (reason !== null) yield* report(chatId, `Failed: ${reason.replaceAll("\u0000", "")}`.trim());
    yield* settle(chatId, "failed");
    yield* (yield* Deferred.await(endHandler))(chatId, null);
  });

  const remindOfResult = Effect.fnUntraced(function* (chatId: ChatId) {
    yield* repository.addInput(chatId, {
      inputId: RESULT_REMINDER_ID,
      payload: { text: RESULT_REMINDER, attachments: [] },
      at: yield* nowIso,
    });
    yield* publishLater(chatId, "inputs");
  });

  /**
   * Starts the oldest waiting run that the queue has a place for, or else tells one that it waits;
   * false once there is nothing left to do. One run at a time: a transaction that held several could
   * deadlock with one that stops them.
   */
  const admitNext: (name: string) => Effect.Effect<boolean> = Effect.fnUntraced(function* (name) {
    yield* repository.lockRunQueue(name);
    const open = (yield* hosted.listOpen).flatMap(({ id, state }) =>
      isOpen(state) && state.queue?.name === name ? [{ id, state, queue: state.queue }] : [],
    );
    const waiting = open.filter(({ state }) => state._tag === "Waiting");
    const working = open.length - waiting.length;
    const next = waiting.find(({ queue }) => working < queue.maxRuns);
    if (next !== undefined) {
      yield* hosted.send(next.id, "TURN_CAME");
      return true;
    }
    for (const { state, queue } of waiting) {
      if ((yield* repository.get(state.chatId))?.reports != null) continue;
      yield* report(
        state.chatId,
        `Waiting in the queue "${name}", which runs ${queue.maxRuns} at a time.`,
      );
      return true;
    }
    return false;
  }, transaction);
  /** In the background, and until it's done: nothing else would go on with what waits for it. */
  const forkUntilDone = <A>(what: string, effect: Effect.Effect<A>) =>
    effect.pipe(
      Effect.tapCause((cause) => Effect.logError(`${what} failed, and is tried again`, cause)),
      Effect.sandbox,
      Effect.retry(Schedule.spaced("5 seconds")),
      Effect.orDie,
      Effect.forkIn(scope),
    );
  const admitWaiting = (name: string) =>
    forkUntilDone(
      `Starting runs of "${name}"`,
      Effect.repeat(admitNext(name), { while: (isGoingOn) => isGoingOn }),
    );

  /** The ended phase's chat stays running until the next one is there, so nobody sees a gap. */
  const startNextPhase: (runId: string) => Effect.Effect<void, Refused> = Effect.fnUntraced(
    function* (runId) {
      const ended = (yield* hosted.state(runId)) as RunState;
      if (ended._tag !== "BetweenPhases") return;
      const reply = yield* hosted.send(runId, "START_PHASE");
      if (reply._tag === "Refused") return;
      const next = reply.state as RunState;
      if (next._tag !== "Working") return;
      yield* settle(ended.chatId, null);
      const { automation, phases } = yield* definitionOf((yield* hosted.saved(runId))!.version);
      const phase = phases[next.phase]!;
      const origin = (yield* origins.get(ended.chatId)) as AutomationOrigin;
      const start = yield* (yield* Deferred.await(nextPhaseHandler))(origin, automation!, phase);
      yield* createChat(next.chatId, runId, phase.agent.id, start, null);
    },
    transaction,
  );
  const handOver = (runId: string): Effect.Effect<unknown> =>
    forkUntilDone(
      `Starting the next phase of run ${runId}`,
      startNextPhase(runId).pipe(
        Effect.catchTags({
          // Such as when the step has become too large.
          ChatRefused: ({ reason }) =>
            hosted.send(runId, "SKIP_PHASES", {
              reason: SKIP_REASON_OF_CHAT_REFUSAL[reason] ?? "automation_unavailable",
            }),
        }),
      ),
    );

  /** Stops the run that `chatId` is a phase of, whichever phase it is on; false if it has ended. */
  const stop: (chatId: ChatId) => Effect.Effect<boolean> = Effect.fnUntraced(function* (chatId) {
    const runId = yield* repository.automationRunId(chatId);
    return runId !== null && (yield* hosted.send(runId, "STOP"))._tag === "Accepted";
  });

  const save = Effect.fnUntraced(function* (change: SavedChange) {
    const { actor, tag, crash } = change;
    const before = change.before as RunState;
    const after = change.after as RunState;
    if (!isOpen(before)) {
      if (isOpen(after) && after.queue !== null)
        yield* sql.afterCommit(admitWaiting(after.queue.name));
      return;
    }
    const { chatId, queue } = before;
    if (crash === undefined && isOpen(after)) {
      if (tag === "RETURN_RESULT") yield* origins.saveResult(chatId, after.result);
      else if (tag === "TURN_CAME") {
        if ((yield* repository.get(chatId))?.reports != null)
          yield* report(chatId, "Started: its turn in the queue came.");
      } else if (after._tag === "BetweenPhases" && before._tag !== "BetweenPhases")
        yield* sql.afterCommit(handOver(actor));
      else if (after._tag === "AskedForResult" && before._tag === "Working")
        yield* remindOfResult(chatId);
      return;
    }
    if (crash !== undefined) {
      yield* Effect.logError("The chart of an automation's run crashed", { chatId, crash });
      yield* fail(chatId, "the run stopped unexpectedly. The server log has the details.");
    } else if (after._tag === "RunFailed") yield* fail(chatId, after.reason);
    else if (after._tag === "Completed") yield* complete(chatId, after.skipReason);
    else {
      yield* settle(chatId, "interrupted");
      // Its agent waited for them.
      for (const child of yield* origins.listRunningChildren(chatId)) yield* stop(child);
    }
    yield* sql.afterCommit(Effect.sync(() => current.delete(actor)));
    if (queue !== null) yield* sql.afterCommit(admitWaiting(queue.name));
  });

  const settingsOf = Effect.fnUntraced(
    function* ({ actor, version, input }: StartedRun) {
      const { chatId: id, phase } = input as typeof RunAgent.definition.input.Type;
      const chatId = ChatId.make(id);
      const chat = (yield* repository.get(chatId))!;
      const setup = (yield* definitionOf(version)).phases[phase]!;
      const { model, key } =
        executionModel === undefined
          ? yield* turns.chooseKey(setup.agent)
          : { model: executionModel.model, key: { secret: executionModel.key, name: null } };
      const token = yield* random.uuidV4();
      current.set(actor, { chatId, token, keyName: key.name });
      const request = yield* turns.requestOf(chat, setup, { model, key: key.secret, token });
      return new Map<string, CapabilitySettings>([
        [OpenCode.key, { _tag: "OpenCode", request, canChangeKey: executionModel === undefined }],
      ]);
    },
    Effect.mapError(({ reason }) => reason),
  );

  const keepUpdate = Effect.fnUntraced(function* (
    { actor, input }: StartedRun,
    update: ExecutionUpdate,
  ) {
    const chatId = ChatId.make((input as typeof RunAgent.definition.input.Type).chatId);
    if (update._tag !== "finished")
      return yield* Effect.asVoid(
        turns.keepUpdate({ chatId, keyName: current.get(actor)?.keyName ?? null }, update),
      );
    yield* transaction(
      Effect.gen(function* () {
        yield* turns.settleMessages(chatId);
        // SQL rollback cannot undo this replacement; a failed commit can leave the disk ahead of the rows.
        yield* disks.save(chatId, update.disk);
        yield* repository.commit(chatId);
      }),
    );
  });

  /** A run that a new build stopped, or that an older T45 ran without an actor. */
  const settleStopped = Effect.fnUntraced(function* (
    chatId: ChatId,
    { trigger }: AutomationOrigin,
  ) {
    // Only these runs are there for their result.
    const isDone =
      (trigger.type === "agent" || trigger.type === "webhook") &&
      (yield* origins.result(chatId)) !== null &&
      (yield* repository.pendingInputs(chatId)).length === 0;
    if (isDone) yield* complete(chatId, null);
    else yield* fail(chatId, "T45 was updated during the run. Run it again.");
  }, transaction);

  const settleAtStart: Effect.Effect<void> = Effect.gen(function* () {
    const open = yield* hosted.listOpen;
    const openIds = new Set(open.map(({ id }) => id));
    for (const chatId of yield* repository.owed) {
      const origin = yield* origins.get(chatId);
      if (origin?.kind !== "automation") continue;
      const runId = yield* repository.automationRunId(chatId);
      if (runId !== null && openIds.has(runId)) continue;
      yield* Effect.ignoreCause(settleStopped(chatId, origin), {
        log: "Error",
        message: `Settling the run in chat ${chatId} failed.`,
      });
    }
    yield* continueConversations;
    const queues = open.flatMap(({ state }) =>
      state._tag === "Waiting" && state.queue !== null ? [state.queue.name] : [],
    );
    for (const name of new Set(queues)) yield* admitWaiting(name);
    for (const { id, state } of open) if (state._tag === "BetweenPhases") yield* handOver(id);
  });

  const hosted = yield* engine.register({
    chart: automationRun,
    save,
    settingsOf,
    onUpdate: keepUpdate,
    onResumed: settleAtStart,
  });

  return {
    /**
     * Starts a run in the caller's transaction, on the automation and the setup of its agents as
     * they are now, and returns the chat of its first phase.
     */
    start: Effect.fnUntraced(function* (
      agentId: Agent["id"],
      {
        uploader,
        nextPhases,
        skipReason,
        ...first
      }: PhaseStart & {
        readonly uploader: string | null;
        readonly nextPhases: ReadonlyArray<Phase>;
        readonly skipReason: AutomationSkipReason | null;
      },
    ) {
      const { trigger, input } = first;
      const setup = yield* turns.setupOf(agentId);
      if (setup?.agent.status !== "active")
        return yield* new Refused({ reason: "agent_unavailable" });
      const automation = yield* automations.get(trigger.automationId);
      const stepContext = automation?.stepContext ?? "included";
      const definition: AutomationDefinition = {
        automation:
          automation === null
            ? null
            : Struct.pick(automation, ["id", "title", "resultSchema", "runQueue"]),
        phases: [
          {
            prompt: automation?.prompt ?? input.text,
            stepContext,
            ...setup,
          },
          ...(yield* Effect.forEach(nextPhases, (phase) =>
            Effect.map(turns.setupOf(phase.agentId), (setup) => ({
              prompt: phase.prompt,
              stepContext: phase.stepContext ?? stepContext,
              ...setup!,
            })),
          )),
        ],
      };
      const chatId = ChatId.make(yield* random.uuidV4());
      const following = yield* Effect.forEach(nextPhases, (_, index) =>
        Effect.map(random.uuidV4(), (id) => ({ chatId: ChatId.make(id), phase: index + 1 })),
      );
      yield* hosted.start(
        chatId,
        {
          phases: [{ chatId, phase: 0 }, ...following],
          skipReason,
          queue: automation?.runQueue ?? null,
          // Only agents' and webhooks' runs are told the schema.
          asksForResult:
            executionModel === undefined &&
            (trigger.type === "agent" || trigger.type === "webhook") &&
            automation?.resultSchema !== undefined,
        },
        { version: hashOf(definition), content: encodeDefinition(definition) },
      );
      yield* createChat(chatId, chatId, agentId, first, uploader);
      return chatId;
    }, transaction),
    stop,
    /** Lets the turn of the run whose phase `chatId` is finish, without any further phase. */
    closeStep: Effect.fnUntraced(function* (chatId: ChatId) {
      const runId = yield* repository.automationRunId(chatId);
      if (runId !== null) yield* hosted.send(runId, "CLOSE_STEP");
    }),
    /** Keeps the result a running agent returned, replacing the one it returned before. */
    returnResult: Effect.fnUntraced(function* (chatId: ChatId, result: Schema.Json) {
      const notRunning = new Refused({ reason: "not_running" });
      if ((yield* repository.get(chatId))?.status !== "running") return yield* notRunning;
      const runId = yield* repository.automationRunId(chatId);
      if (runId === null) return yield* new ResultRefused({});
      const { automation } = yield* definitionOf((yield* hosted.saved(runId))!.version);
      if (automation?.resultSchema === undefined) return yield* new ResultRefused({});
      const checked = checkResult(automation.resultSchema, result);
      if (Result.isFailure(checked)) return yield* new ResultRefused({ mismatch: checked.failure });
      const reply = yield* hosted.send(runId, "RETURN_RESULT", { result });
      if (reply._tag === "Refused") return yield* notRunning;
    }),
    chatForToken: (token: string) =>
      [...current.values()].find((turn) => turn.token === token)?.chatId ?? null,
    /** Called in the transaction that ends a run, unless someone stopped it. */
    onEnd: (handler: EndHandler) => Deferred.succeed(endHandler, handler),
    /** Says what the next phase's chat starts with, in the transaction that ends the one before. */
    onNextPhase: (handler: NextPhaseHandler) => Deferred.succeed(nextPhaseHandler, handler),
  };
});
