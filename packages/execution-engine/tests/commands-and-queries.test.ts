import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";

// Everything reaches an actor through its mailbox, and every command gets a reply.

class Open extends Core.State<Open>()("Open", { count: Schema.Number }) {}
class Closed extends Core.State<Closed>()("Closed", {}) {}
class Counter extends Core.State<Counter>()(
  "Counter",
  {},
  { states: [Open, Closed], initial: Open },
) {}
const ADD = Core.Message.make("ADD", { payload: Schema.Number });
const CLOSE = Core.Message.make("CLOSE");
const counter = Core.Actor()("Counter", { incoming: Core.MessageGroup.make(ADD, CLOSE) })
  .statechart({
    state: Counter,
    initial: Open,
    transitions: [
      Core.transition({ from: Open, tag: "ADD", to: Open }),
      Core.transition({ from: Open, tag: "CLOSE", to: Closed }),
    ],
  })
  .implement({
    reducers: {
      ADD: ({ state, payload }) => new Open({ count: state.count + payload }),
      CLOSE: () => new Closed(),
    },
  });

it.effect("a command that changes nothing is still accepted", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(counter, { initial: new Open({ count: 1 }) });
    assert.deepEqual(
      yield* actor.send.ADD(0),
      new Core.Accepted({ state: new Open({ count: 1 }) }),
    );
  }),
);

it.effect("a command whose data doesn't fit is refused, and nothing changes", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(counter, { initial: new Open({ count: 1 }) });
    const reply = yield* actor.send.ADD("two" as never);
    assert.deepEqual(reply, new Core.Refused({ reason: "Expected number" }));
    assert.deepEqual(yield* actor.state, new Open({ count: 1 }));
  }),
);

it.effect("every actor answers the same two queries, also one without timers or programs", () =>
  Effect.gen(function* () {
    const actor = Core.createActor(counter, { initial: new Open({ count: 1 }) });
    const subscribed = yield* Deferred.make<void>();
    const history = yield* actor.states.pipe(
      Stream.tap(() => Deferred.succeed(subscribed, undefined)),
      Stream.take(3),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(subscribed);
    yield* actor.send.ADD(2);
    // Refused, so the states don't change.
    yield* actor.send.ADD("two" as never);
    yield* actor.send.CLOSE();
    assert.deepEqual(yield* Fiber.join(history), [
      new Open({ count: 1 }),
      new Open({ count: 3 }),
      new Closed(),
    ]);
    assert.deepEqual(yield* actor.state, new Closed());
  }),
);

it.effect("a chart that crashes fails whoever watches it, with its error", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(
      Core.Actor()("Counter", { incoming: Core.MessageGroup.make(ADD, CLOSE) })
        .statechart({
          state: Counter,
          initial: Open,
          transitions: [Core.transition({ from: Open, tag: "CLOSE", to: Closed })],
        })
        .implement({
          reducers: {
            CLOSE: () => {
              throw new Error("The lock is jammed");
            },
          },
        }),
      { initial: new Open({ count: 1 }) },
    );
    const watching = yield* Effect.forkChild(actor.states.pipe(Core.waitFor(Closed)), {
      startImmediately: true,
    });
    const exits: readonly Exit.Exit<unknown>[] = [
      yield* Effect.exit(actor.send.CLOSE()),
      yield* Fiber.await(watching),
    ];
    for (const exit of exits) {
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit))
        assert.equal((Cause.squash(exit.cause) as Error).message, "The lock is jammed");
    }
  }),
);
