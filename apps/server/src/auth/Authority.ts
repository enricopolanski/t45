import { automationRunning } from "@t45/capabilities/automation-running";
import { CurrentActor } from "@t45/contracts/auth/Authorization";
import {
  AutomationId,
  automationParticipant,
  authorizeAgent,
  canRun,
} from "@t45/contracts/models/Automation";
import type { ChatId } from "@t45/contracts/models/Chat";
import type { ChatOrigin } from "@t45/contracts/models/ChatOrigin";
import {
  type Actor,
  authorityIds,
  hasCapability,
  membershipIds,
  resolveAuthority,
} from "@t45/contracts/models/Participant";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { makeProgramRepository } from "../programs/ProgramRepository.ts";
import { makeActiveActor } from "./Authentication.ts";

/** Internal work and lookups about other participants don't inherit a caller's delegation. */
export const currentAuthority = (id: string) =>
  Effect.map(Effect.serviceOption(CurrentActor), (context) => {
    const actor = Option.getOrUndefined(context);
    return actor?.id === id ? actor : undefined;
  });

export const participantIds = (id: string) =>
  Effect.map(currentAuthority(id), (actor) => (actor === undefined ? [id] : authorityIds(actor)));

export const memberIds = (id: string) =>
  Effect.map(currentAuthority(id), (actor) => (actor === undefined ? [id] : membershipIds(actor)));

export const makeAuthority = Effect.gen(function* () {
  const active = yield* makeActiveActor;
  const agents = yield* AgentRepository;
  const chats = yield* ChatRepository;
  const automations = yield* AutomationRepository;
  const programs = yield* makeProgramRepository;

  const chart = Effect.fnUntraced(function* (id: string) {
    if (!id.startsWith("chart:")) return null;
    const definition = yield* programs.getDefinition(id.slice("chart:".length));
    if (!definition) return null;
    const creator = yield* active(definition.creatorId);
    if (!creator || creator.kind !== "user") return null;
    return { kind: "program" as const, id, role: creator.role, grantsOf: creator.id };
  });

  const participant = Effect.fnUntraced(function* (id: string) {
    if (id.startsWith("chart:")) return yield* chart(id);
    if (!id.startsWith("automation:")) return yield* active(id);
    const ref = id.slice("automation:".length);
    if (!ref.trim()) return null;
    const automation = yield* automations.get(AutomationId.make(ref));
    if (!automation) return null;
    const agent = yield* agents.get(automation.agentId);
    return agent?.status === "active" ? automationParticipant(automation, agent) : null;
  });

  const resolve = (ids: ReadonlyArray<string>) =>
    Effect.forEach(ids, participant, { concurrency: "unbounded" }).pipe(
      Effect.map(resolveAuthority),
    );

  /** Insert additional chart owners' grants without changing who made the request. */
  const withPrograms = Effect.fnUntraced(function* (
    actor: CurrentActor["Service"],
    ids: ReadonlyArray<string>,
  ) {
    const programs = yield* Effect.forEach(ids, chart, { concurrency: "unbounded" });
    const participants = actor.authority ?? [yield* active(actor.id)];
    const last = participants.at(-1);
    if (!last) return null;
    const delegated = resolveAuthority([...participants.slice(0, -1), ...programs, last]);
    return delegated === null ? null : { ...actor, ...delegated };
  });

  /** Recheck a call, including private agent access and permissions to launch a child. */
  const delegate = Effect.fnUntraced(function* (
    caller: Actor,
    origin: ChatOrigin,
    agentId: string,
  ) {
    const agent = yield* agents.get(agentId);
    if (agent?.status !== "active") return null;
    const trigger = origin.kind === "automation" ? origin.trigger : null;
    const programIds =
      origin.kind === "conversation"
        ? origin.programIds
        : origin.trigger.type === "agent"
          ? origin.trigger.programIds
          : undefined;
    const actor = yield* withPrograms(caller, programIds ?? []);
    if (!actor) return null;
    if (!trigger) return authorizeAgent(actor, agent);
    if (
      trigger.type !== "step" &&
      (!canRun(actor, agent) || !hasCapability(actor, automationRunning.id))
    )
      return null;
    const automation = yield* automations.get(trigger.automationId);
    if (!automation || (trigger.type === "agent" && !automation.isStartableByAgents)) return null;
    if (trigger.type === "schedule" || trigger.type === "webhook") {
      if (
        !automation.schedule ||
        automation.scheduleAuthority !== trigger.startedByActorId ||
        (automation.schedule.type === "webhook") !== (trigger.type === "webhook")
      )
        return null;
    }
    return authorizeAgent(actor, agent, automation, trigger.requiresMembership);
  });

  /** Child runs inherit the originating conversation or step's scope and every parent's grants. */
  const execution = Effect.fnUntraced(function* (chatId: ChatId, agentId: string) {
    const visited = new Set<ChatId>();
    const automationIds: Array<AutomationId> = [];
    const calls: Array<{ origin: ChatOrigin; agentId: string }> = [];
    let id = chatId;
    let performer = agentId;
    for (;;) {
      if (visited.has(id)) return null;
      visited.add(id);
      const origin: ChatOrigin | null = yield* chats.origins.get(id);
      if (origin === null) return null;
      calls.unshift({ origin, agentId: performer });
      if (origin.kind === "automation") automationIds.push(origin.trigger.automationId);
      if (origin.kind === "automation" && origin.trigger.type === "agent") {
        id = origin.trigger.parentChatId;
        const parent = yield* chats.get(id);
        if (parent?.status !== "running") return null;
        performer = parent.agentId;
        continue;
      }

      const initiators =
        origin.kind === "conversation"
          ? [origin.ownerUserId]
          : origin.trigger.type === "manual" || origin.trigger.type === "step"
            ? (origin.trigger.authorityIds ?? [origin.trigger.startedByActorId])
            : "startedByActorId" in origin.trigger
              ? [origin.trigger.startedByActorId]
              : [];
      let actor = yield* resolve(initiators);
      if (!actor) return null;
      for (const call of calls) {
        actor = yield* delegate(actor, call.origin, call.agentId);
        if (!actor) return null;
      }
      return { ...actor, chatId, origin, automationIds };
    }
  });
  return { resolve, execution, withPrograms };
});
