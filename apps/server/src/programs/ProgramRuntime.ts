import type { CurrentActor } from "@t45/contracts/auth/Authorization";
import { automationParticipantId } from "@t45/contracts/models/Automation";
import { ChatId, InputId } from "@t45/contracts/models/Chat";
import { authorityIds } from "@t45/contracts/models/Participant";
import { generateId } from "@t45/contracts/models/primitives";
import {
  acceptsEvent,
  acceptsValue,
  type ProgramChart,
  type Execution,
  ProgramEvent,
  Refused,
  type WorkflowTarget,
} from "@t45/contracts/models/Program";
import { readScriptedReview } from "@t45/contracts/models/StepCalculator";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import type { Wire } from "shem/provider";
import * as Stream from "effect/Stream";
import { makeChanges } from "../persistence/Changes.ts";
import { makeWorker } from "../persistence/PendingWork.ts";
import { receive } from "./ProgramActor.ts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { makeAuthority } from "../auth/Authority.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { ChatService } from "../chats/ChatService.ts";
import { RunnerService } from "../runner/RunnerService.ts";
import { makeCatalog } from "./ProgramCatalog.ts";
import { makeProgramAutomation, type Launch } from "./ProgramAutomation.ts";
import {
  type Actor,
  type Delivery,
  makeProgramRepository,
  type Tree,
} from "./ProgramRepository.ts";

type Caller = CurrentActor["Service"];
type WorkflowHandler = (
  target: WorkflowTarget,
  execution: Execution,
  event?: ProgramEvent,
) => Effect.Effect<void>;
type Turn =
  | { type: "start"; programId: string; input: Schema.Json; launch?: Launch }
  | { type: "send"; event: ProgramEvent }
  | { type: "end"; id: string; output?: Schema.Json }
  | { type: "fail" | "stop" };

const decodeEvent = Schema.decodeUnknownSync(ProgramEvent);
const isEventName = Schema.is(ProgramEvent.fields.type);
const decodeJson = Schema.decodeUnknownSync(Schema.Json);
const decodeReason = Schema.decodeUnknownSync(Refused.fields.reason);
const decodeCall = Schema.decodeUnknownSync(
  Schema.Struct({ programId: Schema.String, input: Schema.Json }),
);
const isObject = Schema.is(Schema.Record(Schema.String, Schema.Json));
const refuse = (reason: Refused["reason"]) => new Refused({ reason });
const unavailable = () => refuse("unavailable");

