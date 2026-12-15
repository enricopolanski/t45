import {
  getPhases,
  hasOnlyPromptChanges,
  Refused,
  type Automation,
  AutomationId,
  type Phase,
  compareSchedules,
  hideWebhookToken,
} from "@t45/contracts/models/Automation";
import { AccessDenied, Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { automationRunning } from "@t45/capabilities/automation-running";
import { NotFound } from "@t45/contracts/resources/errors";
import { Automations } from "@t45/contracts/resources/Automations";
import { outcomeOf } from "@t45/contracts/resources/Programs";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { type Agent, canUse } from "@t45/contracts/models/Agent";
import {
  canAttachAgent,
  canWorkSteps,
  findStep,
  isActionable,
} from "@t45/contracts/models/Workflow";
import * as Struct from "effect/Struct";
import { findDialectProblems, type ValueSchema } from "@t45/contracts/models/ValueSchema";
import { AgentRepository } from "../agents/AgentRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import { WorkflowService } from "../workflows/WorkflowService.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { ChatEvents } from "../chats/ChatEvents.ts";
import { CommandLogRepository } from "../persistence/CommandLogRepository.ts";
import { RUN_WAIT } from "../runtime/Programs.handlers.ts";
import { Runtime } from "../runtime/Runtime.ts";
import { AutomationRepository } from "./AutomationRepository.ts";
import { AutomationRuns } from "./AutomationRuns.ts";
import { Schedules } from "./Schedules.ts";

export const layer = Automations.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const automations = yield* AutomationRepository;
    const runs = yield* AutomationRuns;
    const runtime = yield* Runtime;
    const chatRepository = yield* ChatRepository;
    const changes = yield* ChatEvents;
    const agents = yield* AgentRepository;
    const capabilities = yield* CapabilityRepository;
    const workflows = yield* WorkflowRepository;
    const workflowService = yield* WorkflowService;
    const schedules = yield* Schedules;
    const commandLog = yield* CommandLogRepository;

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
    /**
     * A result schema defined now keeps to what T45 applies. One saved before is left as it is
     * until someone changes it.
     */
    const requireAppliedResultSchema = (
      resultSchema: ValueSchema | undefined,
      saved: ValueSchema | undefined,
    ) => {
      if (resultSchema === undefined || JSON.stringify(resultSchema) === JSON.stringify(saved))
        return Effect.void;
      const problems = findDialectProblems(resultSchema);
      return problems.length === 0
        ? Effect.void
        : Effect.fail(
            new Refused({ reason: "result_schema_unsupported", detail: problems.join("; ") }),
          );
    };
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
    /** The running agent with the "Run automations" capability, and which automations it may start. */
    const requireAutomationRunner = Effect.gen(function* () {
      const { id, chatId } = yield* CurrentActor;
      const agent = yield* agents.get(id);
      const leaf = chatId === undefined ? null : yield* runtime.read(chatId);
      if (leaf === null || agent === null || !agent.capabilities.includes(automationRunning.id))
        return yield* new AccessDenied({
          message: "Only a running agent with the Run automations capability starts automations.",
        });
      const starter = {
        chain: leaf.grant.chain,
        parent: { id: leaf.id, programId: leaf.programId, kind: leaf.kind, rootId: leaf.rootId },
      };
      const canStart = (automation: Automation) =>
        Effect.map(runs.findStartRefusal(automation.id, starter), (refusal) => refusal === null);
      return { canStart };
    });

    const list = Effect.gen(function* () {
      const { id: actorId } = yield* CurrentActor;
      const [automatedRuns, allAutomations] = yield* Effect.all(
        [chatRepository.origins.listAutomated, automations.list],
        { concurrency: "unbounded" },
      );
      const pauseReasons = new Map(
        yield* Effect.forEach(
          allAutomations,
          (automation) =>
            Effect.map(
              runs.findPauseReason(automation),
              (reason) => [automation.id, reason] as const,
            ),
          { concurrency: "unbounded" },
        ),
      );
      const reached = yield* workflowService.listReachedSteps(
        actorId,
        automatedRuns.flatMap(({ trigger }) => (trigger.type === "step" ? [trigger.stepId] : [])),
      );
      const stepInfoById = new Map(
        reached.map(
          ({ ticket, version, step }) =>
            [
              step.id,
              {
                ticketTitle: ticket.title,
                isRunnable: ticket.status.type === "open" && isActionable(step),
                attachedAutomationIds: new Set<AutomationId>(
                  findStep(version.steps, step.stepDefinitionId)?.step.automationIds ?? [],
                ),
              },
            ] as const,
        ),
      );
      return allAutomations.map((automation) => {
        // A run on a step shows only to a caller who reaches that step: its title names the ticket.
        const matchingRuns = automatedRuns.filter(
          ({ trigger }) =>
            trigger.automationId === automation.id &&
            (trigger.type !== "step" || stepInfoById.has(trigger.stepId)),
        );
        const latestRunningStepIds = new Set<string>();
        const seenSteps = new Set<string>();
        for (const { trigger, status } of matchingRuns) {
          if (trigger.type !== "step" || seenSteps.has(trigger.stepId)) continue;
          seenSteps.add(trigger.stepId);
          if (status === "running") latestRunningStepIds.add(trigger.stepId);
        }
        return {
          ...hideWebhookToken(automation, actorId),
          pauseReason: pauseReasons.get(automation.id) ?? null,
          runs: matchingRuns.map(({ trigger, ...run }) => {
            const stepId = trigger.type === "step" ? trigger.stepId : null;
            const info = stepId === null ? undefined : stepInfoById.get(stepId);
            const canRunStep =
              info !== undefined &&
              info.isRunnable &&
              info.attachedAutomationIds.has(automation.id);
            return {
              ...run,
              stepId,
              ranBy: "startedByActorId" in trigger ? trigger.startedByActorId : null,
              isAutomatic: trigger.type === "step" && trigger.isAutomatic,
              phase: trigger.type === "step" ? (trigger.phase ?? 1) : 1,
              parentChatId: trigger.type === "agent" ? trigger.parentChatId : null,
              ...(info === undefined
                ? {}
                : {
                    step: {
                      ticketTitle: info.ticketTitle,
                      canRun: canRunStep,
                      canStop:
                        canRunStep &&
                        run.status === "running" &&
                        stepId !== null &&
                        latestRunningStepIds.has(stepId),
                    },
                  }),
            };
          }),
        };
      });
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
                // A run's progress reports come in bursts: one listing per second at most.
                Stream.groupedWithin(1_000, "1 second"),
                Stream.mapEffect(() => list),
              ),
            );
          }),
        ),
      "automations.listForSteps": () =>
        Effect.gen(function* () {
          const { id } = yield* CurrentActor;
          const [allAgents, allAutomations] = yield* Effect.all(
            [agents.listSummaries, automations.list],
            { concurrency: "unbounded" },
          );
          const usable = allAgents.filter(
            (agent) => agent.status === "active" && canUse(agent, id),
          );
          const contextsByAgent = yield* capabilities.listRequiredContextsForAgents(
            usable.map((agent) => agent.id),
          );
          const available = new Set(
            usable
              .filter((agent) =>
                canWorkSteps(
                  agent,
                  (contextsByAgent.get(agent.id) ?? []).map((requiredContext) => ({
                    requiredContext,
                  })),
                ),
              )
              .map((agent) => agent.id),
          );
          return allAutomations
            .filter((automation) => available.has(automation.agentId))
            .map(({ nextPhases = [], ...automation }) => ({
              ...Struct.pick(automation, ["id", "title", "prompt", "agentId", "firstPhaseTitle"]),
              nextPhases: nextPhases.map((phase) => Struct.pick(phase, ["title"])),
            }));
        }),
      "automations.listStartable": () =>
        Effect.gen(function* () {
          const { canStart } = yield* requireAutomationRunner;
          return (yield* Effect.filter(yield* automations.list, canStart)).map((automation) =>
            Struct.pick(automation, ["id", "title", "prompt", "resultSchema"]),
          );
        }),
      "automations.waitForReference": ({ reference }) =>
        Effect.gen(function* () {
          const { canStart } = yield* requireAutomationRunner;
          const startable = Effect.gen(function* () {
            const found = yield* runs.latestByReference(reference);
            if (found === null) return null;
            const automation = yield* automations.get(found.automationId);
            return automation !== null && (yield* canStart(automation)) ? found.executionId : null;
          });
          const found = yield* startable;
          // A run that starts meanwhile answers as it stands, so no answer waits twice.
          const outcome =
            found === null
              ? yield* runtime
                  .awaitChange(() => true, startable, RUN_WAIT)
                  .pipe(
                    Effect.flatMap((started) =>
                      started === null ? Effect.succeed(null) : runtime.outcome(started),
                    ),
                  )
              : yield* runtime.awaitOutcome(found, RUN_WAIT);
          return outcome === null ? null : outcomeOf(outcome);
        }),
      "automations.create": (settings) =>
        Effect.gen(function* () {
          yield* requireAppliedResultSchema(settings.resultSchema, undefined);
          yield* requireUse(yield* requireActiveAgent(settings.agentId));
          yield* requirePhases(settings.nextPhases);
          const now = yield* DateTime.now;
          const automation = yield* schedules.withSchedule(
            {
              ...settings,
              id: AutomationId.make(yield* random.uuidV4()),
              isArchived: false,
              createdAt: now,
              updatedAt: now,
            },
            (yield* CurrentActor).id,
          );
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
              yield* requireAppliedResultSchema(settings.resultSchema, saved.resultSchema);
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
              // Whoever sets up a new schedule is whom it runs for: they must be able to use its agent.
              if (
                settings.agentId !== saved.agentId ||
                compareSchedules(saved.schedule, settings.schedule) === "new"
              )
                yield* requireUse(agent);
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
              const updated = yield* schedules.withSchedule(
                {
                  ...Struct.omit(saved, ["firstPhaseTitle", "schedule"]),
                  ...settings,
                  updatedAt: yield* DateTime.now,
                },
                actorId,
                saved,
              );
              yield* commandLog.append({
                command: "automations.update",
                actorId,
                details: { automationId: id },
              });
              return updated;
            }),
          )
          .pipe(
            Effect.flatMap(found),
            Effect.flatMap((automation) =>
              Effect.map(CurrentActor, ({ id }) => hideWebhookToken(automation, id)),
            ),
          ),
      "automations.takeOver": ({ id }) =>
        automations
          .modify(
            id,
            Effect.fnUntraced(function* (saved) {
              // Its runs will act for the caller, who must be able to use its agent.
              yield* requireUse(yield* requireActiveAgent(saved.agentId));
              return yield* schedules.takeOver(saved, (yield* CurrentActor).id);
            }),
          )
          .pipe(Effect.flatMap(found)),
      "automations.archive": ({ id }) =>
        Effect.gen(function* () {
          yield* found(yield* automations.get(id));
          yield* automations.archive(id, yield* DateTime.now);
        }),
    });
  }),
);
