import { assert, it } from "@effect/vitest";
import * as Core from "@t45/execution-engine/core";
import {
  Browser,
  Collections,
  collectionSearch,
  Incomplete,
  readPage,
  Researched,
  withCollections,
  withWeb,
} from "@t45/execution-engine/examples/interchangeable-search";
import { Effect } from "effect";

import { implementationOf } from "../src/programs/Capabilities.ts";
import { makePrograms } from "../src/programs/Runner.ts";
import { workerdPlace } from "../src/programs/WorkerdPlace.ts";
import { bundle, watch } from "./runs.testkit.ts";
import { startServer } from "./servers.testkit.ts";

const titles = ["Harel", "SCXML", "XState"];
const topic = "statecharts";

/** Asks both questions, and tells what each heard and which places its programs' code ran in. */
const ask = Effect.fnUntraced(function* (isOffline: boolean) {
  const light = watch(workerdPlace);
  const heavy = watch({ ...workerdPlace, offer: ["browser"] });
  const runner = yield* makePrograms({
    places: [light.place, heavy.place],
    implementations: [
      implementationOf(Collections, () =>
        Effect.succeed({
          findTitles: () => (isOffline ? Effect.fail("offline") : Effect.succeed(titles)),
        }),
      ),
      implementationOf(Browser, () =>
        Effect.succeed({
          readPage: ({ number }) =>
            isOffline
              ? Effect.fail("offline")
              : Effect.succeed({ title: titles[number - 1]!, isLast: number === titles.length }),
        }),
      ),
    ],
  });
  const codes = new Map<unknown, string>([
    [collectionSearch, yield* bundle("search-collections")],
    [readPage, yield* bundle("read-page")],
  ]);
  return yield* Effect.forEach([withCollections, withWeb], (chart) =>
    Effect.gen(function* () {
      const { host, start, send } = yield* startServer({ chart, runner, codes });
      yield* start("q");
      yield* send("q", "ASK", { topic });
      const search = (yield* host.saved("q"))!.runs[0]!.id;
      const state = yield* host.states("q").pipe(Core.waitFor(Researched, Incomplete));
      return {
        state,
        heard: (yield* host.history("q")).map(({ tag, payload }) => ({ tag, payload })),
        /** The search, if it's a chart on the server. */
        chart: (yield* host.saved(search))?.chart,
        lightRuns: light.opened.splice(0),
        heavyRuns: heavy.opened.splice(0),
        search,
      };
    }),
  );
});

it.effect(
  "a question can't tell a search on the runner from a chart whose pages are read there",
  () =>
    Effect.gen(function* () {
      const [collections, web] = yield* ask(false);
      assert.deepEqual(collections!.state, new Researched({ topic, sources: titles }));
      assert.deepEqual(web!.state, collections!.state);
      assert.deepEqual(web!.heard, collections!.heard);
      assert.deepEqual(
        web!.heard.map(({ tag }) => tag),
        ["ASK", "SOURCE_FOUND", "SOURCE_FOUND", "SOURCE_FOUND", "Search.Ended"],
      );

      // All code ran on the runner. Only the chart stayed on the server.
      assert.equal(collections!.chart, undefined);
      assert.deepEqual(
        [collections!.lightRuns, collections!.heavyRuns],
        [[collections!.search], []],
      );
      assert.equal(web!.chart, "Search");
      assert.deepEqual([web!.lightRuns.length, web!.heavyRuns.length], [0, titles.length]);
      for (const run of web!.heavyRuns) assert.isTrue(run.startsWith(`${web!.search}/`));
    }),
);

it.effect("either way, the question hears why the search failed", () =>
  Effect.gen(function* () {
    const failed = new Incomplete({ topic, sources: [], reason: "offline" });
    assert.deepEqual(
      (yield* ask(true)).map(({ state }) => state),
      [failed, failed],
    );
  }),
);
