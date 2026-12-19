import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";
import { Cancelled, Completed, CreatingAccount, onboarding } from "../src/examples/onboarding.ts";
import { toMermaid } from "../src/visualizer/sketch.ts";

it.effect("onboarding creates the account after verification", () =>
  Effect.gen(function* () {
    const email = "alice@example.com";
    for (const actor of [Core.createActor(onboarding), yield* Adapter.createActor(onboarding)]) {
      yield* actor.send.START();
      assert.deepEqual(
        yield* actor.send.VERIFY(email),
        new Core.Accepted({ state: new CreatingAccount({ email }) }),
      );
      assert.deepEqual(
        yield* actor.send.ACCOUNT_CREATED(),
        new Core.Accepted({ state: new Completed({ email }) }),
      );
    }
  }),
);

it.effect("rejection ends onboarding with the reason from verification", () =>
  Effect.gen(function* () {
    const reason = "Invalid signature";
    const actor = yield* Adapter.createActor(onboarding);
    yield* actor.send.START();
    assert.deepEqual(
      yield* actor.send.REJECT(reason),
      new Core.Accepted({ state: new Cancelled({ reason }) }),
    );
  }),
);

it("shows both verification outcomes in the parent chart", () => {
  const graph = toMermaid(onboarding);
  assert.include(graph, "VERIFY");
  assert.include(graph, "REJECT");
});
