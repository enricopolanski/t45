import { assert, it } from "@effect/vitest";
import { Effect, Stream } from "effect";

import * as Adapter from "../src/adapter.ts";
import { trafficLight } from "../src/examples/traffic-light.ts";

it.live("streams the initial red light and a full cycle on the real clock", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(trafficLight);
    const colors = yield* actor.changes.pipe(
      Stream.take(4),
      Stream.map((state) => state._tag),
      Stream.runCollect,
    );
    assert.deepEqual(colors, ["Red", "Green", "Yellow", "Red"]);
  }),
);
