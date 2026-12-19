import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";

// A chart's state changes only when the chart receives a message, whoever sends it.

class Draft extends Core.State<Draft>()("Draft", {}) {}
class Waiting extends Core.State<Waiting>()("Waiting", {}) {}
class Approved extends Core.State<Approved>()("Approved", {}) {}
class Document extends Core.State<Document>()(
  "Document",
  {},
  { states: [Draft, Waiting, Approved], initial: Draft },
) {}
const APPROVE = Core.Message.make("APPROVE");

it.effect("a person or another system sends a message", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(
      Core.Actor()("Document", { incoming: Core.MessageGroup.make(APPROVE) })
        .statechart({
          state: Document,
          initial: Waiting,
          transitions: [Core.transition({ from: Waiting, tag: "APPROVE", to: Approved })],
        })
        .implement({ reducers: { APPROVE: () => new Approved() } }),
    );
    yield* TestClock.adjust("1 day");
    assert.deepEqual(yield* actor.state, new Waiting());
    assert.deepEqual(yield* actor.send.APPROVE(), new Core.Accepted({ state: new Approved() }));
    // No transition takes it here, so it's refused and nothing changes.
    assert.deepEqual(
      yield* actor.send.APPROVE(),
      new Core.Refused({ reason: '"Approved" has no transition for "APPROVE".' }),
    );
    assert.deepEqual(yield* actor.state, new Approved());
  }),
);

it.effect("a timer sends a message", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(
      Core.Actor()("Document", { incoming: Core.MessageGroup.make(APPROVE) })
        .statechart({
          state: Document,
          initial: Waiting,
          transitions: [
            Core.transition({ from: Waiting, tag: "APPROVE", after: 1000, to: Approved }),
          ],
        })
        .implement({ reducers: { APPROVE: () => new Approved() } }),
    );
    yield* TestClock.adjust(999);
    assert.deepEqual(yield* actor.state, new Waiting());
    yield* TestClock.adjust(1);
    assert.deepEqual(yield* actor.states.pipe(Core.waitFor(Approved)), new Approved());
  }),
);

class Review extends Core.Program<Review>()("Review", {
  outgoing: Core.MessageGroup.make(APPROVE),
}) {}
class ReviewChart extends Core.Actor<ReviewChart>()("ReviewChart", {}) {}
const reviewed = ReviewChart.statechart({
  state: Document,
  start: "SUBMIT",
  transitions: [
    Core.transition({ from: Draft, tag: "SUBMIT", to: Waiting, triggers: Review }),
    Core.transition({ from: Waiting, tag: "APPROVE", to: Approved }),
    Core.transition({ from: Waiting, when: Review.Stopped, to: Draft }),
  ],
});
const byCode = Review.implement({
  run: ({ emit }) => Effect.andThen(Effect.sleep(1000), emit.APPROVE()),
});
const TIMEOUT = Core.Message.make("TIMEOUT");
class Pause extends Core.Program<Pause>()("Pause", {
  outgoing: Core.MessageGroup.make(TIMEOUT),
}) {}
const byChart = Review.statechart({
  state: Document,
  start: "OPEN",
  transitions: [
    Core.transition({ from: Draft, tag: "OPEN", to: Waiting, triggers: Pause }),
    Core.transition({ from: Waiting, tag: "TIMEOUT", to: Approved }),
    Core.transition({ from: Waiting, when: Pause.Stopped, to: Draft }),
  ],
}).implement({
  reducers: {
    OPEN: () => new Waiting(),
    TIMEOUT: () => new Approved(),
    Pause: { Stopped: () => new Draft() },
  },
  emit: (state) => (state._tag === "Approved" ? { tag: "APPROVE", payload: undefined } : undefined),
  programs: { Pause: ({ emit }) => Effect.andThen(Effect.sleep(1000), emit.TIMEOUT()) },
});

it.effect.each([
  { sender: "a program", review: byCode },
  { sender: "another chart", review: byChart },
])("$sender sends a message", ({ review }) =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(
      reviewed.implement({
        reducers: {
          SUBMIT: () => new Waiting(),
          APPROVE: () => new Approved(),
          Review: { Stopped: () => new Draft() },
        },
        programs: { Review: review },
      }),
    );
    yield* TestClock.adjust(999);
    assert.deepEqual(yield* actor.state, new Waiting());
    yield* TestClock.adjust(1);
    assert.deepEqual(yield* actor.states.pipe(Core.waitFor(Approved)), new Approved());
  }),
);

it("refuses transitions from or to a state that has states of its own", () => {
  class Review extends Core.State<Review>()(
    "Review",
    {},
    { states: [Waiting, Approved], initial: Waiting },
  ) {}
  class Nested extends Core.State<Nested>()(
    "Nested",
    {},
    { states: [Draft, Review], initial: Draft },
  ) {}
  const incoming = Core.MessageGroup.make(APPROVE);
  for (const transition of [
    Core.transition({ from: Draft, tag: "APPROVE", to: Review }),
    Core.transition({ from: Review, tag: "APPROVE", to: Draft }),
  ])
    assert.throws(
      () =>
        Core.Actor()("Nested", { incoming }).statechart({
          state: Nested,
          transitions: [transition],
        }),
      '"Review" has states of its own: use one of them.',
    );
});

it("says what a reducer returned when it isn't one of the transition's states", () => {
  const { reduce } = Core.Actor()("Document", { incoming: Core.MessageGroup.make(APPROVE) })
    .statechart({
      state: Document,
      transitions: [Core.transition({ from: Draft, tag: "APPROVE", to: Approved })],
    })
    .implement({ reducers: { APPROVE: () => ({ ...new Approved() }) } });
  assert.throws(
    () => reduce(new Draft(), "APPROVE", undefined),
    "\"APPROVE\" returned a plain object, which isn't one of its states: make it with the state's class.",
  );
});
