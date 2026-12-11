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
import { SUPPORT_BOARD } from "./SupportBoard.ts";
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
    const [actor, project, stepIds] = yield* Effect.all(
      [
        activeActor(actorId),
        projects.get(projectId),
        projects.members.stepIdsOf(projectId, actorId),
      ],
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
    const [memberships, allProjects] = yield* Effect.all(
      [projects.members.listForUser(actorId), projects.list],
      { concurrency: "unbounded" },
    );
    const memberOf = new Set(memberships.map((member) => member.projectId));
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
          ? projects.members.stepIdsOf(ticket.projectId, actorId)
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
  const stepViewerAccess = Effect.fnUntraced(function* (
    memberId: string,
    ticketId: string,
    stepId: string,
  ) {
    const [ticket, member] = yield* Effect.all([tickets.get(ticketId), activeActor(memberId)], {
      concurrency: "unbounded",
    });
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
    const stepsByUser = new Map<string, Set<string>>();
    for (const row of allMembers) {
      let set = stepsByUser.get(row.userId);
      if (set === undefined) {
        set = new Set();
        stepsByUser.set(row.userId, set);
      }
      set.add(row.stepId);
    }
    const isSupportBoard = ticket.projectId === SUPPORT_BOARD.projectId;
    const canActiveViewerSee = (viewerId: string) => {
      const held = stepsByUser.get(viewerId);
      const memberSteps = isSupportBoard
        ? new Set([...(held ?? []), SUPPORT_BOARD.stepId])
        : (held ?? new Set<string>());
      const access = ticketAccess(memberSteps, version, ticket);
      return (
        canSeeStep(access, ticket, step) ||
        canReadStepHistory(access, project, version, ticket, step)
      );
    };
    const memberSees =
      member !== null
        ? canActiveViewerSee(memberId)
        : canSeeStep(ticketAccess(new Set(), version, ticket), ticket, step) ||
          canReadStepHistory(
            ticketAccess(new Set(), version, ticket),
            project,
            version,
            ticket,
            step,
          );
    if (!memberSees) return null;
    return { canActiveAgentSee: canActiveViewerSee };
  });
  const seesStep = (actorId: string, ticketId: string, stepId: string) =>
    Effect.map(projectOfStep(actorId, ticketId, stepId), (projectId) => projectId !== null);
  return { load, list, seesStep, projectOfStep, stepViewerAccess };
});
