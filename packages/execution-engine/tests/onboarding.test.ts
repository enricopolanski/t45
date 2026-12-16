import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";
import { Cancelled, Completed, CreatingAccount, onboarding } from "../src/examples/onboarding.ts";
import { toMermaid } from "../src/visualizer/sketch.ts";

it.effect("verification completes locally and onboarding can still create the account", () =>
  Effect.gen(function* () {
    const email = "alice@example.com";
    for (const actor of [Core.createActor(onboarding), yield* Adapter.createActor(onboarding)]) {
      yield* actor.send.START();
      yield* actor.send.VERIFY(email);
      assert.deepEqual(yield* actor.getState(), new CreatingAccount({ email }));
      yield* actor.send.ACCOUNT_CREATED();
      assert.deepEqual(yield* actor.getState(), new Completed({ email }));
    }
  }),
);

it.effect("rejection ends onboarding with the reason from verification", () =>
  Effect.gen(function* () {
    const reason = "Invalid signature";
    const actor = yield* Adapter.createActor(onboarding);
    yield* actor.send.START();
    yield* actor.send.REJECT(reason);
    assert.deepEqual(yield* actor.getState(), new Cancelled({ reason }));
  }),
);

it("shows both verification outcomes in the parent chart", () => {
  const graph = toMermaid(onboarding);
  assert.include(graph, "Verification.onDone.Verified");
  assert.include(graph, "Verification.onDone.Rejected");
});
