import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";
import {
  Browser,
  Collections,
  Incomplete,
  Researched,
  withCollections,
  withWeb,
} from "../src/examples/interchangeable-search.ts";

const topic = "statecharts";
const ask = (titles: readonly string[], isOffline: boolean) =>
  Effect.forEach([withCollections, withWeb], (question) =>
    Effect.gen(function* () {
      const actor = yield* Adapter.createActor(question);
      yield* actor.send.ASK({ topic });
      return yield* actor.states.pipe(Core.waitFor(Researched, Incomplete));
    }),
  ).pipe(
    Effect.provideService(Collections, {
      findTitles: () => (isOffline ? Effect.fail("offline") : Effect.succeed(titles)),
    }),
    Effect.provideService(Browser, {
      readPage: ({ number }) =>
        isOffline
          ? Effect.fail("offline")
          : Effect.succeed({ title: titles[number - 1]!, isLast: number === titles.length }),
    }),
  );

it.effect("a question gets the same result from either search", () =>
  Effect.gen(function* () {
    const titles = ["Harel", "SCXML", "XState"];
    const found = new Researched({ topic, sources: titles });
    assert.deepEqual(yield* ask(titles, false), [found, found]);
    const failed = new Incomplete({ topic, sources: [], reason: "offline" });
    assert.deepEqual(yield* ask(titles, true), [failed, failed]);
  }),
);
