import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const Item = Schema.Struct({ id: Schema.String, title: Schema.String });
const fields = { items: Schema.Array(Item), page: Schema.Number };
export class Pages extends Context.Service<
  Pages,
  {
    load: (
      page: number,
    ) => Effect.Effect<{ items: readonly (typeof Item.Type)[]; hasMore: boolean }, string>;
  }
>()("@t45/execution-engine/examples/xstate-examples/feed/Pages") {}
export class Idle extends Core.State<Idle>()("idle", fields) {}
class LoadingPage extends Core.State<LoadingPage>()("loadingPage", fields) {}
export class ErrorPage extends Core.State<ErrorPage>()("error", {
  ...fields,
  errorMessage: Schema.String,
}) {}
export class End extends Core.State<End>()("end", fields) {}

class FeedState extends Core.State<FeedState>()(
  "FeedState",
  {},
  { states: [Idle, LoadingPage, ErrorPage, End], initial: Idle },
) {}

class FetchPage extends Core.Program<FetchPage>()("FetchPage", {
  input: LoadingPage,
  onDone: [Idle, End],
  onError: Schema.String,
}) {}

const fetchPage = Core.invoke(FetchPage, { onDone: { idle: Idle, end: End }, onError: ErrorPage });

class Feed extends Core.Program<Feed>()("Feed", {
  incoming: Core.MessageGroup.make(Core.Message.make("LOAD_MORE"), Core.Message.make("RETRY")),
  onDone: [End],
}) {}

const chart = Feed.statechart({
  state: FeedState,
  transitions: [
    Core.transition({ from: Idle, tag: "LOAD_MORE", to: LoadingPage, triggers: fetchPage }),
    Core.transition({ from: ErrorPage, tag: "RETRY", to: LoadingPage, triggers: fetchPage }),
  ],
});

export const initial = new Idle({ items: [], page: 1 });
export const machine = chart.implement({
  reducers: {
    LOAD_MORE: ({ state }) => new LoadingPage({ items: state.items, page: state.page }),
    RETRY: ({ state }) => new LoadingPage({ items: state.items, page: state.page }),
    FetchPage: {
      onDone: { idle: ({ payload }) => payload, end: ({ payload }) => payload },
      onError: ({ state, payload }) =>
        new ErrorPage({ items: state.items, page: state.page, errorMessage: payload }),
    },
  },
  programs: {
    FetchPage: ({ input }) =>
      Pages.use((api) => api.load(input.page)).pipe(
        Effect.map(({ items, hasMore }) => {
          const next = { page: input.page + 1, items: input.items.concat(items) };
          return hasMore ? new Idle(next) : new End(next);
        }),
      ),
  },
});