const make = Effect.gen(function* () {
  const repository = yield* makeProgramRepository;
  const catalog = yield* makeCatalog(repository);
  const automation = yield* makeProgramAutomation;
  const authority = yield* makeAuthority;
  const chats = yield* ChatService;
  const history = yield* ChatRepository;
  const random = yield* SecureRandom.SecureRandom;
  const runner = yield* RunnerService;
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  const notifications = yield* makeWorker;
  const changes = makeChanges(sql);
  const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql.withTransaction(effect).pipe(Effect.catchTags({ SqlError: Effect.die }));
  const schedule = (effect: Effect.Effect<void>) =>
    sql.afterCommit(effect.pipe(Effect.forkIn(scope), Effect.asVoid));

  /** A ticket may itself start or stop programs. Never acquire its lock while holding a program. */
  const deliver = Effect.fnUntraced(function* (ticketId: string, handler: WorkflowHandler) {
    const consume = transaction(
      Effect.gen(function* () {
        const delivery = yield* repository.take(ticketId);
        if (!delivery) return false;
        yield* handler(delivery.target, delivery.execution, delivery.event);
        return true;
      }),
    );
    yield* consume.pipe(Effect.repeat({ while: Boolean }));
  });

  const resolve = Effect.fnUntraced(function* (tree: Tree, ids: ReadonlyArray<string>) {
    if (tree.initiatorChatId !== undefined) {
      const chat =
        tree.actors.length === 0
          ? yield* history.getForUpdate(tree.initiatorChatId)
          : yield* history.get(tree.initiatorChatId);
      if (chat?.status !== "running") return yield* unavailable();
      const caller = yield* authority.execution(chat.id, chat.agentId);
      if (!caller || !Equal.equals(tree.owner, authorityIds(caller))) return yield* unavailable();
      if (Equal.equals(ids, tree.owner)) return caller;
      const delegated = yield* authority.withPrograms(caller, ids.slice(tree.owner.length - 1, -1));
      if (!delegated) return yield* unavailable();
      return delegated;
    }
    const caller = yield* authority.resolve(ids);
    if (!caller) return yield* unavailable();
    return caller;
  });

  /** A tree's actor messages drain in one transaction. Only calls waiting for outside work survive it. */
  const apply = Effect.fnUntraced(function* (tree: Tree, turn: Turn) {
    const actors = new Map(tree.actors.map((actor) => [actor.execution.id, actor]));
    const work: Array<{ sender?: string; wire: Wire }> = [];
    const deliveries: Array<Delivery> = [];
    const scripts: Array<string> = [];
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const deliverToChart = (actor: Actor, chart: ProgramChart, wire: Wire) => {
      const id = actor.execution.id;
      const { snapshot, sent } = receive(chart, id, actor.snapshot, wire, now);
      actors.set(id, { ...actor, snapshot });
      work.push(...sent.map((message) => ({ sender: id, wire: message })));
    };
    const post = (caller: Caller, agentId: string, chatId: ChatId, text: Schema.Json) =>
      typeof text !== "string"
        ? Effect.fail(refuse("invalid_input"))
        : chats
            .send(
              {
                chatId,
                agentId,
                inputId: InputId.make(generateId()),
                text,
                attachments: [],
              },
              {
                userId: caller.id,
                role: caller.role,
                programIds: authorityIds(caller).slice(0, -1),
              },
            )
            .pipe(Effect.mapError(unavailable));

    const start = Effect.fnUntraced(function* (
      wire: Pick<Extract<Wire, { t: "call" }>, "handle" | "key" | "argument" | "replyTo">,
      parent?: Actor,
    ) {
      const { programId, input } = decodeCall(wire.argument);
      const id = wire.handle;
      for (
        let ancestor = parent;
        ancestor;
        ancestor = ancestor.parentId ? actors.get(ancestor.parentId) : undefined
      )
        if (ancestor.execution.programId === programId)
          return yield* refuse("recursive_invocation");
      const ids = [...(parent?.authorityIds ?? tree.owner)];
      const caller = yield* resolve(tree, ids);
      const definition = yield* catalog.find(caller, programId);
      if (!definition) return yield* unavailable();
      const { protocol } = definition.program;
      if (!acceptsValue(protocol.input, input)) return yield* refuse("invalid_input");
      if (definition.type === "chart") {
        ids.splice(-1, 0, "chart:" + programId);
        yield* resolve(tree, ids);
      }
      const actor: Actor = {
        execution: { id, programId, events: [], status: "running" },
        authorityIds: ids,
        ...(parent ? { parentId: parent.execution.id } : {}),
        protocol,
      };
      switch (definition.type) {
        case "agent": {
          const chatId = ChatId.make(yield* random.uuidV4());
          yield* post(caller, definition.agent.id, chatId, input);
          actors.set(id, { ...actor, chatId });
          break;
        }
        case "automation": {
          const automationId = definition.automation.id;
          const trigger: Launch =
            !parent && turn.type === "start" && turn.launch
              ? turn.launch
              : tree.initiatorChatId === undefined
                ? {
                    type: "manual",
                    startedByActorId: caller.id,
                    authorityIds: ids,
                    automationId,
                    executionId: id,
                  }
                : {
                    type: "agent",
                    programIds: ids.slice(tree.owner.length - 1, -1),
                    parentChatId: tree.initiatorChatId,
                    automationId,
                  };
          actors.set(
            id,
            yield* automation.start(actor, definition.automation, trigger, String(input ?? "")),
          );
          break;
        }
        case "calculator": {
          if (!isObject(input)) return yield* refuse("invalid_input");
          const script = {
            inputs: input,
            revision: DateTime.formatIso(definition.agent.updatedAt),
          };
          actors.set(id, { ...actor, script });
          scripts.push(id);
          break;
        }
        case "chart":
          deliverToChart(actor, definition.chart, {
            t: "invoke",
            method: "run",
            handle: id,
            key: wire.key,
            argument: input,
            replyTo: wire.replyTo,
          });
          break;
      }
    });

    const root = actors.get(tree.id);
    if (turn.type !== "start" && root?.execution.status !== "running")
      return yield* refuse("not_running");
    switch (turn.type) {
      case "start":
        yield* start({
          handle: tree.id,
          key: tree.id,
          argument: turn,
          replyTo: { kind: "client", id: tree.id },
        });
        break;
      case "send":
        if (!isEventName(turn.event.type)) return yield* refuse("invalid_event");
        work.push({ wire: { t: "element", handle: tree.id, value: turn.event, toCaller: false } });
        break;
      case "fail":
      case "stop":
        work.push({ wire: { t: "end", handle: tree.id, toCaller: false } });
        break;
      case "end":
        work.push({
          wire: {
            t: "end",
            handle: turn.id,
            toCaller: true,
            exit:
              turn.output === undefined ||
              !acceptsValue(actors.get(turn.id)!.protocol.output, turn.output)
                ? { _tag: "Interrupt" }
                : { _tag: "Success", value: turn.output },
          },
        });
        break;
    }

    for (const [index, { sender, wire }] of work.entries()) {
      // A mutual send loop must not hold a database transaction forever.
      if (index >= 1024) return yield* refuse("invalid_chart");
      if (wire.t === "call") {
        yield* start(wire, sender ? actors.get(sender) : undefined);
        continue;
      }
      if (wire.t !== "element" && wire.t !== "end") continue;
      const actor = actors.get(wire.handle);
      if (!actor || actor.execution.status !== "running") continue;
      if (wire.toCaller) {
        const { protocol, execution } = actor;
        const event = wire.t === "element" ? decodeEvent(wire.value) : undefined;
        if (event && !acceptsEvent(protocol.outgoing, event)) return yield* refuse("invalid_event");
        if (wire.t === "end" && wire.exit?._tag === "Failure")
          return yield* refuse(decodeReason(wire.exit.error));
        const output =
          wire.t === "end" && wire.exit?._tag === "Success"
            ? decodeJson(wire.exit.value)
            : undefined;
        if (output !== undefined && !acceptsValue(protocol.output, output))
          return yield* refuse("invalid_output");
        const updated: Execution = event
          ? { ...execution, events: [...execution.events, event] }
          : {
              ...execution,
              status: output === undefined ? "failed" : "completed",
              ...(output !== undefined && protocol.output ? { output } : {}),
            };
        actors.set(execution.id, { ...actor, execution: updated });
        if (tree.target && !actor.parentId)
          deliveries.push({ target: tree.target, execution: updated, ...(event ? { event } : {}) });
      }
      const recipient = wire.toCaller ? actor.parentId && actors.get(actor.parentId) : actor;
      if (!recipient || recipient.execution.status !== "running") continue;
      const { id, programId } = recipient.execution;
      if (!wire.toCaller && wire.t === "end") {
        const failed = turn.type === "fail" && id === tree.id;
        const stopped: Actor = {
          ...recipient,
          execution: { ...recipient.execution, status: failed ? "failed" : "stopped" },
        };
        if (failed && tree.target)
          deliveries.push({ target: tree.target, execution: stopped.execution });
        if (recipient.chatId) yield* chats.requestStop(recipient.chatId);
        actors.set(id, stopped);
        if (recipient.snapshot) {
          const definition = yield* repository.getDefinition(programId);
          if (definition) deliverToChart(stopped, definition.chart, wire);
        }
        continue;
      }
      const caller = yield* resolve(tree, recipient.authorityIds);
      const definition = yield* catalog.find(caller, programId);
      if (!definition) return yield* unavailable();
      if (!wire.toCaller && wire.t === "element") {
        const event = decodeEvent(wire.value);
        if (!acceptsEvent(recipient.protocol.incoming, event))
          return yield* refuse("invalid_event");
        if (definition.type === "agent" && recipient.chatId)
          yield* post(caller, definition.agent.id, recipient.chatId, event.data);
      }
      if (definition.type === "chart") deliverToChart(recipient, definition.chart, wire);
    }
    // Closed calls are no longer addressable. Keep only the public root and suspended calls.
    yield* repository.save({
      ...tree,
      actors: [...actors.values()].filter(
        ({ execution }) => execution.id === tree.id || execution.status === "running",
      ),
    });
    if (!tree.target) yield* changes.publishChange(tree.id);
    for (const delivery of deliveries) yield* repository.enqueue(delivery);
    if (deliveries.length) yield* sql.afterCommit(notifications.wake);
    for (const id of scripts) {
      const script = actors.get(id)!;
      if (script.execution.status === "running") yield* schedule(calculate(tree, script));
    }
    return actors.get(tree.id)!;
  });

  /** A rejected reply cannot be retried by rerunning the child. Interrupt the remaining tree. */
  const end = (tree: Tree, id: string, output?: Schema.Json): Effect.Effect<void> =>
    transaction(apply(tree, { type: "end", id, ...(output === undefined ? {} : { output }) })).pipe(
      Effect.catchTags({ ProgramRefused: () => apply(tree, { type: "fail" }) }),
      Effect.asVoid,
      Effect.orDie,
    );

  /** A calculator runs without network access in a disposable sandbox. Its saved inputs can be retried. */
  const calculate = (tree: Tree, actor: Actor): Effect.Effect<void> =>
    Effect.gen(function* () {
      const script = actor.script!;
      const output = yield* Effect.gen(function* () {
        const caller = yield* resolve(tree, actor.authorityIds);
        const implementation = yield* catalog.find(caller, actor.execution.programId);
        if (
          implementation?.type !== "calculator" ||
          DateTime.formatIso(implementation.agent.updatedAt) !== script.revision
        )
          return undefined;
        const result = yield* runner.runScript({
          files: implementation.agent.files,
          entrypoint: implementation.script.entrypoint,
          inputs: script.inputs,
        });
        return implementation.script.review ? readScriptedReview(result)?.outputs : result;
      }).pipe(Effect.orElseSucceed(() => undefined));
      yield* transaction(
        Effect.gen(function* () {
          const latest = yield* repository.get(tree.id, true);
          if (
            latest?.actors.some(
              ({ execution }) =>
                execution.id === actor.execution.id && execution.status === "running",
            )
          )
            yield* end(latest, actor.execution.id, output);
        }),
      );
    });

  const owned = Effect.fnUntraced(function* (caller: Caller, id: string, lock: boolean) {
    const tree = yield* repository.get(id, lock);
    if (
      !tree ||
      tree.target ||
      tree.initiatorChatId !== caller.chatId ||
      !Equal.equals(tree.owner, authorityIds(caller))
    )
      return yield* unavailable();
    return tree;
  });

  const rootOf = (tree: Tree) => tree.actors.find(({ execution }) => execution.id === tree.id)!;
  const stop = (tree: Tree) => apply(tree, { type: "stop" }).pipe(Effect.orDie);
  const stopAll = (load: Effect.Effect<ReadonlyArray<Tree>>) =>
    load.pipe(
      Effect.flatMap((trees) => Effect.forEach(trees, stop, { discard: true })),
      transaction,
    );
  const start = Effect.fnUntraced(function* (
    caller: Caller,
    turn: Extract<Turn, { type: "start" }>,
    target?: WorkflowTarget,
  ) {
    if (target) {
      const existing = yield* repository.runningIn(target.ticketId, target.stepId, target.slot);
      if (existing) {
        const running = rootOf(existing);
        if (
          target.isSpawned &&
          existing.target?.isSpawned &&
          running.execution.programId === turn.programId
        )
          return running;
        return yield* refuse("slot_taken");
      }
    }
    const tree: Tree = {
      id: generateId(),
      owner: authorityIds(caller),
      actors: [],
      ...(caller.chatId ? { initiatorChatId: caller.chatId } : {}),
      ...(target ? { target } : {}),
    };
    return yield* apply(tree, turn);
  }, transaction);
  const publicExecution = Effect.map((actor: Actor) => actor.execution);
  const getExecution = (actor: Caller, id: string) =>
    owned(actor, id, false).pipe(Effect.map(rootOf), publicExecution);
  return {
    create: catalog.create,
    list: catalog.list,
    start: (caller: Caller, programId: string, input: Schema.Json, target?: WorkflowTarget) =>
      start(caller, { type: "start", programId, input }, target).pipe(publicExecution),
    /** Compatibility for triggers and callers that identify a run by its first chat. */
    runAutomation: (caller: Caller, launch: Launch, input = "") =>
      start(caller, {
        type: "start",
        programId: automationParticipantId(launch.automationId),
        input,
        launch,
      }).pipe(Effect.map((actor) => actor.chatId!)),
    automationRun: (id: string) =>
      repository.get(id).pipe(
        Effect.map((tree) => {
          const actor = tree && rootOf(tree);
          return actor?.chatId ? { chatId: actor.chatId, status: actor.execution.status } : null;
        }),
      ),
    getExecution,
    watchExecution: (actor: Caller, id: string) =>
      changes
        .watch((changed) => changed === id, getExecution(actor, id))
        .pipe(Stream.takeUntil((execution) => execution.status !== "running")),
    send: Effect.fnUntraced(function* (actor: Caller, id: string, event: ProgramEvent) {
      return yield* apply(yield* owned(actor, id, true), { type: "send", event }).pipe(
        publicExecution,
      );
    }, transaction),
    stop: Effect.fnUntraced(function* (actor: Caller, id: string) {
      return yield* apply(yield* owned(actor, id, true), { type: "stop" }).pipe(publicExecution);
    }, transaction),
    stopForStep: (stepId: string) => stopAll(repository.invokedBy(stepId)),
    stopForTicket: (ticketId: string) => stopAll(repository.forTicket(ticketId)),
    listForStep: (ids: ReadonlyArray<string>) =>
      Effect.map(repository.forCalls(ids), (trees) =>
        trees.map((tree) => ({
          slot: tree.target!.slot,
          isSpawned: tree.target!.isSpawned ?? false,
          execution: rootOf(tree).execution,
        })),
      ),
    command: Effect.fnUntraced(function* (
      ticketId: string,
      stepId: string,
      slot: string,
      event: ProgramEvent | null,
    ) {
      const tree = yield* repository.runningIn(ticketId, stepId, slot);
      if (!tree) return yield* refuse("not_running");
      return yield* apply(tree, event ? { type: "send", event } : { type: "stop" }).pipe(
        Effect.asVoid,
      );
    }, transaction),
    chatEnded: Effect.fnUntraced(function* (chatId: ChatId) {
      const trees = yield* repository.forChat(chatId);
      if (!trees.length) return;
      const chat = yield* history.get(chatId);
      if (chat?.status === "running") return;
      for (const tree of trees) {
        if (tree.initiatorChatId === chatId) {
          yield* stop(tree);
          continue;
        }
        const actor = tree.actors.find(
          (actor) => actor.chatId === chatId && actor.execution.status === "running",
        );
        if (!actor) continue;
        if (actor.phase && chat?.status === null) {
          const next = yield* resolve(tree, actor.authorityIds).pipe(
            Effect.flatMap((caller) => automation.advance(actor, caller)),
            Effect.option,
          );
          if (next._tag === "Some") {
            yield* repository.save({
              ...tree,
              actors: tree.actors.map((child) => (child === actor ? next.value : child)),
            });
          } else yield* end(tree, actor.execution.id);
          continue;
        }
        const output =
          chat?.status !== null
            ? undefined
            : actor.expectsResult
              ? yield* history.origins.returned(chatId)
              : ((yield* chats.finalAnswer(chatId)) ?? "");
        yield* end(tree, actor.execution.id, output);
      }
    }, transaction),
    onWorkflowEvent: Effect.fnUntraced(function* (handler: WorkflowHandler) {
      yield* notifications.start(
        Effect.gen(function* () {
          for (const { id } of yield* repository.pendingTickets) yield* deliver(id, handler);
        }),
      );
      for (const tree of yield* repository.pendingScripts)
        for (const actor of tree.actors)
          if (actor.execution.status === "running" && actor.script)
            yield* schedule(calculate(tree, actor));
    }),
  };
});

export class ProgramRuntime extends Context.Service<ProgramRuntime, Effect.Success<typeof make>>()(
  "t45/programs/ProgramRuntime",
) {
  static get layer() {
    return layer;
  }
}
const layer = Layer.effect(ProgramRuntime, make);
