import {
  canReadStepHistory,
  canSeeStep,
  stepInTicket,
  ticketAccess,
} from "@t45/contracts/models/Workflow";
import { NotFound } from "@t45/contracts/resources/errors";
import * as Effect from "effect/Effect";
import { memberIds } from "../auth/Authority.ts";
import { makeActiveActor } from "../auth/Authentication.ts";
import { ProjectRepository } from "./ProjectRepository.ts";
import { SUPPORT_BOARD } from "./SupportBoard.ts";
import { TicketRepository } from "./TicketRepository.ts";
import { WorkflowRepository } from "./WorkflowRepository.ts";

// New inputs and tool calls need current access; the owner retains their conversation history.
export const makeAccess = Effect.gen(function* () {
  const activeActor = yield* makeActiveActor;
  const projects = yield* ProjectRepository;
  const tickets = yield* TicketRepository;
  const workflows = yield* WorkflowRepository;

  const memberships = (actorId: string, projectId?: string) =>
    Effect.flatMap(memberIds(actorId), (ids) => projects.members.shared(ids, projectId));
  const memberSteps = (projectId: string, actorId: string) =>
    Effect.map(memberships(actorId, projectId), (rows) => rows.map((row) => row.stepId));
  /**
   * Finds a project for one of its people: an active member of a step of its workflow. `steps`
   * holds those steps' definition ids.
   */
  const load = Effect.fnUntraced(function* (actorId: string, projectId: string) {
    const [actor, project, stepIds] = yield* Effect.all(
      [activeActor(actorId), projects.get(projectId), memberSteps(projectId, actorId)],
      { concurrency: "unbounded" },
    );
    if (
      actor === null ||
      project === null ||
      project.isArchived ||
      project.workflowVersionId === null
    )
      return yield* new NotFound();
    const steps = new Set(stepIds);
    if (steps.size === 0) return yield* new NotFound();
    return { project, steps };
  });
  /** The projects whose board `actorId` opens: unarchived, adopted, with a step they work on. */
  const list = Effect.fnUntraced(function* (actorId: string) {
    const [steps, allProjects] = yield* Effect.all([memberships(actorId), projects.list], {
      concurrency: "unbounded",
    });
    const memberOf = new Set(steps.map((member) => member.projectId));
    return allProjects.filter(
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
    const [ticket, actor] = yield* Effect.all([tickets.get(ticketId), activeActor(actorId)], {
      concurrency: "unbounded",
    });
    const step = ticket === null ? null : stepInTicket(ticket, stepId);
    if (ticket === null || step === null) return null;
    const [version, project, memberOf] = yield* Effect.all(
      [
        workflows.versions.get(ticket.workflowVersionId),
        projects.get(ticket.projectId),
        actor !== null
          ? memberSteps(ticket.projectId, actorId)
          : Effect.succeed([] as ReadonlyArray<string>),
      ],
      { concurrency: "unbounded" },
    );
    if (version === null || project === null) return null;
    const access = ticketAccess(new Set(memberOf), version, ticket);
    return canSeeStep(access, ticket, step) ||
      canReadStepHistory(access, project, version, ticket, step)
      ? project.id
      : null;
  });
  /**
   * Checks whether `memberId` sees the step and returns a predicate for active candidate agents
   * using one shared ticket + project + version + step-members load instead of N per-agent reads.
   */
  const stepViewerAccess = Effect.fnUntraced(function* (memberId: string, stepId: string) {
    const [ticket, member] = yield* Effect.all(
      [tickets.getByStepId(stepId), activeActor(memberId)],
      { concurrency: "unbounded" },
    );
    const step = ticket === null ? null : stepInTicket(ticket, stepId);
    if (ticket === null || step === null) return null;
    const [version, project, allMembers] = yield* Effect.all(
      [
        workflows.versions.get(ticket.workflowVersionId),
        projects.get(ticket.projectId),
        projects.members.listForProject(ticket.projectId),
      ],
      { concurrency: "unbounded" },
    );
    if (version === null || project === null) return null;
    const stepsByUser = Map.groupBy(allMembers, (row) => row.userId);
    const canSee = (viewerId?: string) => {
      const steps = new Set(viewerId ? stepsByUser.get(viewerId)?.map((row) => row.stepId) : []);
      if (viewerId && ticket.projectId === SUPPORT_BOARD.projectId) steps.add(SUPPORT_BOARD.stepId);
      const access = ticketAccess(steps, version, ticket);
      return (
        canSeeStep(access, ticket, step) ||
        canReadStepHistory(access, project, version, ticket, step)
      );
    };
    return canSee(member?.id) ? { canActiveAgentSee: canSee } : null;
  });
  const seesStep = (actorId: string, ticketId: string, stepId: string) =>
    Effect.map(projectOfStep(actorId, ticketId, stepId), (projectId) => projectId !== null);
  return { load, list, seesStep, projectOfStep, stepViewerAccess, memberSteps, memberships };
});
