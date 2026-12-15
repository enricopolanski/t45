/**
 * A ticket is an execution of its workflow's program, pinned to the chart of its version's steps,
 * under the ticket's own id. It acts for its project: a project sponsors its tickets.
 */
import type { Principal } from "@t45/contracts/models/Grant";
import type { StepDefinition, Ticket, Workflow } from "@t45/contracts/models/Workflow";
import { TicketInput, ticketStateOf, workflowProgram } from "@t45/contracts/models/WorkflowProgram";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ProgramRepository, type Publication } from "../runtime/ProgramRepository.ts";
import { Runtime } from "../runtime/Runtime.ts";

const encodeInput = Schema.encodeSync(Schema.toCodecJson(TicketInput));

/** The program a version's tickets run: one version for every workflow version of the same structure. */
export const ticketPublication = (
  workflow: Pick<Workflow, "id" | "name">,
  steps: ReadonlyArray<StepDefinition>,
): Publication => ({
  id: workflow.id,
  kind: "workflow",
  name: workflow.name,
  ...workflowProgram(steps),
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
  steps: ReadonlyArray<StepDefinition>,
  ticket: Ticket,
) =>
  Effect.gen(function* () {
    const value = ticketStateOf(steps, ticket);
    if (value === null) return yield* Effect.die(new Error("The ticket has no step to stand on."));
    const version = yield* (yield* ProgramRepository).ensure(ticketPublication(workflow, steps));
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
