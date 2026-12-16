import { assert, it } from "@effect/vitest";
import { ActorStoppedError } from "@xstate/effect";
import { Cause, Effect, Exit, Schema } from "effect";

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
class OpenDocument extends Core.Program<OpenDocument>()("OpenDocument", { incoming }) {}
class Document extends Core.Program<Document>()("Document", {
  incoming,
  onDone: [Published],
}) {}

const chart = {
  state: DocumentState,
  transitions: [Core.transition({ from: Draft, tag: "PUBLISH", to: Published })],
};
const reducers = { PUBLISH: () => new Published() };

it.effect("a state with no outgoing transitions leaves the actor active", () =>
  Effect.gen(function* () {
    const document = OpenDocument.statechart(chart).implement({ reducers });
    const actor = yield* Adapter.createActor(document);
    yield* actor.send.PUBLISH();
    assert.deepEqual(yield* actor.getState(), new Published());

    // The actor still acknowledges the message even though no transition applies.
    yield* actor.send.PUBLISH();
    assert.deepEqual(yield* actor.getState(), new Published());
  }),
);

it.effect("declaring Published as done stops the same actor from accepting messages", () =>
  Effect.gen(function* () {
    const document = Document.statechart(chart).implement({ reducers });
    const actor = yield* Adapter.createActor(document);
    yield* actor.send.PUBLISH();
    assert.deepEqual(yield* actor.getState(), new Published());

    const result = yield* Effect.exit(actor.send.PUBLISH());
    if (Exit.isSuccess(result)) assert.fail("The completed actor accepted another message.");
    assert.instanceOf(Cause.squash(result.cause), ActorStoppedError);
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
  onDone: [Approved, Declined],
  onError: Schema.Unknown,
}) {}

const review = Review.statechart({
  state: ReviewState,
  start: "DECIDE",
  transitions: [Core.transition({ from: Reviewing, tag: "DECIDE", to: [Approved, Declined] })],
});

class Rejected extends Core.State<Rejected>()("Rejected", { reason: Schema.String }) {}
class Failed extends Core.State<Failed>()("Failed", { error: Schema.Unknown }) {}
class Publication extends Core.State<Publication>()(
  "Publication",
  {},
  { states: [Draft, Reviewing, Published, Rejected, Failed], initial: Draft },
) {}

const publication = Document.statechart({
  state: Publication,
  transitions: [
    Core.transition({
      from: Draft,
      tag: "PUBLISH",
      to: Reviewing,
      triggers: Core.invoke(Review, {
        onDone: { Approved: Published, Declined: Rejected },
        onError: Failed,
      }),
    }),
  ],
});

const publish = publication.reducers({
  PUBLISH: () => new Reviewing(),
  Review: {
    onDone: {
      Approved: () => new Published(),
      Declined: ({ payload }) => new Rejected({ reason: payload.reason }),
    },
    onError: ({ payload }) => new Failed({ error: payload }),
  },
});

it.effect("an Effect and a child chart route the same terminal states through the parent", () =>
  Effect.gen(function* () {
    const reason = "Missing signature";
    for (const decision of [new Approved(), new Declined({ reason })]) {
      for (const Review of [
        () => Effect.succeed(decision),
        review.implement({ reducers: { DECIDE: () => decision } }),
      ]) {
        const actor = yield* Adapter.createActor(
          publication.implement({ reducers: publish, programs: { Review } }),
        );
        yield* actor.send.PUBLISH();
        assert.deepEqual(
          yield* actor.waitFor(Published, Rejected, Failed),
          decision._tag === "Approved" ? new Published() : new Rejected({ reason }),
        );
      }
    }
    const graph = toMermaid(publication);
    assert.include(graph, "Review.onDone.Approved");
    assert.include(graph, "Review.onDone.Declined");
    assert.include(graph, "Review.onError");
  }),
);

it.effect("a crash reaches onError without a terminal state", () =>
  Effect.gen(function* () {
    const error = new Error("Review crashed");
    for (const Review of [
      () => Effect.die(error),
      review.implement({
        reducers: {
          DECIDE: () => {
            throw error;
          },
        },
      }),
    ]) {
      const actor = yield* Adapter.createActor(
        publication.implement({ reducers: publish, programs: { Review } }),
      );
      yield* actor.send.PUBLISH();
      const state = yield* actor.waitFor(Failed);
      assert.strictEqual(state.error, error);
    }
  }),
);
