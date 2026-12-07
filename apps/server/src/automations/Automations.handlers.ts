import {
  canRun,
  getPhases,
  hasOnlyPromptChanges,
  Refused,
  type Automation,
  AutomationId,
  type Phase,
} from "@t45/contracts/models/Automation";
import { AccessDenied, Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { NotFound } from "@t45/contracts/resources/errors";
import { Automations } from "@t45/contracts/resources/Automations";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { type Agent, canUse } from "@t45/contracts/models/Agent";
import { canAttachAgent, canWorkSteps } from "@t45/contracts/models/Workflow";
import * as Struct from "effect/Struct";
import { AgentRepository } from "../agents/AgentRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import { ChatService } from "../chats/ChatService.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { ChatEvents } from "../chats/ChatEvents.ts";
import { AutomationRepository } from "./AutomationRepository.ts";
import { Schedules } from "./Schedules.ts";

export const layer = Automations.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const automations = yield* AutomationRepository;
    const chats = yield* ChatService;
    const chatRepository = yield* ChatRepository;
    const changes = yield* ChatEvents;
    const agents = yield* AgentRepository;
    const capabilities = yield* CapabilityRepository;
    const workflows = yield* WorkflowRepository;
    const schedules = yield* Schedules;

    const found = <A>(value: A | null) =>
      value === null ? Effect.fail(new NotFound()) : Effect.succeed(value);
    const requireActiveAgent = (agentId: string) =>
      agents.get(agentId).pipe(
        Effect.filterOrFail(
          (agent) => agent !== null && agent.status === "active",
          () => new Refused({ reason: "agent_unavailable" }),
        ),
      );
    /** Admins get no exception: the agent they pick must be theirs to use. */
    const requireUse = (agent: Agent | null) =>
      Effect.flatMap(CurrentActor, ({ id }) =>
        agent === null || canUse(agent, id)
          ? Effect.void
          : Effect.fail(new Refused({ reason: "agent_unavailable" })),
      );
    /** Each next phase talks to an active agent the caller can use, as the first does. */
    const requirePhases = Effect.fnUntraced(function* (phases: ReadonlyArray<Phase> = []) {
      const phaseAgents = [];
      for (const { agentId } of phases) {
        const agent = yield* requireActiveAgent(agentId);
        yield* requireUse(agent);
        phaseAgents.push(agent);
      }
      return phaseAgents;
    });
    /** Finds the automation the caller may run now. */
    const findRunnable = Effect.fnUntraced(function* (id: AutomationId) {
      const automation = yield* found(yield* automations.get(id));
      if (!canRun(yield* CurrentActor, yield* agents.get(automation.agentId)))
        return yield* new Refused({ reason: "agent_unavailable" });
      return automation;
    });

    const list = Effect.gen(function* () {
      const runs = yield* chatRepository.origins.listAutomated;
      return (yield* automations.list).map((automation) => ({
        ...automation,
        runs: runs
          .filter(({ trigger }) => trigger.automationId === automation.id)
          .map(({ trigger, ...run }) => ({
            ...run,
            stepId: trigger.type === "step" ? trigger.stepId : null,
            ranBy: "startedByActorId" in trigger ? trigger.startedByActorId : null,
            isAutomatic: trigger.type === "step" && trigger.isAutomatic,
            phase: trigger.type === "step" ? (trigger.phase ?? 1) : 1,
          })),
      }));
    });

    return Automations.of({
      "automations.list": () => list,
      "automations.watch": () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const events = yield* changes.subscribe(
              (change) => change.kind === "chat" || change.kind === "posted",
            );
            return Stream.concat(
              Stream.fromEffect(list),
              events.pipe(
                Stream.filterEffect((event) =>
                  event.kind === "missed"
                    ? Effect.succeed(true)
                    : Effect.map(
                        chatRepository.origins.get(event.chatId),
                        (origin) => origin?.kind === "automation",
                      ),
                ),
                Stream.mapEffect(() => list),
              ),
            );
          }),
        ),
      "automations.listForSteps": () =>
        Effect.gen(function* () {
          const { id } = yield* CurrentActor;
          const available = new Set<string>();
          for (const agent of yield* agents.list) {
            if (
              canUse(agent, id) &&
              canWorkSteps(agent, yield* capabilities.listForAgent(agent.id))
            )
              available.add(agent.id);
          }
          return (yield* automations.list)
            .filter((automation) => available.has(automation.agentId))
            .map(({ nextPhases = [], ...automation }) => ({
              ...Struct.pick(automation, ["id", "title", "prompt", "agentId", "firstPhaseTitle"]),
              nextPhases: nextPhases.map((phase) => Struct.pick(phase, ["title"])),
            }));
        }),
      "automations.create": (settings) =>
        Effect.gen(function* () {
          yield* requireUse(yield* requireActiveAgent(settings.agentId));
          yield* requirePhases(settings.nextPhases);
          const now = yield* DateTime.now;
          const automation = yield* schedules.withSchedule({
            ...settings,
            id: AutomationId.make(yield* crypto.randomUUIDv4().pipe(Effect.orDie)),
            isArchived: false,
            createdAt: now,
            updatedAt: now,
          });
          yield* automations.save(automation);
          return automation;
        }),
      // Checked and saved in one transaction, so a step can't attach the automation, nor its
      // agent be archived, between the two.
      "automations.update": ({ id, ...settings }) =>
        automations
          .modify(
            id,
            Effect.fnUntraced(function* (saved) {
              const actor = yield* CurrentActor;
              // An agent rewrites the prompts of automations it doesn't run; people change the rest.
              if (
                actor.chatId !== undefined &&
                (getPhases(saved).some(({ agentId }) => agentId === actor.id) ||
                  !hasOnlyPromptChanges(saved, settings))
              )
                return yield* new AccessDenied({
                  message:
                    "An agent changes only the prompts of an automation it doesn't run itself.",
                });
              const agent = yield* requireActiveAgent(settings.agentId);
              const savedAgentIds = new Set((saved.nextPhases ?? []).map(({ agentId }) => agentId));
              const phaseAgents = yield* requirePhases(
                (settings.nextPhases ?? []).filter(({ agentId }) => !savedAgentIds.has(agentId)),
              );
              // A step's automation keeps to the rule its attachment was held to, in every phase.
              const changed = [
                ...(settings.agentId === saved.agentId ? [] : [agent]),
                ...phaseAgents,
              ];
              if (settings.agentId !== saved.agentId) yield* requireUse(agent);
              const { id: actorId } = yield* CurrentActor;
              for (const workflow of changed.length > 0 ? yield* workflows.listAttaching(id) : [])
                for (const each of changed) {
                  if (
                    each === null ||
                    !canAttachAgent(
                      each,
                      workflow,
                      actorId,
                      yield* capabilities.listForAgent(each.id),
                    )
                  )
                    return yield* new Refused({ reason: "attached_agent_unfit" });
                }
              // The settings replace the saved ones, so leaving out the first phase's title or the
              // schedule clears it.
              return yield* schedules.withSchedule(
                {
                  ...Struct.omit(saved, ["firstPhaseTitle", "schedule"]),
                  ...settings,
                  updatedAt: yield* DateTime.now,
                },
                saved,
              );
            }),
          )
          .pipe(Effect.flatMap(found)),
      "automations.runNow": ({ id }) =>
        Effect.gen(function* () {
          const automation = yield* findRunnable(id);
          yield* chats
            .startAutomation(
              {
                type: "manual",
                automationId: automation.id,
                startedByActorId: (yield* CurrentActor).id,
              },
              automation.agentId,
              { title: automation.title, input: { text: automation.prompt, attachments: [] } },
            )
            .pipe(Effect.catchTags({ NotFound: Effect.die }));
        }),
      "automations.archive": ({ id }) =>
        Effect.gen(function* () {
          yield* found(yield* automations.get(id));
          yield* automations.archive(id, yield* DateTime.now);
        }),
    });
  }),
);
