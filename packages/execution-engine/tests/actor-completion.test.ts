import { assert, it } from "@effect/vitest";
import { ActorStoppedError } from "@xstate/effect";
import { Cause, Effect, Exit } from "effect";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";

class Draft extends Core.State<Draft>()("Draft", {}) {}
class Published extends Core.State<Published>()("Published", {}) {}
class DocumentState extends Core.State<DocumentState>()(
  "DocumentState",
  {},
  { states: [Draft, Published], initial: Draft },
) {}

class Document extends Core.Program<Document>()("Document", {
  incoming: Core.MessageGroup.make(Core.Message.make("PUBLISH")),
}) {}

const chart = {
  state: DocumentState,
  transitions: [Core.transition({ from: Draft, tag: "PUBLISH", to: Published })],
};
const reducers = { PUBLISH: () => new Published() };

it.effect("a state with no outgoing transitions leaves the actor active", () =>
  Effect.gen(function* () {
    const document = Document.statechart(chart).implement({ reducers });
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
    const document = Document.statechart({ ...chart, done: Published }).implement({ reducers });
    const actor = yield* Adapter.createActor(document);
    yield* actor.send.PUBLISH();
    assert.deepEqual(yield* actor.getState(), new Published());

    const result = yield* Effect.exit(actor.send.PUBLISH());
    if (Exit.isSuccess(result)) assert.fail("The completed actor accepted another message.");
    assert.instanceOf(Cause.squash(result.cause), ActorStoppedError);
  }),
);
