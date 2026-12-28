import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { makeTurns } from "../src/browser/Turns.ts";

/** When each page opened, in seconds, for browsers that all ask for it at once. */
const openAll = Effect.fnUntraced(function* (
  pauses: Readonly<Record<string, number>>,
  pages: ReadonlyArray<readonly [browser: string, address: string]>,
) {
  const turns = yield* makeTurns;
  for (const [browser, seconds] of Object.entries(pauses)) yield* turns.setPause(browser, seconds);
  const opened = yield* Effect.forEach(
    pages,
    ([browser, address]) =>
      Effect.andThen(
        turns.wait(browser, address),
        Effect.map(Clock.currentTimeMillis, (now) => now / 1000),
      ),
    { concurrency: "unbounded" },
  ).pipe(Effect.forkChild);
  yield* TestClock.adjust("1 minute");
  return yield* Fiber.join(opened);
});

it.effect("all browsers share the pause between two pages of a website", () =>
  Effect.gen(function* () {
    const opened = yield* openAll({ one: 8, other: 8 }, [
      ["one", "https://shop.example/a"],
      ["other", "https://www.shop.example/b"],
      ["one", "https://shop.example/c"],
    ]);
    assert.deepEqual(opened, [0, 8, 16]);
  }),
);

it.effect("another website doesn't have to wait", () =>
  Effect.gen(function* () {
    const opened = yield* openAll({ one: 8 }, [
      ["one", "https://shop.example/a"],
      ["one", "https://news.example/"],
    ]);
    assert.deepEqual(opened, [0, 0]);
  }),
);

it.effect("the longest pause that a browser on the website keeps counts for all", () =>
  Effect.gen(function* () {
    const opened = yield* openAll({ careful: 5 }, [
      ["careful", "https://shop.example/a"],
      ["hasty", "https://shop.example/b"],
    ]);
    assert.deepEqual(opened, [0, 5]);
  }),
);
