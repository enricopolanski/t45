import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import * as Core from "../src/core.ts";
import { makeMemoryStorage } from "../src/memory.ts";
import { versionOf } from "../src/saved.ts";
import { Checked, Checking, document, startServer } from "./host.testkit.ts";

class Counting extends Core.State<Counting>()("Counting", { count: Schema.Number }) {}
const makeCounter = (by: number) =>
  Core.Actor()("Counter", {
    incoming: Core.MessageGroup.make(Core.Message.make("INCREMENT")),
  })
    .statechart({
      state: Counting,
      transitions: [Core.transition({ from: Counting, tag: "INCREMENT", to: Counting })],
    })
    .implement({
      reducers: { INCREMENT: ({ state }) => new Counting({ count: state.count + by }) },
    });
const v1 = versionOf("A", "v1");
const v2 = versionOf("A", "v2");
const counters = new Map([
  [v1, makeCounter(1)],
  [v2, makeCounter(10)],
]);
const resolve = (_: string, version: string) => counters.get(version);
const state = (version: string, count = 0) => ({ version, value: new Counting({ count }) });
const increment = { tag: "INCREMENT", payload: null };

it.effect("a message from another version is refused, even if its name and data fit", () =>
  Effect.gen(function* () {
    const { host } = yield* startServer({ storage: makeMemoryStorage(), resolve });
    yield* host.start({ id: "counter", chart: "Counter", version: v1, state: state(v1) });
    assert.deepEqual(
      yield* host.send({ ...increment, actor: "counter", id: "1", version: v1 }),
      new Core.Accepted({ state: new Counting({ count: 1 }) }),
    );
    assert.deepEqual(
      yield* host.send({ ...increment, actor: "counter", id: "2", version: versionOf("A", "v0") }),
      new Core.Refused({ reason: 'The message is from version "A/v0", not "A/v1".' }),
    );
    assert.deepEqual(yield* host.state("counter"), new Counting({ count: 1 }));
  }),
);

it.effect(
  "an actor starts from a state of its own version, if this build runs it, and no other",
  () =>
    Effect.gen(function* () {
      const { host } = yield* startServer({ storage: makeMemoryStorage(), resolve });
      yield* host.start({ id: "again", chart: "Counter", version: v1, state: state(v1, 7) });
      assert.deepEqual(yield* host.state("again"), new Counting({ count: 7 }));

      const gone = versionOf("0", "v1");
      for (const [version, from, reason] of [
        [gone, gone, 'No "Counter" at "0/v1".'],
        // Its data fits, but v2 counts in tens.
        [v2, v1, 'The state is from version "A/v1", not "A/v2".'],
      ] as const) {
        const exit = yield* Effect.exit(
          host.start({ id: "old", chart: "Counter", version, state: state(from, 7) }),
        );
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) assert.equal((Cause.squash(exit.cause) as Error).message, reason);
        assert.isUndefined(yield* host.saved("old"));
      }
    }),
);

it.effect(
  "after a change in T45, an actor finishes on its version and a new one starts on the next",
  () =>
    Effect.gen(function* () {
      const storage = makeMemoryStorage();
      const before = yield* startServer({ storage, resolve });
      yield* before.host.start({ id: "old", chart: "Counter", version: v1, state: state(v1) });
      yield* before.host.start({ id: "new", chart: "Counter", version: v2, state: state(v2) });

      // A restart without a deploy stops neither of them.
      const { host } = yield* startServer({ storage, resolve });
      yield* host.resume("A");
      yield* host.send({ ...increment, actor: "old", id: "1", version: v1 });
      yield* host.send({ ...increment, actor: "new", id: "1", version: v2 });
      assert.deepEqual(yield* host.state("old"), new Counting({ count: 1 }));
      assert.deepEqual(yield* host.state("new"), new Counting({ count: 10 }));
    }),
);

it.effect(
  "a change in T45 leaves an actor's running program alone, and it finishes the actor",
  () =>
    Effect.gen(function* () {
      const { host, work, say, stop } = yield* startServer({
        storage: makeMemoryStorage(),
        resolve: (_, version) => (version === v1 || version === v2 ? document : undefined),
      });
      const check = (actor: string, version: string) =>
        Effect.andThen(
          host.start({ id: actor, chart: "Document", version }),
          host.send({ actor, id: "1", version, tag: "CHECK", payload: null }),
        );
      yield* check("old", v1);
      yield* check("new", v2);
      assert.deepEqual(
        work.map(({ type }) => type),
        ["start", "start"],
      );
      const { run } = work[0]!;
      yield* say(run, "DEAD_LINK", "/gone", { version: v1 });
      yield* stop(run, "CheckLinks.Ended", v1);
      assert.deepEqual(yield* host.state("old"), new Checked({ dead: ["/gone"], why: "Ended" }));
      assert.deepEqual(yield* host.state("new"), new Checking({ dead: [] }));
      assert.lengthOf(work, 2);
    }),
);
