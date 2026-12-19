import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const corpus = [
  "statechart",
  "state machine",
  "stately inspector",
  "actor model",
  "always transition",
  "parallel states",
  "delayed transition",
  "guarded transition",
  "spawned actor",
  "invoked actor",
  "error handling",
  "persistence",
];
class Empty extends Core.State<Empty>()("empty", { query: Schema.String }) {}
class Debouncing extends Core.State<Debouncing>()("debouncing", { query: Schema.String }) {}
class Searching extends Core.State<Searching>()("searching", { query: Schema.String }) {}
export class Results extends Core.State<Results>()("results", {
  query: Schema.String,
  results: Schema.NonEmptyArray(Schema.String),
  highlighted: Schema.Number,
}) {}
class NoResults extends Core.State<NoResults>()("noResults", { query: Schema.String }) {}
class SearchError extends Core.State<SearchError>()("error", {
  query: Schema.String,
  errorMessage: Schema.String,
}) {}
class Chosen extends Core.State<Chosen>()("chosen", {
  query: Schema.String,
  selected: Schema.String,
}) {}

class SearchState extends Core.State<SearchState>()(
  "SearchState",
  {},
  {
    states: [Empty, Debouncing, Searching, Results, NoResults, SearchError, Chosen],
    initial: Empty,
  },
) {}

class Debounce extends Core.Program<Debounce>()("Debounce", {}) {}

class SearchCorpus extends Core.Program<SearchCorpus>()("SearchCorpus", {
  input: Searching,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("FOUND", { payload: { matches: Schema.Array(Schema.String) } }),
  ),
}) {}

class Search extends Core.Actor<Search>()("Search", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("QUERY_CHANGED", { payload: { query: Schema.String } }),
    Core.Message.make("DISMISS"),
    Core.Message.make("HIGHLIGHT_NEXT"),
    Core.Message.make("HIGHLIGHT_PREV"),
    Core.Message.make("CHOOSE"),
  ),
}) {}

const chart = Search.statechart({
  state: SearchState,
  transitions: [
    Core.transition({ from: Empty, tag: "QUERY_CHANGED", to: Empty }),
    Core.transition({ from: Empty, tag: "QUERY_CHANGED", to: Debouncing, triggers: Debounce }),
    Core.transition({ from: Debouncing, tag: "QUERY_CHANGED", to: Empty }),
    Core.transition({ from: Debouncing, tag: "QUERY_CHANGED", to: Debouncing, triggers: Debounce }),
    Core.transition({ from: Searching, tag: "QUERY_CHANGED", to: Empty }),
    Core.transition({ from: Searching, tag: "QUERY_CHANGED", to: Debouncing, triggers: Debounce }),
    Core.transition({ from: Results, tag: "QUERY_CHANGED", to: Empty }),
    Core.transition({ from: Results, tag: "QUERY_CHANGED", to: Debouncing, triggers: Debounce }),
    Core.transition({ from: NoResults, tag: "QUERY_CHANGED", to: Empty }),
    Core.transition({ from: NoResults, tag: "QUERY_CHANGED", to: Debouncing, triggers: Debounce }),
    Core.transition({ from: SearchError, tag: "QUERY_CHANGED", to: Empty }),
    Core.transition({
      from: SearchError,
      tag: "QUERY_CHANGED",
      to: Debouncing,
      triggers: Debounce,
    }),
    Core.transition({ from: Chosen, tag: "QUERY_CHANGED", to: Empty }),
    Core.transition({ from: Chosen, tag: "QUERY_CHANGED", to: Debouncing, triggers: Debounce }),
    Core.transition({
      from: Debouncing,
      when: Debounce.Ended,
      to: Searching,
      triggers: SearchCorpus,
    }),
    Core.transition({ from: Debouncing, when: Debounce.Stopped, to: SearchError }),
    Core.transition({ from: Searching, tag: "FOUND", to: [Results, NoResults] }),
    Core.transition({ from: Searching, when: SearchCorpus.Stopped, to: SearchError }),
    Core.transition({ from: Empty, tag: "DISMISS", to: Empty }),
    Core.transition({ from: Debouncing, tag: "DISMISS", to: Empty }),
    Core.transition({ from: Searching, tag: "DISMISS", to: Empty }),
    Core.transition({ from: Results, tag: "DISMISS", to: Empty }),
    Core.transition({ from: NoResults, tag: "DISMISS", to: Empty }),
    Core.transition({ from: SearchError, tag: "DISMISS", to: Empty }),
    Core.transition({ from: Chosen, tag: "DISMISS", to: Empty }),
    Core.transition({ from: Results, tag: "HIGHLIGHT_NEXT", to: Results }),
    Core.transition({ from: Results, tag: "HIGHLIGHT_PREV", to: Results }),
    Core.transition({ from: Results, tag: "CHOOSE", to: Chosen }),
  ],
});

export const initial = new Empty({ query: "" });
export const machine = chart.implement({
  reducers: {
    QUERY_CHANGED: ({ payload }) =>
      payload.query.trim() ? new Debouncing(payload) : new Empty(payload),
    Debounce: {
      Ended: ({ state }) => new Searching({ query: state.query }),
      Stopped: ({ state, payload }) =>
        new SearchError({
          query: state.query,
          errorMessage: payload._tag === "Failed" ? payload.error : payload._tag,
        }),
    },
    FOUND: ({ state: { query }, payload }) => {
      const [first, ...rest] = payload.matches;
      return first === undefined
        ? new NoResults({ query })
        : new Results({ query, results: [first, ...rest], highlighted: 0 });
    },
    SearchCorpus: {
      Stopped: ({ state, payload }) =>
        new SearchError({
          query: state.query,
          errorMessage: payload._tag === "Failed" ? payload.error : payload._tag,
        }),
    },
    DISMISS: ({ state }) => new Empty({ query: state.query }),
    HIGHLIGHT_NEXT: ({ state }) =>
      new Results({ ...state, highlighted: (state.highlighted + 1) % state.results.length }),
    HIGHLIGHT_PREV: ({ state }) =>
      new Results({
        ...state,
        highlighted: (state.highlighted + state.results.length - 1) % state.results.length,
      }),
    CHOOSE: ({ state }) => {
      const selected = state.results[state.highlighted] ?? state.results[0];
      return new Chosen({ query: selected, selected });
    },
  },
  programs: {
    Debounce: () => Effect.sleep(300),
    SearchCorpus: ({ input: { query }, emit }) =>
      Effect.gen(function* () {
        yield* Effect.sleep(600);
        if (query.includes("err")) return yield* Effect.fail('Search failed for "' + query + '"');
        yield* emit.FOUND({ matches: corpus.filter((s) => s.includes(query.toLowerCase())) });
      }),
  },
});
