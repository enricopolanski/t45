import { AccessDenied, CurrentActor } from "@t45/contracts/auth/Authorization";
import type { AutomationId } from "@t45/contracts/models/Automation";
import type { ChatId } from "@t45/contracts/models/Chat";
import { defaultValues, fileKeys } from "@t45/contracts/models/Field";
import {
  applyScriptResultValues,
  readScriptResultValues,
} from "@t45/contracts/models/StepCalculator";
import {
  type Project,
  type Ticket,
  type WorkflowVersion,
  Step,
  Refused,
  findStep,
  stepInTicket,
  putTicketStep,
  stepEntryRefusal,
  stepCompletionRefusal,
  canReviewStep,
  topLevelStep,
  ownFields,
  isActionable,
} from "@t45/contracts/models/Workflow";
import {
  applyTicketEvent,
  readBinding,
  type TicketEvent,
} from "@t45/contracts/models/WorkflowChart";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { AttachmentRepository, isAttachmentId } from "../attachments/AttachmentRepository.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { ChatService } from "../chats/ChatService.ts";
import { openTicket, type TicketActor } from "./TicketActor.ts";
import type { Delivery } from "../programs/ProgramRepository.ts";
import { ProgramRuntime } from "../programs/ProgramRuntime.ts";
import { makeAutomationActors } from "./AutomationActorRepository.ts";
import type { makeScriptCalculations } from "./ScriptCalculations.ts";
import { TicketRepository } from "./TicketRepository.ts";

/** A ticket with its project and the version of the workflow it runs on. */
export interface Work {
  readonly project: Project;
  readonly version: WorkflowVersion;
  ticket: Ticket;
}

type Open = {
  verb: "start";
  by: string;
  command: "workflows.startTicket" | "workflows.fileSupportRequest";
  values: Step["values"];
};
type Event = Open | (Exclude<TicketEvent, { verb: "start" }> & { by: string | null });
type Services = {
  scripts: Effect.Success<typeof makeScriptCalculations>;
  memberOf: (id: string, projectId: string) => Effect.Effect<ReadonlySet<string>>;
  actorOf: (id: string) => Effect.Effect<CurrentActor["Service"]>;
  canCompleteStep: (id: string) => Effect.Effect<boolean>;
  assigned: (work: Work, step: Step, by: string | null) => Effect.Effect<void>;
  started: (work: Work, step: Step, by: string, command: Open["command"]) => Effect.Effect<void>;
  archiveVisit: (work: Work, step: Step) => Effect.Effect<void>;
  startTriggeredAutomations: (
    work: Work,
    step: Step,
    trigger: "step_entry",
  ) => Effect.Effect<NonNullable<Step["skippedAutomations"]>>;
};
const refuse = (reason: Refused["reason"]) => new Refused({ reason });

