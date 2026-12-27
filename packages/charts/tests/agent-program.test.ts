import { assert, it } from "@effect/vitest";
import * as Core from "@t45/execution-engine/core";
import { makeHost } from "@t45/execution-engine/host";
import { makeMemoryStorage } from "@t45/execution-engine/memory";
import type { Report } from "@t45/execution-engine/programs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AskedForAnswer, makeAgentProgram, Working } from "../src/agent-program.ts";
import { TakeTurn } from "../src/programs/take-turn.ts";

class ReadOrder extends Core.Program<ReadOrder>()("ReadOrder", {
  input: Schema.Struct({ file: Schema.String }),
  outgoing: Core.MessageGroup.make(
    Core.Message.make("READ", { payload: { title: Schema.String } }),
    Core.Message.make("UNREADABLE"),
  ),
}) {}
class Reading extends Core.State<Reading>()("Reading", { file: Schema.String }) {}
class Read extends Core.State<Read>()("Read", { title: Schema.String }) {}
class Unreadable extends Core.State<Unreadable>()("Unreadable", {}) {}
class Broken extends Core.State<Broken>()("Broken", { why: Schema.String }) {}
class Waiting extends Core.State<Waiting>()("Waiting", {}) {}
class OrderState extends Core.State<OrderState>()(
  "OrderState",
  {},
  { states: [Waiting, Reading, Read, Unreadable, Broken], initial: Waiting },
) {}
class Order extends Core.Actor<Order>()("Order", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("RECEIVED", { payload: { file: Schema.String } }),
  ),
}) {}
/** A chart with a step whose work an agent does. */
const order = Order.statechart({
  state: OrderState,
  transitions: [
    Core.transition({ from: Waiting, tag: "RECEIVED", to: Reading, triggers: ReadOrder }),
    Core.transition({ from: Reading, tag: "READ", to: Read }),
    Core.transition({ from: Reading, tag: "UNREADABLE", to: Unreadable }),
    Core.transition({ from: Reading, when: ReadOrder.Stopped, to: Broken }),
  ],
}).implement({
  reducers: {
    RECEIVED: ({ payload }) => new Reading(payload),
    READ: ({ payload }) => new Read(payload),
    UNREADABLE: () => new Unreadable(),
    ReadOrder: {
      Stopped: ({ payload }) =>
        new Broken({ why: payload._tag === "Failed" ? payload.error : payload._tag }),
    },
  },
  programs: { ReadOrder: makeAgentProgram("ReadOrder", ReadOrder.definition) as never },
});

/** The chart with its agent at work, whose turns end when the test says so. */
const startOrder = Effect.gen(function* () {
  let report: Report;
  const turns: string[] = [];
  const host = yield* makeHost({
    storage: makeMemoryStorage(),
    resolve: () => Effect.succeed(order),
    programs: (tell) => {
      report = tell;
      return Effect.succeed({
        start: ({ id }) => Effect.sync(() => void turns.push(id)),
        send: () => Effect.void,
        stop: () => Effect.void,
      });
    },
  });
  const version = "A";
  yield* host.start({ id: "order", chart: "Order", version });
  const payload = { file: "order.pdf" };
  yield* host.send({ actor: "order", id: "1", version, tag: "RECEIVED", payload });
  const agent = (yield* host.saved("order"))!.runs[0]!.id;
  const say = (tag: string, payload: Schema.Json, hasStopped = false) =>
    Effect.suspend(() => {
      const turn = turns.at(-1)!;
      return report(turn, { id: `${turn}/${tag}`, version, tag, payload, hasStopped });
    });
  return {
    turns,
    order: host.state("order"),
    agent: host.state(agent),
    answer: (answer: string, data: Schema.Json) =>
      host.sendToProgram({
        actor: agent,
        id: answer,
        version,
        tag: "RETURN_ANSWER",
        payload: { answer, data },
      }),
    endTurn: (outcome: "ended" | "failed") => say("TURN_ENDED", { outcome }),
    refuseKey: say("KEY_REFUSED", null),
    lose: say(Core.stopTag(TakeTurn.definition.id, Core.Lost), { _tag: "Lost" }, true),
  };
});
const work = { input: { file: "order.pdf" }, answer: null };

it.effect("the last answer that an agent gave counts, once its turn ends", () =>
  Effect.gen(function* () {
    const { order, answer, endTurn } = yield* startOrder;
    yield* answer("UNREADABLE", null);
    yield* answer("READ", { title: "Bolts" });
    assert.deepEqual(yield* order, new Reading({ file: "order.pdf" }));
    yield* endTurn("ended");
    assert.deepEqual(yield* order, new Read({ title: "Bolts" }));
  }).pipe(Effect.scoped),
);

it.effect("an answer without data is a message that carries nothing", () =>
  Effect.gen(function* () {
    const { order, answer, endTurn } = yield* startOrder;
    yield* answer("UNREADABLE", null);
    yield* endTurn("ended");
    assert.deepEqual(yield* order, new Unreadable());
  }).pipe(Effect.scoped),
);

it.effect("an agent that ends without an answer is reminded once, then its work has failed", () =>
  Effect.gen(function* () {
    const { order, agent, turns, endTurn, refuseKey } = yield* startOrder;
    yield* refuseKey;
    assert.deepEqual(yield* agent, new Working(work));
    yield* endTurn("ended");
    assert.deepEqual(yield* agent, new AskedForAnswer(work));
    yield* refuseKey;
    assert.deepEqual(yield* agent, new AskedForAnswer(work));
    assert.lengthOf(turns, 4);
    yield* endTurn("ended");
    assert.deepEqual(
      yield* order,
      new Broken({ why: "the agent ended without an answer, although it was reminded." }),
    );
  }).pipe(Effect.scoped),
);

it.effect("a turn that is cut off counts when it had an answer, and fails otherwise", () =>
  Effect.gen(function* () {
    const answered = yield* startOrder;
    yield* answered.answer("READ", { title: "Bolts" });
    yield* answered.lose;
    assert.deepEqual(yield* answered.order, new Read({ title: "Bolts" }));
    const silent = yield* startOrder;
    yield* silent.lose;
    assert.instanceOf(yield* silent.order, Broken);
  }).pipe(Effect.scoped),
);
