import {
  advanceProgram,
  ProgramEvent,
  type ProgramChart,
  type ProgramTurn,
  Refused,
} from "@t45/contracts/models/Program";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Actor, Call, Fn, Method, type Out } from "shem";
import type { Wire } from "shem/provider";
import { openActor } from "./ActorHost.ts";

/** Every program implements one duplex call. The provider checks its particular protocol. */
const signature = {
  result: Schema.Json,
  receives: ProgramEvent,
  emits: ProgramEvent,
  error: Refused.fields.reason,
};
const Program = Actor.define("program", {
  // Null is internal to the host. A public incoming event always has a type and data.
  methods: { run: { argument: Schema.Json, ...signature, receives: Schema.NullOr(ProgramEvent) } },
});
const Child = Fn.define("child", {
  argument: { programId: Schema.String, input: Schema.Json },
  ...signature,
});
const calls = { child: Call.many(Child) };
const implement = Method.implement(Program.methods.run);
type Config = Parameters<typeof implement<typeof Schema.String, typeof calls>>[0];
type Context = Parameters<NonNullable<NonNullable<Config["on"]>["start"]>>[0];

/** Shem owns child handles, streaming replies, interruption and propagation of cancellation. */
const implementation = (chart: ProgramChart) => {
  type Plan = NonNullable<ReturnType<typeof advanceProgram>>;
  type Position = { next: Plan; index: number };
  let current: Position | undefined;
  let pending: Position | undefined;

  const perform = (context: Context, next: Plan, from = 0) => {
    const actions: Out[] = [];
    for (let index = from; index < next.effects.length; index++) {
      const effect = next.effects[index]!;
      if (effect.type === "emit") {
        actions.push(context.emit(effect.event));
        continue;
      }
      const child = context.calls.child[effect.slot];
      switch (effect.type) {
        case "start":
          if (child) return { state: next.snapshot, do: [context.fail("slot_taken")] };
          actions.push(
            context.request.child(
              { programId: effect.programId, input: effect.input },
              { key: effect.slot },
            ),
          );
          break;
        case "send":
          if (!child) return { state: next.snapshot, do: [context.fail("not_running")] };
          actions.push(context.send(child, effect.event));
          continue;
        case "stop":
          if (!child) continue;
          actions.push(context.interrupt(child));
          break;
      }
      // Shem opens and closes handles after the handler returns. Let it apply that change
      // before interpreting the rest of this same XState transition in the same transaction.
      if (index + 1 < next.effects.length || next.isDone) {
        pending = { next, index: index + 1 };
        return { state: next.snapshot, do: actions };
      }
    }
    if (next.isDone) actions.push(context.succeed(next.output ?? null));
    return { state: next.snapshot, do: actions };
  };

  const advance = (context: Context, turn: ProgramTurn, internal = false) => {
    const next = advanceProgram(chart, turn);
    if (!next) return { state: context.state, do: internal ? [] : [context.fail("unhandled")] };
    return perform(context, next);
  };

  const actor = Actor.implement(Program)({
    methods: {
      run: implement({
        state: Schema.String,
        calls,
        on: {
          start: (context) => advance(context, { input: context.argument }),
          received: (context) => {
            if (context.element !== null)
              return advance(context, { snapshot: context.state, event: context.element });
            if (!current) return { state: context.state, do: [context.fail("invalid_event")] };
            return perform(context, current.next, current.index);
          },
          emitted: {
            child: (context) =>
              advance(
                context,
                {
                  snapshot: context.state,
                  event: {
                    type: "$" + context.key + ".event." + context.element.type,
                    data: context.element.data,
                  },
                },
                true,
              ),
          },
          response: {
            child: (context) =>
              advance(
                context,
                {
                  snapshot: context.state,
                  event: Exit.isSuccess(context.response)
                    ? { type: "$" + context.key + ".done", data: context.response.value }
                    : { type: "$" + context.key + ".failed", data: null },
                },
                true,
              ),
          },
        },
      }),
    },
  });
  // Shem can evaluate a handler more than once. Its input cursor advances only between turns.
  const resume = () => {
    current = pending;
    pending = undefined;
    return current !== undefined;
  };
  return { actor, resume };
};

export const receive = (
  chart: ProgramChart,
  id: string,
  snapshot: string | undefined,
  wire: Wire,
  now: number,
) => {
  const { actor, resume } = implementation(chart);
  const host = openActor(actor, { actor: Program.name, key: "create:" + id }, snapshot, now);
  const sent = host.receive(wire);
  while (resume())
    sent.push(...host.receive({ t: "element", handle: id, value: null, toCaller: false }));
  return { sent, snapshot: host.snapshot() };
};
