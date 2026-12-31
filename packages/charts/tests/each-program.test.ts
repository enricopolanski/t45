import { assert, it } from "@effect/vitest";
import type { Each } from "@t45/contracts/models/Blueprint";
import * as Core from "@t45/execution-engine/core";
import { makeHost } from "@t45/execution-engine/host";
import { makeMemoryStorage } from "@t45/execution-engine/memory";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeEachProgram, TRY_ENTRY } from "../src/each-program.ts";
import { makeUserProgram } from "../src/user-program.ts";

/** Whoever tests answers for the statechart that looks at one page. */
const entry = {
  input: Schema.Struct({ page: Schema.String, wanted: Schema.String }),
  outgoing: Core.MessageGroup.make(
    Core.Message.make("FITS", { payload: { title: Schema.String } }),
    Core.Message.make("DOES_NOT_FIT"),
    Core.Message.make("NOT_OPENED"),
  ),
};
const each: Each = {
  of: "pages",
  as: "page",
  atMost: 3,
  until: ["FITS"],
  unsure: ["NOT_OPENED"],
  none: "NONE_FITS",
  someUnsure: "SOME_NOT_OPENED",
};
class FindPage extends Core.Program<FindPage>()("FindPage", {
  input: Schema.Struct({ pages: Schema.Array(Schema.String), wanted: Schema.String }),
  outgoing: Core.MessageGroup.make(
    Core.Message.make("FITS", { payload: { title: Schema.String } }),
    Core.Message.make("NONE_FITS"),
    Core.Message.make("SOME_NOT_OPENED"),
  ),
}) {}

class Idle extends Core.State<Idle>()("Idle", {}) {}
class Finding extends Core.State<Finding>()("Finding", {
  pages: Schema.Array(Schema.String),
  wanted: Schema.String,
}) {}
class Found extends Core.State<Found>()("Found", { title: Schema.String }) {}
class NothingFits extends Core.State<NothingFits>()("NothingFits", {}) {}
class Unclear extends Core.State<Unclear>()("Unclear", {}) {}
class Broken extends Core.State<Broken>()("Broken", {}) {}
class SearchState extends Core.State<SearchState>()(
  "SearchState",
  {},
  { states: [Idle, Finding, Found, NothingFits, Unclear, Broken], initial: Idle },
) {}
class Search extends Core.Actor<Search>()("Search", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("FIND", { payload: { pages: Schema.Array(Schema.String) } }),
  ),
}) {}
const search = Search.statechart({
  state: SearchState,
  transitions: [
    Core.transition({ from: Idle, tag: "FIND", to: Finding, triggers: FindPage }),
    Core.transition({ from: Finding, tag: "FITS", to: Found }),
    Core.transition({ from: Finding, tag: "NONE_FITS", to: NothingFits }),
    Core.transition({ from: Finding, tag: "SOME_NOT_OPENED", to: Unclear }),
    Core.transition({ from: Finding, when: FindPage.Stopped, to: Broken }),
  ],
}).implement({
  reducers: {
    FIND: ({ payload: { pages } }) => new Finding({ pages, wanted: "a red one" }),
    FITS: ({ payload }) => new Found(payload),
    NONE_FITS: () => new NothingFits(),
    SOME_NOT_OPENED: () => new Unclear(),
    FindPage: { Stopped: () => new Broken() },
  },
  programs: {
    FindPage: makeEachProgram("FindPage", FindPage.definition, each, entry, ({ name, contract }) =>
      makeUserProgram(name, contract),
    ) as never,
  },
});

/** Runs the search over the pages, with these answers for one after the other. */
const run = Effect.fnUntraced(function* (
  pages: readonly string[],
  answers: readonly (readonly [string, Schema.Json])[],
) {
  const host = yield* makeHost({
    storage: makeMemoryStorage(),
    resolve: () => Effect.succeed(search),
    programs: () =>
      Effect.succeed({
        start: () => Effect.void,
        send: () => Effect.void,
        stop: () => Effect.void,
      }),
  });
  const command = { id: "1", version: "1" };
  yield* host.start({ id: "search", chart: "Search", version: "1" });
  yield* host.send({ ...command, actor: "search", tag: "FIND", payload: { pages } });
  const finder = (yield* host.saved("search"))!.runs[0]?.id;
  const tried: Schema.Json[] = [];
  for (const [tag, payload] of answers) {
    const { runs, state } = (yield* host.saved(finder!))!;
    tried.push((state as { page: string }).page);
    assert.equal(runs[0]!.program, TRY_ENTRY);
    yield* host.sendToProgram({ ...command, actor: runs[0]!.id, tag, payload });
  }
  return { tried, state: (yield* host.saved("search"))!.state };
});

it.effect("it stops at the first entry that fits, with what that brought", () =>
  Effect.gen(function* () {
    const { tried, state } = yield* run(
      ["a", "b", "c"],
      [
        ["DOES_NOT_FIT", null],
        ["FITS", { title: "B" }],
      ],
    );
    assert.deepEqual(tried, ["a", "b"]);
    assert.deepEqual(state, { _tag: "Found", title: "B" });
  }),
);

it.effect("it tries no more entries than it may, and then says that none fits", () =>
  Effect.gen(function* () {
    const { tried, state } = yield* run(
      ["a", "b", "c", "d"],
      [
        ["DOES_NOT_FIT", null],
        ["DOES_NOT_FIT", null],
        ["DOES_NOT_FIT", null],
      ],
    );
    assert.deepEqual(tried, ["a", "b", "c"]);
    assert.deepEqual(state, { _tag: "NothingFits" });
  }),
);

it.effect("an entry that was left open makes the difference to none that fits", () =>
  Effect.gen(function* () {
    const { state } = yield* run(
      ["a", "b"],
      [
        ["NOT_OPENED", null],
        ["DOES_NOT_FIT", null],
      ],
    );
    assert.deepEqual(state, { _tag: "Unclear" });
  }),
);

it.effect("without entries, none fits", () =>
  Effect.gen(function* () {
    assert.deepEqual((yield* run([], [])).state, { _tag: "NothingFits" });
  }),
);
