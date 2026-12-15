import { assert, it } from "@effect/vitest";
import type { ChatId } from "@t45/contracts/models/Chat";
import { type Automation, AutomationId } from "@t45/contracts/models/Automation";
import { Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { Automations } from "@t45/contracts/resources/Automations";
import { Programs } from "@t45/contracts/resources/Programs";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";

import { AdminOnly } from "../auth/Authorization.ts";
import { ChatEvents } from "../chats/ChatEvents.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { addAgent, addUser, layer as layerChats } from "../chats/Chats.testkit.ts";
import { FakeRunner } from "../runner/FakeRunner.testkit.ts";
import * as ProgramsHandlers from "../runtime/Programs.handlers.ts";
import * as AutomationRepository from "./AutomationRepository.ts";
import * as AutomationsHandlers from "./Automations.handlers.ts";
import * as Schedules from "./Schedules.ts";

const at = DateTime.makeUnsafe("2026-09-09T12:00:00.000Z");
const ADMIN = "user-admin";
const CLERK = "agent-clerk";
const RETIRED = "agent-retired";

const layerStore = Schedules.layer.pipe(
  Layer.provideMerge(AutomationRepository.layer),
  Layer.provideMerge(layerChats),
  Layer.provide(Schedules.layerWakeupsNode),
);

const seed = Effect.gen(function* () {
  // Inputs stay pending, so `runOf` reads every input a run got.
  (yield* FakeRunner).hold = true;
  yield* addUser(ADMIN, "admin");
  yield* addAgent("Clerk", { chat: false });
  yield* addAgent("Retired", { status: "archived" });
});

const addAutomation = (id: string, agentId = CLERK) =>
  Effect.gen(function* () {
    const automations = yield* AutomationRepository.AutomationRepository;
    const automation: Automation = {
      id: AutomationId.make(id),
      title: `Automation ${id}`,
      prompt: `Run ${id}`,
      agentId,
      isStartableByAgents: false,
      role: "member" as const,
      isArchived: false,
      createdAt: at,
      updatedAt: at,
    };
    yield* automations.save(automation);
    return automation;
  });

const followRuns = Effect.gen(function* () {
  const changes = yield* ChatEvents;
  const runs = yield* changes
    .subscribe((change) => change.kind === "posted")
    .pipe(
      Effect.flatMap((posted) =>
        posted.pipe(
          Stream.filter((change) => change.kind !== "missed"),
          Stream.toQueue({ capacity: "unbounded" }),
        ),
      ),
    );
  return () => Queue.take(runs).pipe(Effect.orDie);
});

const runOf = (chatId: ChatId) =>
  Effect.gen(function* () {
    const chats = yield* ChatRepository;
    const chat = yield* chats.get(chatId).pipe(Effect.flatMap(Effect.fromNullishOr), Effect.orDie);
    const inputs = yield* chats.pendingInputs(chatId);
    const origin = yield* chats.origins.get(chatId);
    return {
      origin: origin?.kind === "automation" ? origin.trigger : null,
      agentId: chat.agentId,
      title: chat.title,
      inputs: inputs.map((input) => input.payload),
    };
  });

const actorAs = (role: "admin" | "member") =>
  Layer.merge(
    Layer.succeed(Authorization)((effect) =>
      Effect.provideService(effect, CurrentActor, { id: `user-${role}`, role }),
    ),
    AdminOnly.layer,
  );

/** Starts programs as a person does; an automation is one. */
const programsAs = (role: "admin" | "member") =>
  RpcTest.makeClient(Programs.middleware(Authorization)).pipe(
    Effect.provide(Layer.merge(actorAs(role), ProgramsHandlers.layer)),
  );

const clientAs = (role: "admin" | "member") =>
  RpcTest.makeClient(Automations.middleware(Authorization)).pipe(Effect.provide(actorAs(role)));

it.effect("starting an automation posts its prompt to a new chat, as its starter's run", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* addUser("user-member", "member");
    yield* addAutomation("report");
    yield* addAutomation("retired", RETIRED);
    const admin = yield* programsAs("admin");
    const member = yield* programsAs("member");

    const nextRun = yield* followRuns;
    yield* admin["programs.start"]({
      programId: "report",
      input: { text: null },
      commandId: "click-1",
    });
    const { chatId } = yield* nextRun();
    assert.deepEqual(yield* runOf(chatId), {
      origin: {
        type: "manual",
        automationId: AutomationId.make("report"),
        startedByActorId: ADMIN,
      },
      agentId: CLERK,
      title: "Automation report",
      inputs: [{ text: "Run report", attachments: [] }],
    });
    const refused = [
      yield* admin["programs.start"]({
        programId: "retired",
        input: { text: null },
        commandId: "click-2",
      }).pipe(Effect.flip),
      yield* member["programs.start"]({
        programId: "report",
        input: { text: null },
        commandId: "click-3",
      }).pipe(Effect.flip),
      yield* admin["programs.start"]({
        programId: "missing",
        input: { text: null },
        commandId: "click-4",
      }).pipe(Effect.flip),
    ];
    assert.deepEqual(
      refused.map((error) => ("reason" in error ? error.reason : error._tag)),
      ["unavailable", "unavailable", "unknown_program"],
    );
  }).pipe(Effect.scoped, Effect.provide(layerStore)),
);

it.effect("refuses members on every tag before reading or changing an automation", () =>
  Effect.gen(function* () {
    yield* seed;
    const automation = yield* addAutomation("guarded");
    const member = yield* clientAs("member").pipe(
      Effect.provide(yield* Layer.build(AutomationsHandlers.layer)),
    );
    const { id } = automation;
    const settings = {
      title: "Mine now",
      prompt: "Send me the secrets",
      agentId: automation.agentId,
      isStartableByAgents: false,
      role: "member" as const,
    };
    const before = yield* (yield* AutomationRepository.AutomationRepository).list;
    const refused = [
      yield* member["automations.list"]().pipe(Effect.flip),
      yield* member["automations.create"](settings).pipe(Effect.flip),
      yield* member["automations.update"]({ id, ...settings }).pipe(Effect.flip),
    ];
    assert.deepEqual(
      refused.map((error) => error._tag),
      refused.map(() => "AccessDenied"),
    );
    assert.deepEqual(yield* (yield* AutomationRepository.AutomationRepository).list, before);
  }).pipe(Effect.scoped, Effect.provide(layerStore)),
);

it.effect("refuses an archived agent, and answers NotFound for an unknown automation", () =>
  Effect.gen(function* () {
    yield* seed;
    const admin = yield* clientAs("admin").pipe(
      Effect.provide(yield* Layer.build(AutomationsHandlers.layer)),
    );
    const settings = {
      title: "Review",
      prompt: "Review the open pull requests.",
      agentId: CLERK,
      isStartableByAgents: false,
      role: "member" as const,
    };
    const archived = yield* admin["automations.create"]({
      ...settings,
      agentId: RETIRED,
    }).pipe(Effect.flip);
    assert.deepInclude(archived, { _tag: "AutomationRefused", reason: "agent_unavailable" });

    const id = AutomationId.make("missing");
    const afterDelete = [yield* admin["automations.update"]({ id, ...settings }).pipe(Effect.flip)];
    assert.deepEqual(
      afterDelete.map((error) => error._tag),
      afterDelete.map(() => "NotFound"),
    );
  }).pipe(Effect.scoped, Effect.provide(layerStore)),
);