/** A ticket has a single writer. Entry, exit, messages and the actor checkpoint commit together. */
export const makeTicketExecution = Effect.fnUntraced(function* ({
  scripts,
  memberOf,
  actorOf,
  canCompleteStep,
  assigned,
  started,
  archiveVisit,
  startTriggeredAutomations,
}: Services) {
  const tickets = yield* TicketRepository;
  const { transaction } = tickets;
  const programs = yield* ProgramRuntime;
  const visits = yield* makeAutomationActors;
  const files = yield* AttachmentRepository;
  const chats = yield* ChatService;
  const chatRepository = yield* ChatRepository;
  const putStep = (work: Work, step: Step) => {
    work.ticket = putTicketStep(work.ticket, step);
  };

  const isStepMember = (work: Work, step: Step, userId: string) =>
    Effect.map(memberOf(userId, work.project.id), (steps) =>
      steps.has(topLevelStep(work.ticket, step).stepDefinitionId),
    );
  /** The ticket's step of the definition `stepDefinitionId`. */
  const liveStepOf = (work: Work, stepDefinitionId: string) =>
    work.ticket.steps.findLast((step) => step.stepDefinitionId === stepDefinitionId)!;
  /** A run completing its own visit must be allowed to finish. */
  const stopStepRuns = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    automationId?: AutomationId,
    keep: ChatId | null = null,
  ) {
    const stopped = [];
    for (const run of yield* chatRepository.origins.runningForStep(work.ticket.id, step.id)) {
      if (run.chatId === keep || (automationId && run.automationId !== automationId)) continue;
      // A settled chat with an undelivered reply still owns its call. Stop the call either way.
      yield* chats.requestStop(run.chatId);
      stopped.push(run);
    }
    return stopped;
  });

  /**
   * The step as it completes, its calculated result's values in, or why it can't complete yet.
   * The next step is entered whole or not at all, so nothing completes when it can't start.
   */
  const completionOf = Effect.fnUntraced(function* (work: Work, step: Step, by: string | null) {
    const definition = findStep(work.version.steps, step.stepDefinitionId)!.step;
    const binding = definition.calculator;
    if (binding?.kind === "script") {
      const result = yield* scripts.read(work.ticket, definition, work.version);
      if (result === null) return yield* refuse("calculation_pending");
      if (binding.review) {
        if (by !== null && !canReviewStep(yield* actorOf(by)))
          return yield* new AccessDenied({
            message: "Sending a reviewed calculation requires review permission.",
          });
        if (!result.snapshot.review?.canApprove) return yield* refuse("calculation_not_ready");
        if (step.calculation?.approvedRevision !== result.snapshot.inputRevision)
          return yield* refuse("calculation_changed");
      }
      step = {
        ...step,
        values: applyScriptResultValues(step.values, readScriptResultValues(result.snapshot)),
      };
    }
    const refusal = stepCompletionRefusal(work.version.steps, definition, work.ticket, step);
    if (refusal !== null) return yield* refuse(refusal);
    return step;
  });
  const callsOnEntry = (work: Work, viewId: string) =>
    work.version.chart?.states.find((state) => state.viewId === viewId)?.programs ?? [];
  /** Re-entry starts a new visit. Only the provided inputs carry across from the last visit. */
  const enter = Effect.fnUntraced(function* (
    work: Work,
    event: Event,
    stepDefinitionId: string,
    blockedReason: string | undefined,
  ) {
    const { step: definition, parentId } = findStep(work.version.steps, stepDefinitionId)!;
    const parent = parentId === null ? null : liveStepOf(work, parentId);
    const completed = "step" in event ? event.step : null;
    const previous = work.ticket.steps.findLast(
      (visit) => visit.stepDefinitionId === definition.id,
    );
    const memberStepId =
      parent === null ? definition.id : topLevelStep(work.ticket, parent).stepDefinitionId;
    const candidates = [
      work.project.defaultAssignees[definition.id],
      work.ticket.creatorUserId,
      parent === null ? (completed?.assignee ?? null) : parent.assignee,
    ].flatMap((userId) => userId ?? []);
    const assignee = yield* Effect.findFirst(candidates, (userId) =>
      Effect.map(memberOf(userId, work.project.id), (steps) => steps.has(memberStepId)),
    );
    const step = Step.make({
      stepDefinitionId: definition.id,
      status:
        blockedReason === undefined
          ? { type: "working", at: yield* DateTime.now }
          : { type: "blocked", reason: blockedReason, at: yield* DateTime.now },
      ...("message" in event &&
      ((event.verb === "message" && parent === null) ||
        callsOnEntry(work, definition.id).some(({ input }) => input && "from" in input))
        ? { message: event.message }
        : {}),
      parentStepId: parent?.id ?? null,
      assignee: Option.getOrNull(assignee),
      values: {
        ...defaultValues(ownFields(definition)),
        ...(event.verb === "start" && !parent ? event.values : {}),
        ...Object.fromEntries(
          Object.entries(previous?.values ?? {}).filter(([key]) =>
            definition.providedInputs.some(
              ({ field }) => key === field.id || key.startsWith(field.id + "."),
            ),
          ),
        ),
      },
    });
    putStep(work, step);
    yield* assigned(work, step, event.by);
    if (event.verb === "start" && !parent) {
      for (const fieldKey of fileKeys(
        definition.providedInputs.map((input) => input.field),
        event.values,
      )) {
        const id = event.values[fieldKey];
        if (!isAttachmentId(id)) return yield* refuse("invalid_attachment");
        const claimed = yield* files.claimForStep({
          id,
          actor: event.by,
          stepId: step.id,
          fieldKey,
        });
        if (!claimed || !claimed.sizeBytes) return yield* refuse("invalid_attachment");
      }
      yield* started(work, step, event.by, event.command);
    }
    if (parent !== null || completed === null || definition.calculator?.kind !== "script") return;
    const values = yield* scripts.readValues(work.ticket, definition, work.version);
    if (values !== null)
      putStep(work, { ...step, values: applyScriptResultValues(step.values, values) });
  });
  const invoke = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    event: Event,
    ticket: TicketActor,
  ) {
    if (!isActionable(step)) return;
    if (event.verb !== "unblock") {
      const skippedAutomations = yield* startTriggeredAutomations(work, step, "step_entry");
      if (skippedAutomations.length) step = { ...step, skippedAutomations };
    }
    for (const program of callsOnEntry(work, step.stepDefinitionId)) {
      if (event.verb === "unblock" && program.isSpawned && step.programCalls?.[program.slot])
        continue;
      const target = { stepId: step.id, slot: program.slot, isSpawned: program.isSpawned ?? false };
      const call = ticket.attach(target);
      if (call.started) {
        if (step.assignee === null || !(yield* isStepMember(work, step, step.assignee)))
          return yield* refuse("invalid_program");
        yield* programs
          .start(
            yield* actorOf(step.assignee),
            program.programId,
            readBinding(program.input, step),
            {
              ...target,
              ticketId: work.ticket.id,
              executionId: call.id,
            },
          )
          .pipe(Effect.mapError(() => refuse("invalid_program")));
      }
      step = { ...step, programCalls: { ...step.programCalls, [program.slot]: call.id } };
    }
    putStep(work, step);
  });

  const restore = Effect.fnUntraced(function* (work: Work, delivering?: string) {
    const { ticket, version } = work;
    const actor = openTicket(version, ticket, yield* tickets.getExecution(ticket.id));
    if (actor.legacy && ticket.steps.some((step) => step.programCalls)) {
      for (const call of yield* programs.priorCalls(ticket.id, delivering)) {
        const step = ticket.steps.findLast((visit) =>
          call.isSpawned
            ? Object.hasOwn(visit.programCalls ?? {}, call.slot)
            : visit.id === call.stepId,
        );
        if (
          step?.programCalls?.[call.slot] === call.priorId &&
          (call.isSpawned || isActionable(step))
        )
          actor.attach(call);
      }
    }
    return actor;
  });

  /** The row lock spans the read, the pure macrostep, and all transactional effects. */
  const decide = Effect.fnUntraced(function* (
    work: Work,
    event: TicketEvent,
    received?: TicketActor,
  ) {
    if (event.verb === "block" && !event.reason.trim()) return yield* refuse("reason_required");
    const actor =
      received ??
      (event.verb === "start" ? openTicket(work.version, work.ticket, null) : yield* restore(work));
    const { turn, commands, invalid } = actor.dispatch(event);
    if (invalid) return yield* refuse("invalid_program");
    if (!turn)
      return yield* refuse(
        work.ticket.status.type !== "open"
          ? "ticket_not_open"
          : event.verb === "message"
            ? "invalid_event"
            : "step_not_actionable",
      );
    if (turn.refusal) return yield* refuse(turn.refusal);
    return { actor, turn, commands };
  });

  const requestAutomation = Effect.fnUntraced(function* (
    work: Work,
    step: Step,
    automationId: AutomationId,
    intent: "run" | "replace" | "stop",
  ) {
    yield* decide(work, { verb: intent === "stop" ? "stop" : "run", step });
    if (intent === "run") return [];
    const stopped = yield* stopStepRuns(work, step, automationId);
    if (intent === "replace" && stopped.length) {
      const actor = yield* visits.get(step.id);
      for (const run of stopped) if (run.callHandle) actor.abandon(run.callHandle);
      yield* visits.save(work.ticket.id, step.id, actor);
    }
    return stopped;
  });

  const send = Effect.fnUntraced(function* (work: Work, event: Event, received?: TicketActor) {
    const { actor, turn, commands } = yield* decide(work, event, received);
    if (event.verb === "start") yield* tickets.insert(work.ticket, actor.snapshot());
    const next = applyTicketEvent(work.ticket, event, turn, yield* DateTime.now);
    const updated: Work = { ...work, ticket: next };
    const requester =
      Option.getOrUndefined(yield* Effect.serviceOption(CurrentActor))?.chatId ?? null;
    if (turn.completed.size && event.by !== null && !(yield* canCompleteStep(event.by)))
      return yield* new AccessDenied({ message: "Step completion requires permission." });
    for (const viewId of turn.completed) {
      const completed = yield* completionOf(updated, liveStepOf(updated, viewId), event.by);
      putStep(updated, completed);
    }
    for (const { id, event } of commands)
      yield* programs
        .command(work.ticket.id, id, event)
        .pipe(Effect.mapError(() => refuse("invalid_program")));
    for (const [stepId, exit] of turn.exits) {
      const visit = stepInTicket(updated.ticket, stepId)!;
      const stopped = yield* stopStepRuns(
        work,
        visit,
        undefined,
        event.verb === "complete" ? requester : null,
      );
      if (exit === "leave") {
        yield* visits.remove(visit.id);
        if (event.verb !== "cancel") yield* archiveVisit(updated, visit);
      } else if (stopped.length) {
        // Unblocking reuses this visit. Keep Shem's turn so a delayed result cannot
        // close the next call at the same address.
        const phases = yield* visits.get(visit.id);
        phases.reset();
        yield* visits.save(work.ticket.id, visit.id, phases);
      }
    }
    const views = turn.entered.map(({ viewId }) => findStep(work.version.steps, viewId)!.step);
    const refusal = stepEntryRefusal(work.version.steps, updated.ticket, views);
    if (refusal) return yield* refuse(refusal);
    for (const { viewId, blockedReason } of turn.entered)
      yield* enter(updated, event, viewId, blockedReason);
    for (const { viewId } of turn.entered)
      yield* invoke(updated, liveStepOf(updated, viewId), event, actor);
    if (event.verb === "unblock")
      yield* invoke(updated, liveStepOf(updated, event.step.stepDefinitionId), event, actor);
    yield* tickets.update(updated.ticket, actor.snapshot());
    yield* scripts.schedule(updated.ticket.id, updated.version.steps);
    work.ticket = updated.ticket;
    return turn;
  }, transaction);

  // A refused automatic handoff cannot erase a result that already exists.
  const receive = (
    work: Work,
    event:
      | (Extract<TicketEvent, { verb: "child" | "spawned" }> & { by: string | null })
      | { verb: "calculated"; step: Step; by: null },
    actor?: TicketActor,
  ) => {
    const received = actor?.snapshot();
    return send(work, event, actor).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (event.verb === "spawned") return yield* tickets.update(work.ticket, received!);
          yield* Effect.logWarning("Workflow retained the result after a refused transition", {
            error,
          });
          const step =
            event.verb === "child" ? { ...event.step, message: event.message } : event.step;
          const retry = received ? openTicket(work.version, work.ticket, received) : undefined;
          yield* send(work, { verb: "recorded", step, by: event.by }, retry);
        }),
      ),
      Effect.asVoid,
    );
  };

  const receiveProgram = Effect.fnUntraced(function* (work: Work, delivery: Delivery) {
    if (work.ticket.status.type !== "open") return;
    const actor = yield* restore(work, delivery.execution.id);
    const reply = actor.reply(delivery);
    if (reply) yield* receive(work, { ...reply, by: null }, actor);
  });

  const change = (
    work: Work,
    by: string,
    step: Step,
    verb: "changed" | "assigned" | "confirmed" = "changed",
  ) => send(work, { verb, by, step });

  return { send, change, receive, receiveProgram, requestAutomation, isStepMember };
});
