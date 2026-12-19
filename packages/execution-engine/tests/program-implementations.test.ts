import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";
import { toMermaid } from "../src/visualizer/sketch.ts";

class Draft extends Core.State<Draft>()("Draft", {}) {}
class Published extends Core.State<Published>()("Published", {}) {}
class DocumentState extends Core.State<DocumentState>()(
  "DocumentState",
  {},
  { states: [Draft, Published], initial: Draft },
) {}

const incoming = Core.MessageGroup.make(Core.Message.make("PUBLISH"));
class Document extends Core.Actor<Document>()("Document", { incoming }) {}

it.effect("a state with no outgoing transitions leaves the actor active", () =>
  Effect.gen(function* () {
    const document = Document.statechart({
      state: DocumentState,
      transitions: [Core.transition({ from: Draft, tag: "PUBLISH", to: Published })],
    }).implement({ reducers: { PUBLISH: () => new Published() } });
    const actor = yield* Adapter.createActor(document);
    assert.deepEqual(yield* actor.send.PUBLISH(), new Core.Accepted({ state: new Published() }));

    // The actor still answers the message: no transition applies, so it's refused.
    assert.deepEqual(
      yield* actor.send.PUBLISH(),
      new Core.Refused({ reason: '"Published" has no transition for "PUBLISH".' }),
    );
    assert.deepEqual(yield* actor.state, new Published());
  }),
);

class Reviewing extends Core.State<Reviewing>()("Reviewing", {}) {}
class Approved extends Core.State<Approved>()("Approved", {}) {}
class Declined extends Core.State<Declined>()("Declined", { reason: Schema.String }) {}
class ReviewState extends Core.State<ReviewState>()(
  "ReviewState",
  {},
  { states: [Reviewing, Approved, Declined], initial: Reviewing },
) {}
class Review extends Core.Program<Review>()("Review", {
  outgoing: Core.MessageGroup.make(
    Core.Message.make("APPROVED"),
    Core.Message.make("DECLINED", { payload: { reason: Schema.String } }),
  ),
}) {}

const review = Review.statechart({
  state: ReviewState,
  start: "DECIDE",
  transitions: [Core.transition({ from: Reviewing, tag: "DECIDE", to: [Approved, Declined] })],
});
function reviewByChart(decide: () => Approved | Declined) {
  return review.implement({
    reducers: { DECIDE: decide },
    emit: (state) => {
      if (state._tag === "Approved") return { tag: "APPROVED", payload: undefined };
      if (state._tag === "Declined") return { tag: "DECLINED", payload: { reason: state.reason } };
    },
  });
}

class Rejected extends Core.State<Rejected>()("Rejected", { reason: Schema.String }) {}
class Failed extends Core.State<Failed>()("Failed", { error: Schema.String }) {}
class Publication extends Core.State<Publication>()(
  "Publication",
  {},
  { states: [Draft, Reviewing, Published, Rejected, Failed], initial: Draft },
) {}

const publication = Document.statechart({
  state: Publication,
  transitions: [
    Core.transition({ from: Draft, tag: "PUBLISH", to: Reviewing, triggers: Review }),
    Core.transition({ from: Reviewing, tag: "APPROVED", to: Published }),
    Core.transition({ from: Reviewing, tag: "DECLINED", to: Rejected }),
    Core.transition({ from: Reviewing, when: Review.Failed, to: Failed }),
    Core.transition({ from: Reviewing, when: Review.Stopped, to: Failed }),
  ],
});
const reducers = publication.reducers({
  PUBLISH: () => new Reviewing(),
  APPROVED: () => new Published(),
  DECLINED: ({ payload }) => new Rejected(payload),
  Review: {
    Failed: ({ payload }) => new Failed(payload),
    Stopped: ({ payload }) => new Failed({ error: payload._tag }),
  },
});

it.effect("the parent can't tell a program written as code from one written as a chart", () =>
  Effect.gen(function* () {
    const reason = "Missing signature";
    for (const decision of [new Approved(), new Declined({ reason })]) {
      for (const document of [
        publication.implement({ reducers, programs: { Review: reviewByChart(() => decision) } }),
        publication.implement({
          reducers,
          programs: {
            Review: ({ emit }) =>
              decision._tag === "Approved" ? emit.APPROVED() : emit.DECLINED({ reason }),
          },
        }),
      ]) {
        const actor = yield* Adapter.createActor(document);
        yield* actor.send.PUBLISH();
        assert.deepEqual(
          yield* actor.states.pipe(Core.waitFor(Published, Rejected, Failed)),
          decision._tag === "Approved" ? new Published() : new Rejected({ reason }),
        );
      }
    }
    const graph = toMermaid(publication);
    assert.include(graph, "APPROVED");
    assert.include(graph, "DECLINED");
    assert.include(graph, "Review.Failed");
    assert.include(graph, "Review.Stopped");
  }),
);

it.effect("a program that crashes is Failed, written as code or as a chart", () =>
  Effect.gen(function* () {
    const error = new Error("Review crashed");
    for (const document of [
      publication.implement({
        reducers,
        programs: {
          Review: reviewByChart(() => {
            throw error;
          }),
        },
      }),
      publication.implement({ reducers, programs: { Review: () => Effect.die(error) } }),
    ]) {
      const actor = yield* Adapter.createActor(document);
      yield* actor.send.PUBLISH();
      assert.deepEqual(
        yield* actor.states.pipe(Core.waitFor(Failed)),
        new Failed({ error: "Review crashed" }),
      );
    }
  }),
);

it.effect("a program written as a chart gets the messages forwarded to it", () =>
  Effect.gen(function* () {
    class Signature extends Core.Program<Signature>()("Signature", {
      incoming: Core.MessageGroup.make(Core.Message.make("APPROVE")),
      outgoing: Core.MessageGroup.make(Core.Message.make("SIGNED")),
    }) {}
    const signature = Signature.statechart({
      state: ReviewState,
      transitions: [Core.transition({ from: Reviewing, tag: "APPROVE", to: Approved })],
    }).implement({
      reducers: { APPROVE: () => new Approved() },
      emit: () => ({ tag: "SIGNED", payload: undefined }),
    });
    const contract = Core.Actor()("Contract", {
      incoming: Core.MessageGroup.make(Core.Message.make("PUBLISH"), Core.Message.make("APPROVE")),
    })
      .statechart({
        state: Publication,
        transitions: [
          Core.transition({
            from: Draft,
            tag: "PUBLISH",
            to: Reviewing,
            triggers: Core.invoke(Signature, { forward: ["APPROVE"] }),
          }),
          Core.transition({ from: Reviewing, tag: "SIGNED", to: Published }),
          Core.transition({ from: Reviewing, when: Signature.Stopped, to: Failed }),
        ],
      })
      .implement({
        reducers: {
          PUBLISH: () => new Reviewing(),
          SIGNED: () => new Published(),
          Signature: { Stopped: ({ payload }) => new Failed({ error: payload._tag }) },
        },
        programs: { Signature: signature },
      });
    const actor = yield* Adapter.createActor(contract);
    yield* actor.send.PUBLISH();
    // The contract has no transition for it, but passing it on to the program is taking it.
    assert.deepEqual(yield* actor.send.APPROVE(), new Core.Accepted({ state: new Reviewing() }));
    yield* actor.states.pipe(Core.waitFor(Published));
  }),
);
