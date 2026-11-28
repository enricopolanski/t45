import { hasPermission, permissionsOf } from "@t45/contracts/models/Permission";
import {
  canReadStepHistory,
  canSeeStep,
  stepInTicket,
  ticketAccess,
} from "@t45/contracts/models/Workflow";
import { NotFound } from "@t45/contracts/resources/errors";
import * as Effect from "effect/Effect";
import { AgentRepository } from "../agents/AgentRepository.ts";
import { UserRepository } from "../org/UserRepository.ts";
import { ProjectRepository } from "./ProjectRepository.ts";
import { TicketRepository } from "./TicketRepository.ts";
import { WorkflowRepository } from "./WorkflowRepository.ts";

// New inputs and tool calls need current access; the owner retains their conversation history.
export const makeAccess = Effect.gen(function* () {
  const users = yield* UserRepository;
  const agents = yield* AgentRepository;
  const projects = yield* ProjectRepository;
  const tickets = yield* TicketRepository;
  const workflows = yield* WorkflowRepository;

  const resolveActor = Effect.fnUntraced(function* (actorId: string) {
    const user = yield* users.get(actorId);
    if (user !== null) {
      if (user.state !== "active") return null;
      return {
        id: user.id,
        isOrgAdmin: hasPermission({ permissions: permissionsOf(user.role) }, "workflows.manage"),
      };
    }
    const agent = yield* agents.get(actorId);
    if (agent?.status !== "active") return null;
    return {
      id: agent.id,
      isOrgAdmin: hasPermission({ permissions: permissionsOf(agent.role) }, "workflows.manage"),
    };
  });

  /**
   * Finds a project for one of its people: an active member of a step of its workflow. `steps`
   * holds those steps' definition ids.
   */
  const load = Effect.fnUntraced(function* (actorId: string, projectId: string) {
    const actor = yield* resolveActor(actorId);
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
    return { actor, project, steps };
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
   * Whether `actorId` sees the step of the ticket, as the step's page decides it: through the
   * project's history access too, once the step is completed.
   */
  const seesStep = Effect.fnUntraced(function* (actorId: string, ticketId: string, stepId: string) {
    const ticket = yield* tickets.get(ticketId);
    const step = ticket === null ? null : stepInTicket(ticket, stepId);
    const version =
      ticket === null ? null : yield* workflows.versions.get(ticket.workflowVersionId);
    const project = ticket === null ? null : yield* projects.get(ticket.projectId);
    if (ticket === null || step === null || version === null || project === null) return false;
    const memberOf =
      (yield* resolveActor(actorId)) !== null
        ? yield* projects.members.stepIdsOf(ticket.projectId, actorId)
        : [];
    const access = ticketAccess(new Set(memberOf), version, ticket);
    return (
      canSeeStep(access, ticket, step) || canReadStepHistory(access, project, version, ticket, step)
    );
  });
  return { load, list, seesStep };
});
