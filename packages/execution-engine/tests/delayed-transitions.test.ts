import { assert, it } from "@effect/vitest";
import { Effect, Fiber, Schema } from "effect";
import * as TestClock from "effect/testing/TestClock";
import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";
import { toMermaid } from "../src/visualizer/sketch.ts";

class Pending extends Core.State<Pending>()("Pending", { extended: Schema.Boolean }) {}
class Checking extends Core.State<Checking>()("Checking", {}) {}
class Expired extends Core.State<Expired>()("Expired", {}) {}
class Approval extends Core.State<Approval>()(
  "Approval",
  {},
  {
    states: [Pending, Checking, Expired],
    initial: Pending,
  },
) {}

const check = Core.Message.make("CHECK_STATUS");
class Deadline extends Core.Actor<Deadline>()("Deadline", {
  incoming: Core.MessageGroup.make(check, Core.Message.make("EXTEND"), Core.Message.make("REOPEN")),
}) {}

const deadline = Deadline.statechart({
  state: Approval,
  transitions: [
    Core.transition({
      from: Pending,
      tag: "CHECK_STATUS",
      after: "30 seconds",
      to: [Pending, Expired],
    }),
    Core.transition({ from: Pending, tag: "EXTEND", to: Pending }),
    Core.transition({ from: Expired, tag: "REOPEN", to: Pending }),
  ],
});

const approval = deadline.implement({
  reducers: {
    CHECK_STATUS: ({ state }) =>
      state.extended ? new Pending({ extended: false }) : new Expired(),
    EXTEND: () => new Pending({ extended: true }),
    REOPEN: () => new Pending({ extended: false }),
  },
});

function openApproval() {
  return Adapter.createActor(approval, { initial: new Pending({ extended: false }) });
}

it.effect("waitFor matches the current state or the first requested state reached later", () =>
  Effect.gen(function* () {
    const actor = yield* openApproval();
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(Expired, Pending)),
      new Pending({ extended: false }),
    );

    const outcome = yield* Effect.forkChild(actor.states.pipe(Core.waitFor(Checking, Expired)), {
      startImmediately: true,
    });
    yield* TestClock.adjust("30 seconds");
    yield* actor.send.REOPEN();
    assert.deepEqual(yield* Fiber.join(outcome), new Expired());
  }),
);

it.effect(
  "uses the current state once at the deadline, even when two destinations are possible",
  () =>
    Effect.gen(function* () {
      const actor = yield* openApproval();
      yield* TestClock.adjust("15 seconds");
      yield* actor.send.EXTEND();
      yield* TestClock.adjust("15 seconds");
      assert.deepEqual(yield* actor.state, new Pending({ extended: false }));
      // One line at the deadline, to a diamond with a line to each destination.
      const diagram = toMermaid(deadline);
      const [, choice] = diagram.match(/--> (c\d+) : CHECK_STATUS after 30 seconds/) ?? [];
      assert.equal(diagram.match(new RegExp(`${choice} --> `, "g"))?.length, 2);
    }),
);

it.effect("manual expiration cancels the old deadline and reopening starts a fresh one", () =>
  Effect.gen(function* () {
    const actor = yield* openApproval();
    yield* TestClock.adjust("10 seconds");
    assert.deepEqual(yield* actor.send.CHECK_STATUS(), new Core.Accepted({ state: new Expired() }));
    yield* actor.send.REOPEN();
    yield* TestClock.adjust("20 seconds");
    assert.deepEqual(yield* actor.state, new Pending({ extended: false }));
    yield* TestClock.adjust("10 seconds");
    assert.deepEqual(yield* actor.state, new Expired());
  }),
);

const status = Core.Message.make("STATUS", { payload: Schema.Boolean });
class CheckStatus extends Core.Program<CheckStatus>()("CheckStatus", {
  outgoing: Core.MessageGroup.make(status),
}) {}

it.effect("a deadline can start a program whose response determines the next state", () =>
  Effect.gen(function* () {
    const chart = Core.Actor()("ApprovalCheck", {
      incoming: Core.MessageGroup.make(check),
    }).statechart({
      state: Approval,
      transitions: [
        Core.transition({
          from: Pending,
          tag: "CHECK_STATUS",
          after: "30 seconds",
          to: Checking,
          triggers: CheckStatus,
        }),
        Core.transition({ from: Checking, tag: "STATUS", to: [Pending, Expired] }),
        Core.transition({ from: Checking, when: CheckStatus.Stopped, to: Expired }),
      ],
    });
    const implementation = chart.implement({
      reducers: {
        CHECK_STATUS: () => new Checking(),
        STATUS: ({ payload: expired }) =>
          expired ? new Expired() : new Pending({ extended: false }),
        CheckStatus: { Stopped: () => new Expired() },
      },
      programs: { CheckStatus: ({ emit }) => emit.STATUS(true) },
    });
    const actor = yield* Adapter.createActor(implementation, {
      initial: new Pending({ extended: false }),
    });
    yield* TestClock.adjust("30 seconds");
    assert.deepEqual(yield* actor.state, new Expired());
  }),
);
