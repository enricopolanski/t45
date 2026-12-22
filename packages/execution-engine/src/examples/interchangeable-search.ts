import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../core.ts";

/** What a question sees of a search. It can't tell the two implementations below apart. */
class Search extends Core.Program<Search>()("Search", {
  input: Schema.Struct({ topic: Schema.String }),
  outgoing: Core.MessageGroup.make(
    Core.Message.make("SOURCE_FOUND", { payload: { title: Schema.String } }),
  ),
}) {}

const sources = { topic: Schema.String, sources: Schema.Array(Schema.String) };
class Unasked extends Core.State<Unasked>()("Unasked", {}) {}
class Searching extends Core.State<Searching>()("Searching", sources) {}
export class Researched extends Core.State<Researched>()("Researched", sources) {}
export class Incomplete extends Core.State<Incomplete>()("Incomplete", {
  ...sources,
  reason: Schema.String,
}) {}
class QuestionState extends Core.State<QuestionState>()(
  "QuestionState",
  {},
  { states: [Unasked, Searching, Researched, Incomplete], initial: Unasked },
) {}

class Question extends Core.Actor<Question>()("Question", {
  incoming: Core.MessageGroup.make(Core.Message.make("ASK", { payload: { topic: Schema.String } })),
}) {}

const question = Question.statechart({
  state: QuestionState,
  transitions: [
    Core.transition({ from: Unasked, tag: "ASK", to: Searching, triggers: Search }),
    Core.transition({ from: Searching, tag: "SOURCE_FOUND", to: Searching }),
    Core.transition({ from: Searching, when: Search.Ended, to: Researched }),
    Core.transition({ from: Searching, when: Search.Stopped, to: Incomplete }),
  ],
});
const reducers = question.reducers({
  ASK: ({ payload: { topic } }) => new Searching({ topic, sources: [] }),
  SOURCE_FOUND: ({ state: { topic, sources }, payload }) =>
    new Searching({ topic, sources: [...sources, payload.title] }),
  Search: {
    Ended: ({ state: { topic, sources } }) => new Researched({ topic, sources }),
    Stopped: ({ state: { topic, sources }, payload }) =>
      new Incomplete({
        topic,
        sources,
        reason: payload._tag === "Failed" ? payload.error : payload._tag,
      }),
  },
});

export class Collections extends Core.Capability<Collections>()(
  "@t45/execution-engine/examples/interchangeable-search/Collections",
  {
    needs: [],
    tools: {
      findTitles: {
        input: Schema.String,
        output: Schema.Array(Schema.String),
        error: Schema.String,
      },
    },
  },
) {}

/** Code: it reads all titles at once. */
export const collectionSearch = Search.implement({
  capabilities: [Collections],
  run: ({ input, emit }) =>
    Effect.gen(function* () {
      const collections = yield* Collections;
      for (const title of yield* collections.findTitles(input.topic))
        yield* emit.SOURCE_FOUND({ title });
    }),
});

const request = Schema.Struct({ topic: Schema.String, number: Schema.Number });
const page = Schema.Struct({ title: Schema.String, isLast: Schema.Boolean });
export class Browser extends Core.Capability<Browser>()(
  "@t45/execution-engine/examples/interchangeable-search/Browser",
  {
    needs: ["browser"],
    tools: { readPage: { input: request, output: page, error: Schema.String } },
  },
) {}

class ReadPage extends Core.Program<ReadPage>()("ReadPage", {
  input: request,
  outgoing: Core.MessageGroup.make(Core.Message.make("PAGE_READ", { payload: page })),
}) {}
export const readPage = ReadPage.implement({
  capabilities: [Browser],
  run: ({ input, emit }) =>
    Effect.gen(function* () {
      const browser = yield* Browser;
      yield* emit.PAGE_READ(yield* browser.readPage(input));
    }),
});

class Opening extends Core.State<Opening>()("Opening", {}) {}
class Reading extends Core.State<Reading>()("Reading", {
  topic: Schema.String,
  number: Schema.Number,
  title: Schema.optionalKey(Schema.String),
}) {}
class ReadAll extends Core.State<ReadAll>()("ReadAll", { title: Schema.String }) {}
class WebSearchState extends Core.State<WebSearchState>()(
  "WebSearchState",
  {},
  { states: [Opening, Reading, ReadAll, Core.Failed], initial: Opening },
) {}

/** A chart: it goes from page to page, so people can see which one it's on. */
const webSearch = Search.statechart({
  state: WebSearchState,
  start: "OPEN",
  transitions: [
    Core.transition({ from: Opening, tag: "OPEN", to: Reading, triggers: ReadPage }),
    Core.transition({ from: Reading, tag: "PAGE_READ", to: Reading, triggers: ReadPage }),
    Core.transition({ from: Reading, tag: "PAGE_READ", to: ReadAll }),
    Core.transition({ from: Reading, when: ReadPage.Stopped, to: Core.Failed }),
  ],
}).implement({
  reducers: {
    OPEN: ({ payload: { topic } }) => new Reading({ topic, number: 1 }),
    PAGE_READ: ({ state: { topic, number }, payload: { title, isLast } }) =>
      isLast ? new ReadAll({ title }) : new Reading({ topic, number: number + 1, title }),
    ReadPage: {
      Stopped: ({ payload }) =>
        new Core.Failed({ error: payload._tag === "Failed" ? payload.error : payload._tag }),
    },
  },
  emit: (state) =>
    "title" in state && state.title !== undefined
      ? { tag: "SOURCE_FOUND", payload: { title: state.title } }
      : undefined,
  programs: { ReadPage: readPage },
});

export const withCollections = question.implement({
  reducers,
  programs: { Search: collectionSearch },
});
export const withWeb = question.implement({ reducers, programs: { Search: webSearch } });
