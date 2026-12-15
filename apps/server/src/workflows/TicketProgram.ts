/**
 * A ticket is an execution of its workflow's program, pinned to its workflow version's chart,
 * under the ticket's own id. It acts for its project, which answers for its tickets.
 */
import type { Principal } from "@t45/contracts/models/Grant";
import type { Ticket, Workflow, WorkflowDefinition } from "@t45/contracts/models/Workflow";
import { TicketInput, ticketStateOf, workflowProgram } from "@t45/contracts/models/WorkflowProgram";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ProgramRepository, type Publication } from "../runtime/ProgramRepository.ts";
import { Runtime } from "../runtime/Runtime.ts";

const encodeInput = Schema.encodeSync(Schema.toCodecJson(TicketInput));

/** The program a version's tickets run: one version for every workflow version of the same structure. */
export const ticketPublication = (
  workflow: Pick<Workflow, "id" | "name">,
  definition: WorkflowDefinition,
): Publication => ({
  id: workflow.id,
  kind: "workflow",
  name: workflow.name,
  ...workflowProgram(definition),
  effect: "idempotent",
});

export const ticketStarter = (ticket: Pick<Ticket, "id" | "projectId">) => ({
  chain: [{ kind: "project", id: ticket.projectId }] satisfies ReadonlyArray<Principal>,
  scope: { projectId: ticket.projectId, ticketId: ticket.id },
});

export const ticketInput = (input: TicketInput) => encodeInput(input);

/**
 * Starts the execution of a ticket written elsewhere, such as a recorded one a benchmark replays,
 * where its steps stand: nothing its steps' entries did happens again.
 */
export const startTicketAt = (
  workflow: Pick<Workflow, "id" | "name">,
  definition: WorkflowDefinition,
  ticket: Ticket,
) =>
  Effect.gen(function* () {
    const value = ticketStateOf(definition, ticket);
    if (value === null) return yield* Effect.die(new Error("The ticket has no step to stand on."));
    const version = yield* (yield* ProgramRepository).ensure(
      ticketPublication(workflow, definition),
    );
    yield* (yield* Runtime)
      .startAt({
        executionId: ticket.id,
        programId: workflow.id,
        version,
        input: ticketInput({
          workflowVersionId: ticket.workflowVersionId,
          title: ticket.title,
          description: ticket.description,
          creatorUserId: ticket.creatorUserId,
          values: {},
          command: "workflows.startTicket",
        }),
        starter: ticketStarter(ticket),
        value,
      })
      .pipe(Effect.orDie);
  });
