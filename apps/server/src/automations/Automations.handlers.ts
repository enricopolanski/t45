import {
  automationParticipantId,
  canStartAutomation,
  getPhases,
  hasOnlyPromptChanges,
  Refused,
  type Automation,
  AutomationId,
  type Phase,
} from "@t45/contracts/models/Automation";
import { AccessDenied, Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { automationRunning } from "@t45/capabilities/automation-running";
import type { ChatId } from "@t45/contracts/models/Chat";
import { RUN_REPORTS } from "@t45/contracts/models/Collection";
import { runStatusOf } from "@t45/contracts/models/ChatOrigin";
import { NotFound } from "@t45/contracts/resources/errors";
import { Automations } from "@t45/contracts/resources/Automations";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { type Agent, canUse } from "@t45/contracts/models/Agent";
import {
  canAttachAgent,
  canReadStepHistory,
  canSeeStep,
  canWorkSteps,
  findStep,
  isActionable,
  ticketAccess,
  type Step,
  type Ticket,
} from "@t45/contracts/models/Workflow";
import * as Struct from "effect/Struct";
import { AgentRepository } from "../agents/AgentRepository.ts";
import { makeActiveActor } from "../auth/Authentication.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { makeAccess } from "../workflows/ProjectAssistant.ts";
import { ProjectRepository } from "../workflows/ProjectRepository.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import { ChatService } from "../chats/ChatService.ts";
import { ProgramRuntime } from "../programs/ProgramRuntime.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { ChatEvents } from "../chats/ChatEvents.ts";
import { hasCapability } from "@t45/contracts/models/Participant";
import { AutomationRepository } from "./AutomationRepository.ts";
import { Schedules } from "./Schedules.ts";

/**
 * How long one request waits for an agent-started run: under the 100 s a proxy may give the
 * server's first byte, since the answer's headers wait for the run. The tool asks again after.
 */
const RUN_WAIT = Duration.seconds(90);

export const layer = Automations.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const automations = yield* AutomationRepository;
    const chats = yield* ChatService;
    const programs = yield* ProgramRuntime;
    const chatRepository = yield* ChatRepository;
    const changes = yield* ChatEvents;
    const agents = yield* AgentRepository;
    const activeActor = yield* makeActiveActor;
    const capabilities = yield* CapabilityRepository;
    const projects = yield* ProjectRepository;
    const projectAccess = yield* makeAccess;
    const tickets = yield* TicketRepository;
    const workflows = yield* WorkflowRepository;
    const schedules = yield* Schedules;
    const records = yield* CollectionRecordRepository;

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
      if (
        !canStartAutomation(yield* CurrentActor, automation, yield* agents.get(automation.agentId))
      )
        return yield* new Refused({ reason: "agent_unavailable" });
      return automation;
    });

    /** A run cannot launch an ancestor or use a private agent outside its delegation. */
    const requireAutomationRunner = Effect.gen(function* () {
      const actor = yield* CurrentActor;
      const { chatId } = actor;
      if (chatId === undefined || !hasCapability(actor, automationRunning.id))
        return yield* new AccessDenied({
          message: "Only a running agent with the Run automations capability starts automations.",
        });
      const canStart = (automation: Automation) =>
        Effect.map(agents.get(automation.agentId), (agent) =>
          canStartAutomation(actor, automation, agent),
        );
      return { chatId, canStart };
    });

    const running = (chatId: ChatId) =>
      ({ chatId, status: "running", report: null, answer: null, result: null }) as const;

    /**
     * Waits for an agent-started run to end, or answers it still running after `RUN_WAIT`. Checked
     * once before any event, as the subscription comes first, so its end can't pass unseen.
     */
    const waitForRun = (chatId: ChatId) =>
      Effect.gen(function* () {
        const events = yield* changes.subscribe(
          (change) => change.kind === "chat" || change.kind === "deleted",
        );
        const origin = yield* chatRepository.origins.get(chatId);
        const executionId =
          origin?.kind === "automation" && origin.trigger.type !== "step"
            ? origin.trigger.executionId
            : undefined;
        // The first chat remains the address of the run. A handoff changes which chat wakes us.
        let current = chatId;
        const read = Effect.gen(function* () {
          if (executionId) {
            const run = yield* programs.automationRun(executionId);
            if (run) current = run.chatId;
            return run;
          }
          const chat = yield* chatRepository.get(chatId);
          return chat ? { chatId, status: runStatusOf(chat.status) } : null;
        });
        const ended = yield* Stream.concat(
          Stream.succeed(null),
          events.pipe(
            Stream.filter((event) => event.kind === "missed" || event.chatId === current),
          ),
        ).pipe(
          Stream.mapEffect(() => read),
          Stream.filter((run) => run?.status !== "running"),
          Stream.runHead,
          Effect.timeoutOption(RUN_WAIT),
        );
        if (Option.isNone(ended)) return running(chatId);
        const run = Option.getOrNull(ended.value);
        if (!run) return yield* new NotFound();
        const report = (yield* records.get(RUN_REPORTS.collectionId, run.chatId))?.values[
          RUN_REPORTS.contentFieldId
        ];
        return {
          chatId,
          status: run.status,
          report: typeof report === "string" ? report : null,
          answer: yield* chats.finalAnswer(run.chatId),
          result: yield* chatRepository.origins.result(run.chatId),
        };
      }).pipe(Effect.scoped);

    const list = Effect.gen(function* () {
      const { id: actorId, chatId } = yield* CurrentActor;
      const [runs, allAutomations, actor, memberships] = yield* Effect.all(
        [
          chatRepository.origins.listAutomated,
          automations.list,
          activeActor(actorId),
          projectAccess.memberships(actorId),
        ],
        { concurrency: "unbounded" },
      );
      const stepIds = [
        ...new Set(
          runs.flatMap(({ trigger }) => (trigger.type === "step" ? [trigger.stepId] : [])),
        ),
      ];
      const [lightTickets, allProjects] =
        stepIds.length === 0
          ? ([[] as ReadonlyArray<Ticket>, []] as const)
          : yield* Effect.all([tickets.listLightByStepIds(stepIds), projects.list], {
              concurrency: "unbounded",
            });
      const versionIds = [...new Set(lightTickets.map((ticket) => ticket.workflowVersionId))];
      const versionsById = new Map(
        yield* Effect.forEach(
          versionIds,
          (versionId) =>
            workflows.versions
              .get(versionId)
              .pipe(Effect.map((version) => [versionId, version] as const)),
          { concurrency: "unbounded" },
        ),
      );
      const projectsById = new Map(allProjects.map((project) => [project.id, project]));
      const memberStepsByProject = new Map<string, Set<string>>();
      if (actor !== null) {
        for (const row of memberships) {
          let set = memberStepsByProject.get(row.projectId);
          if (set === undefined) {
            set = new Set();
            memberStepsByProject.set(row.projectId, set);
          }
          set.add(row.stepId);
        }
      }
      const stepInfoById = new Map<
        string,
        {
          readonly ticketTitle: string;
          readonly isRunnable: boolean;
          readonly attachedAutomationIds: ReadonlySet<AutomationId>;
        }
      >();
      for (const ticket of lightTickets) {
        const project = projectsById.get(ticket.projectId);
        const version = versionsById.get(ticket.workflowVersionId) ?? null;
        if (project === undefined || version === null) continue;
        const memberSteps = memberStepsByProject.get(project.id) ?? new Set<string>();
        const access = ticketAccess(memberSteps, version, ticket);
        if (access === null) continue;
        const isOpen = ticket.status.type === "open";
        for (const step of ticket.steps as ReadonlyArray<Step>) {
          if (
            !canSeeStep(access, ticket, step) &&
            !canReadStepHistory(access, project, version, ticket, step)
          )
            continue;
          const stepDef = findStep(version.steps, step.stepDefinitionId)?.step;
          stepInfoById.set(step.id, {
            ticketTitle: ticket.title,
            isRunnable: isOpen && isActionable(step),
            attachedAutomationIds: new Set(stepDef?.automationIds ?? []),
          });
        }
      }
      const authorized = new Set(
        yield* Effect.filter(
          allAutomations.filter(({ schedule }) => schedule !== undefined),
          (automation) => Effect.map(schedules.authorizedBy(automation), (actor) => actor !== null),
          { concurrency: "unbounded" },
        ),
      );
      return allAutomations.map((automation) => {
        const matchingRuns = runs.filter(({ trigger }) => trigger.automationId === automation.id);
        const latestRunningStepIds = new Set<string>();
        const seenSteps = new Set<string>();
        for (const { trigger, status } of matchingRuns) {
          if (trigger.type !== "step" || seenSteps.has(trigger.stepId)) continue;
          seenSteps.add(trigger.stepId);
          if (status === "running") latestRunningStepIds.add(trigger.stepId);
        }
        return {
          // A delegated prompt editor must never receive the sponsor’s webhook secret.
          ...(chatId === undefined ? automation : Struct.omit(automation, ["webhookToken"])),
          isScheduleAuthorized: authorized.has(automation),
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
              phase: trigger.phase ?? 1,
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
      "automations.listParticipants": () =>
        Effect.gen(function* () {
          const actor = yield* CurrentActor;
          const available = new Set(
            (yield* agents.listSummaries)
              .filter((agent) => actor.role === "admin" || canUse(agent, actor.id))
              .map(({ id }) => id),
          );
          return (yield* automations.list)
            .filter(
              (automation) => automation.requiresMembership && available.has(automation.agentId),
            )
            .map(({ id, title }) => ({ id: automationParticipantId(id), name: title }));
        }),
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
      "automations.runForAgent": ({ automationId, input }) =>
        Effect.gen(function* () {
          const { chatId: parentChatId, canStart } = yield* requireAutomationRunner;
          const automation = yield* automations.get(automationId);
          if (automation === null || !(yield* canStart(automation))) return yield* new NotFound();
          const chatId = yield* programs
            .runAutomation(
              yield* CurrentActor,
              { type: "agent", automationId, parentChatId },
              input,
            )
            .pipe(Effect.mapError(() => new NotFound()));
          return yield* waitForRun(chatId);
        }),
      "automations.waitForRun": ({ chatId }) =>
        Effect.gen(function* () {
          const origin = yield* chatRepository.origins.get(chatId);
          if (
            origin?.kind !== "automation" ||
            origin.trigger.type !== "agent" ||
            origin.trigger.parentChatId !== (yield* CurrentActor).chatId
          )
            return yield* new NotFound();
          return yield* waitForRun(chatId);
        }),
      "automations.waitForReference": ({ reference }) =>
        Effect.gen(function* () {
          const { canStart } = yield* requireAutomationRunner;
          const startable = (
            found: { readonly chatId: ChatId; readonly automationId: AutomationId } | null,
          ) =>
            Effect.gen(function* () {
              const automation = found === null ? null : yield* automations.get(found.automationId);
              return automation !== null && (yield* canStart(automation)) ? found : null;
            });
          const found = yield* startable(
            yield* chatRepository.origins.latestByReference(reference),
          );
          // A run deleted meanwhile answers as none.
          if (found !== null)
            return yield* waitForRun(found.chatId).pipe(
              Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
            );
          // No run has it yet: wait for a run to start with it, and answer that it runs.
          const started = yield* Effect.gen(function* () {
            const events = yield* changes.subscribe((change) => change.kind === "chat");
            return yield* Stream.concat(Stream.succeed(null), events).pipe(
              Stream.mapEffect(() =>
                Effect.flatMap(chatRepository.origins.latestByReference(reference), startable),
              ),
              Stream.filter((run) => run !== null),
              Stream.runHead,
              Effect.timeoutOption(RUN_WAIT),
            );
          }).pipe(Effect.scoped);
          if (Option.isNone(started) || Option.isNone(started.value)) return null;
          return running(started.value.value.chatId);
        }),
      "automations.create": (settings) =>
        Effect.gen(function* () {
          yield* requireUse(yield* requireActiveAgent(settings.agentId));
          yield* requirePhases(settings.nextPhases);
          const now = yield* DateTime.now;
          const automation = yield* schedules.withSchedule({
            ...settings,
            id: AutomationId.make(yield* random.uuidV4()),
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
              // A prompt edit cannot make future scheduled runs act under someone else's grant.
              if (actor.chatId !== undefined && saved.schedule !== undefined)
                return yield* new AccessDenied({
                  message: "An administrator must authorize changes to an automatic run.",
                });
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
              if (settings.agentId !== saved.agentId || settings.schedule !== undefined)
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
          const caller = yield* CurrentActor;
          yield* programs
            .runAutomation(caller, {
              type: "manual",
              automationId: automation.id,
              startedByActorId: caller.id,
            })
            .pipe(Effect.mapError(() => new Refused({ reason: "agent_unavailable" })));
        }),
      "automations.archive": ({ id }) =>
        Effect.gen(function* () {
          yield* found(yield* automations.get(id));
          yield* automations.archive(id, yield* DateTime.now);
        }),
    });
  }),
);
