import { ProgramEvent } from "@t45/contracts/models/Program";
import type { Ticket, WorkflowVersion } from "@t45/contracts/models/Workflow";
import { advanceTicket, TicketEvent, type TicketTurn } from "@t45/contracts/models/WorkflowChart";
import { WorkflowMessage } from "@t45/contracts/models/WorkflowDefinition";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Actor, Call, Fn, type Out } from "shem";
import type { HostSnapshot } from "shem/provider";

import { openActor } from "../programs/ActorHost.ts";
import type { Delivery } from "../programs/ProgramRepository.ts";

const Address = Schema.Struct({
  stepId: Schema.String,
  slot: Schema.String,
  isSpawned: Schema.Boolean,
  priorId: Schema.optionalKey(Schema.String),
});
type Address = typeof Address.Type;
const Program = Fn.define("program", {
  argument: Address,
  emits: ProgramEvent,
  receives: ProgramEvent,
  result: WorkflowMessage,
});
const TicketActor = Actor.define("ticket", {
  make: { ticketId: Schema.String },
  methods: { dispatch: { argument: TicketEvent }, attach: { argument: Address } },
});
const address = Schema.decodeUnknownSync(Address);
const event = Schema.decodeUnknownSync(ProgramEvent);
const key = (stepId: string | null, slot: string) => JSON.stringify([stepId, slot]);
const keyOf = (call: Address) => key(call.isSpawned ? null : call.stepId, call.slot);
type Reply = Extract<TicketEvent, { verb: "child" | "spawned" }>;

/**
 * The locked ticket supplies the facts for one turn. Shem owns the chart position and
 * the live calls. Historical step references are never used to address a new call.
 */
export const openTicket = (version: WorkflowVersion, ticket: Ticket, saved: string | null) => {
  const checkpoint = saved === null ? null : (JSON.parse(saved) as HostSnapshot);
  const legacy = checkpoint !== null && !Object.hasOwn(checkpoint, "node");
  let turn: TicketTurn | null = null;
  let invalid = false;
  let message: WorkflowMessage | undefined;
  const implementation = Actor.implement(TicketActor)({
    state: Schema.NullOr(Schema.String),
    calls: { program: Call.many(Program) },
    methods: {
      attach: ({ request, argument }) => [request.program(argument, { key: keyOf(argument) })],
      dispatch: ({ argument, state, calls, send, interrupt }) => {
        turn = advanceTicket(version, ticket, state, argument);
        if (!turn || turn.refusal) return [];
        const actions: Out[] = [];
        const closed = new Set<string>();
        for (const command of turn.commands) {
          const call =
            calls.program[key(command.stepId, command.slot)] ??
            calls.program[key(null, command.slot)];
          if (!call || closed.has(call.id)) {
            invalid = true;
            return [];
          }
          if (command.event) actions.push(send(call, command.event));
          else closed.add(call.id);
        }
        for (const call of Object.values(calls.program)) {
          const route = routes.get(call.id)!;
          if (
            turn.status.type !== "open" ||
            closed.has(call.id) ||
            (!route.isSpawned && turn.exits.has(route.stepId))
          )
            actions.push(interrupt(call));
        }
        return { state: turn.snapshot, do: actions };
      },
    },
    on: {
      start: () => ({ state: legacy ? saved : null }),
      emitted: {
        program: ({ element }) => {
          message = element;
          return [];
        },
      },
      response: {
        program: ({ response }) => {
          if (Exit.isSuccess(response)) message = response.value;
          return [];
        },
      },
    },
  });
  const host = openActor(
    implementation,
    Actor.idFor(TicketActor)({ ticketId: ticket.id }),
    legacy ? null : checkpoint,
  );
  const routes = new Map(
    host.pending().map(([handle, outgoing]) => [handle, address(outgoing.request.argument)]),
  );
  const executionId = (handle: string) => routes.get(handle)?.priorId ?? handle;
  const attach = (target: Address) => {
    for (const [handle, route] of routes)
      if (host.waits(handle) && keyOf(route) === keyOf(target))
        return { id: executionId(handle), started: false };
    const call = host.invoke("attach", target).find((wire) => wire.t === "call")!;
    routes.set(call.handle, target);
    return { id: executionId(call.handle), started: true };
  };
  return {
    legacy,
    attach,
    snapshot: host.snapshot,
    dispatch: (input: TicketEvent) => {
      invalid = false;
      const sent = host.invoke("dispatch", input);
      const commands: Array<{ id: string; event: ProgramEvent | null }> = [];
      for (const wire of sent) {
        if (wire.t === "element")
          commands.push({ id: executionId(wire.handle), event: event(wire.value) });
        if (wire.t === "end" && !wire.toCaller)
          commands.push({ id: executionId(wire.handle), event: null });
      }
      return { turn, commands, invalid };
    },
    reply: ({ execution, event }: Delivery): Reply | undefined => {
      for (const [handle, route] of routes) {
        if (executionId(handle) !== execution.id || !host.waits(handle)) continue;
        host.receive(
          event
            ? { t: "element", handle, toCaller: true, value: event }
            : {
                t: "end",
                handle,
                toCaller: true,
                exit: {
                  _tag: "Success",
                  value: { type: execution.status, data: execution.output ?? null },
                },
              },
        );
        if (!message) return;
        const reply = { slot: route.slot, isOutcome: !event, message };
        if (route.isSpawned) return { verb: "spawned", ...reply };
        const step = ticket.steps.find((step) => step.id === route.stepId);
        if (step) return { verb: "child", step, ...reply };
      }
    },
  };
};

export type TicketActor = ReturnType<typeof openTicket>;
