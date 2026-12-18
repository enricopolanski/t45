import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const Item = Schema.Struct({ id: Schema.String, title: Schema.String });
const fields = { items: Schema.Array(Item), page: Schema.Number };
export class Pages extends Core.Capability<
  Pages,
  {
    load: (
      page: number,
    ) => Effect.Effect<{ items: readonly (typeof Item.Type)[]; hasMore: boolean }, string>;
  }
>()("@t45/execution-engine/examples/xstate-examples/feed/Pages", { needs: [] }) {}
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
  outgoing: Core.MessageGroup.make(
    Core.Message.make("LOADED", { payload: { items: fields.items, hasMore: Schema.Boolean } }),
  ),
}) {}

const loadPage = FetchPage.implement({
  capabilities: [Pages],
  run: ({ input, emit }) =>
    Effect.flatMap(
      Pages.use((api) => api.load(input.page)),
      emit.LOADED,
    ),
});

class Feed extends Core.Actor<Feed>()("Feed", {
  incoming: Core.MessageGroup.make(Core.Message.make("LOAD_MORE"), Core.Message.make("RETRY")),
}) {}

const chart = Feed.statechart({
  state: FeedState,
  transitions: [
    Core.transition({ from: Idle, tag: "LOAD_MORE", to: LoadingPage, triggers: FetchPage }),
    Core.transition({ from: LoadingPage, tag: "LOADED", to: [Idle, End] }),
    Core.transition({ from: LoadingPage, when: FetchPage.Stopped, to: ErrorPage }),
    Core.transition({ from: ErrorPage, tag: "RETRY", to: LoadingPage, triggers: FetchPage }),
  ],
});

export const initial = new Idle({ items: [], page: 1 });
export const machine = chart.implement({
  reducers: {
    LOAD_MORE: ({ state }) => new LoadingPage({ items: state.items, page: state.page }),
    LOADED: ({ state, payload }) => {
      const next = { page: state.page + 1, items: state.items.concat(payload.items) };
      return payload.hasMore ? new Idle(next) : new End(next);
    },
    RETRY: ({ state }) => new LoadingPage({ items: state.items, page: state.page }),
    FetchPage: {
      Stopped: ({ state, payload }) =>
        new ErrorPage({
          items: state.items,
          page: state.page,
          errorMessage: payload._tag === "Failed" ? payload.error : payload._tag,
        }),
    },
  },
  programs: { FetchPage: loadPage },
});
