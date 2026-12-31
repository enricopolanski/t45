import { assert, it } from "@effect/vitest";
import * as Core from "@t45/execution-engine/core";
import { makeHost } from "@t45/execution-engine/host";
import { makeMemoryStorage } from "@t45/execution-engine/memory";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeUserProgram } from "../src/user-program.ts";

class Asking extends Core.State<Asking>()("Asking", { missing: Schema.String }) {}
class Going extends Core.State<Going>()("Going", { price: Schema.Number }) {}
class Without extends Core.State<Without>()("Without", {}) {}
class Idle extends Core.State<Idle>()("Idle", {}) {}
class OrderState extends Core.State<OrderState>()(
  "OrderState",
  {},
  { states: [Idle, Asking, Going, Without], initial: Idle },
) {}
class AskUser extends Core.Program<AskUser>()("AskUser", {
  input: Schema.Struct({ missing: Schema.String }),
  outgoing: Core.MessageGroup.make(
    Core.Message.make("ANSWER_GIVEN", { payload: { price: Schema.Number } }),
    Core.Message.make("CONTINUE_WITHOUT_IT"),
  ),
}) {}
class Order extends Core.Actor<Order>()("Order", {
  incoming: Core.MessageGroup.make(Core.Message.make("ASK")),
}) {}
const order = Order.statechart({
  state: OrderState,
  transitions: [
    Core.transition({ from: Idle, tag: "ASK", to: Asking, triggers: AskUser }),
    Core.transition({ from: Asking, tag: "ANSWER_GIVEN", to: Going }),
    Core.transition({ from: Asking, tag: "CONTINUE_WITHOUT_IT", to: Without }),
    Core.transition({ from: Asking, when: AskUser.Stopped, to: Without }),
  ],
}).implement({
  reducers: {
    ASK: () => new Asking({ missing: "price" }),
    ANSWER_GIVEN: ({ payload }) => new Going(payload),
    CONTINUE_WITHOUT_IT: () => new Without(),
    AskUser: { Stopped: () => new Without() },
  },
  programs: { AskUser: makeUserProgram("AskUser", AskUser.definition) as never },
});

it.effect("a person's answer moves the chart on, whether it brings data or not", () =>
  Effect.gen(function* () {
    const host = yield* makeHost({
      storage: makeMemoryStorage(),
      resolve: () => Effect.succeed(order),
      programs: () =>
        Effect.succeed({
          start: () => Effect.void,
          send: () => Effect.void,
          stop: () => Effect.void,
        }),
    });
    const answers = [
      ["ANSWER_GIVEN", { price: 3 }, { _tag: "Going", price: 3 }],
      ["CONTINUE_WITHOUT_IT", null, { _tag: "Without" }],
    ] as const;
    for (const [tag, payload, state] of answers) {
      const command = { id: "1", version: "1", payload: null };
      yield* host.start({ id: tag, chart: "Order", version: "1" });
      yield* host.send({ ...command, actor: tag, tag: "ASK" });
      const person = (yield* host.saved(tag))!.runs[0]!.id;
      yield* host.sendToProgram({ ...command, actor: person, tag, payload });
      assert.deepEqual((yield* host.saved(tag))?.state, state);
      assert.isTrue((yield* host.saved(person))?.isAtEnd);
    }
  }),
);
