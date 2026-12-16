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

class Debounce extends Core.Program<Debounce>()("Debounce", {
  input: Schema.Union([Empty, Debouncing]),
  outgoing: Core.MessageGroup.make(Core.Message.make("SEARCH")),
}) {}

class SearchCorpus extends Core.Program<SearchCorpus>()("SearchCorpus", {
  input: Searching,
  onDone: [Results, NoResults],
  onError: Schema.String,
}) {}

const search = Core.invoke(SearchCorpus, {
  onDone: { results: Results, noResults: NoResults },
  onError: SearchError,
});

class Search extends Core.Program<Search>()("Search", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("QUERY_CHANGED", { payload: { query: Schema.String } }),
    Core.Message.make("SEARCH"),
    Core.Message.make("DISMISS"),
    Core.Message.make("HIGHLIGHT_NEXT"),
    Core.Message.make("HIGHLIGHT_PREV"),
    Core.Message.make("CHOOSE"),
  ),
}) {}

const chart = Search.statechart({
  state: SearchState,
  transitions: [
    Core.transition({
      from: Empty,
      tag: "QUERY_CHANGED",
      to: [Empty, Debouncing],
      triggers: Debounce,
    }),
    Core.transition({
      from: Debouncing,
      tag: "QUERY_CHANGED",
      to: [Empty, Debouncing],
      triggers: Debounce,
    }),
    Core.transition({
      from: Searching,
      tag: "QUERY_CHANGED",
      to: [Empty, Debouncing],
      triggers: Debounce,
    }),
    Core.transition({
      from: Results,
      tag: "QUERY_CHANGED",
      to: [Empty, Debouncing],
      triggers: Debounce,
    }),
    Core.transition({
      from: NoResults,
      tag: "QUERY_CHANGED",
      to: [Empty, Debouncing],
      triggers: Debounce,
    }),
    Core.transition({
      from: SearchError,
      tag: "QUERY_CHANGED",
      to: [Empty, Debouncing],
      triggers: Debounce,
    }),
    Core.transition({
      from: Chosen,
      tag: "QUERY_CHANGED",
      to: [Empty, Debouncing],
      triggers: Debounce,
    }),
    Core.transition({ from: Debouncing, tag: "SEARCH", to: Searching, triggers: search }),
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
    SEARCH: ({ state }) => new Searching({ query: state.query }),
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
    SearchCorpus: {
      onDone: { results: ({ payload }) => payload, noResults: ({ payload }) => payload },
      onError: ({ state, payload }) =>
        new SearchError({ query: state.query, errorMessage: payload }),
    },
  },
  programs: {
    Debounce: ({ input, emit }) =>
      input._tag === "empty" ? Effect.void : Effect.andThen(Effect.sleep(300), emit.SEARCH()),
    SearchCorpus: ({ input: { query } }) =>
      Effect.gen(function* () {
        yield* Effect.sleep(600);
        if (query.includes("err")) return yield* Effect.fail('Search failed for "' + query + '"');
        const [first, ...rest] = corpus.filter((s) => s.includes(query.toLowerCase()));
        return first === undefined
          ? new NoResults({ query })
          : new Results({ query, results: [first, ...rest], highlighted: 0 });
      }),
  },
});
