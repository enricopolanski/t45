import {
  canReadStepHistory,
  canSeeStep,
  stepInTicket,
  ticketAccess,
} from "@t45/contracts/models/Workflow";
import { NotFound } from "@t45/contracts/resources/errors";
import * as Effect from "effect/Effect";
import { makeActiveActor } from "../auth/Authentication.ts";
import { ProjectRepository } from "./ProjectRepository.ts";
import { TicketRepository } from "./TicketRepository.ts";
import { WorkflowRepository } from "./WorkflowRepository.ts";

// New inputs and tool calls need current access; the owner retains their conversation history.
export const makeAccess = Effect.gen(function* () {
  const activeActor = yield* makeActiveActor;
  const projects = yield* ProjectRepository;
  const tickets = yield* TicketRepository;
  const workflows = yield* WorkflowRepository;
  /**
   * Finds a project for one of its people: an active member of a step of its workflow. `steps`
   * holds those steps' definition ids.
   */
  const load = Effect.fnUntraced(function* (actorId: string, projectId: string) {
    const actor = yield* activeActor(actorId);
    const project = yield* projects.get(projectId);
    if (
      actor === null ||
      project === null ||
      project.isArchived ||
      project.workflowVersionId === null
    )
      return yield* new NotFound();
    const steps = new Set(yield* projects.members.stepIdsOf(projectId, actorId));
    if (steps.size === 0) return yield* new NotFound();
    return { project, steps };
  });
  /** The projects whose board `actorId` opens: unarchived, adopted, with a step they work on. */
  const list = Effect.fnUntraced(function* (actorId: string) {
    const memberOf = new Set(
      (yield* projects.members.listForUser(actorId)).map((member) => member.projectId),
    );
    return (yield* projects.list).filter(
      (project) =>
        !project.isArchived && project.workflowVersionId !== null && memberOf.has(project.id),
    );
  });
  /**
   * The project of the ticket step `actorId` sees, as the step's page decides it: through the
   * project's history access too, once the step is completed. Null when they don't see it.
   */
  const projectOfStep = Effect.fnUntraced(function* (
    actorId: string,
    ticketId: string,
    stepId: string,
  ) {
    const ticket = yield* tickets.get(ticketId);
    const step = ticket === null ? null : stepInTicket(ticket, stepId);
    const version =
      ticket === null ? null : yield* workflows.versions.get(ticket.workflowVersionId);
    const project = ticket === null ? null : yield* projects.get(ticket.projectId);
    if (ticket === null || step === null || version === null || project === null) return null;
    const memberOf =
      (yield* activeActor(actorId)) !== null
        ? yield* projects.members.stepIdsOf(ticket.projectId, actorId)
        : [];
    const access = ticketAccess(new Set(memberOf), version, ticket);
    return canSeeStep(access, ticket, step) ||
      canReadStepHistory(access, project, version, ticket, step)
      ? project.id
      : null;
  });
  const seesStep = (actorId: string, ticketId: string, stepId: string) =>
    Effect.map(projectOfStep(actorId, ticketId, stepId), (projectId) => projectId !== null);
  return { load, list, seesStep, projectOfStep };
});
