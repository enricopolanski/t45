import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

export class Greetings extends Context.Service<
  Greetings,
  { get: (name: string) => Effect.Effect<string, string> }
>()("@t45/execution-engine/examples/xstate-examples/fetch/Greetings") {}
class Idle extends Core.State<Idle>()("idle", { name: Schema.String }) {}
class Loading extends Core.State<Loading>()("loading", { name: Schema.String }) {}
export class Failure extends Core.State<Failure>()("failure", { name: Schema.String }) {}
export class Success extends Core.State<Success>()("success", {
  name: Schema.String,
  data: Schema.Struct({ greeting: Schema.String }),
}) {}

class FetchState extends Core.State<FetchState>()(
  "FetchState",
  {},
  { states: [Idle, Loading, Failure, Success], initial: Idle },
) {}

class FetchGreeting extends Core.Program<FetchGreeting>()("FetchGreeting", {
  input: Loading,
  onDone: [Success],
  onError: Schema.String,
}) {}

const fetchGreeting = Core.invoke(FetchGreeting, {
  onDone: { success: Success },
  onError: Failure,
});

class Fetch extends Core.Program<Fetch>()("Fetch", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("FETCH"),
    Core.Message.make("RETRY"),
    Core.Message.make("retryDelay"),
  ),
}) {}

const chart = Fetch.statechart({
  state: FetchState,
  transitions: [
    Core.transition({ from: Idle, tag: "FETCH", to: Loading, triggers: fetchGreeting }),
    Core.transition({ from: Failure, tag: "RETRY", to: Loading, triggers: fetchGreeting }),
    Core.transition({
      from: Failure,
      tag: "retryDelay",
      to: Loading,
      after: 1000,
      triggers: fetchGreeting,
    }),
  ],
});

export const initial = new Idle({ name: "World" });
export const machine = chart.implement({
  reducers: {
    FETCH: ({ state }) => new Loading({ name: state.name }),
    retryDelay: ({ state }) => new Loading({ name: state.name }),
    RETRY: ({ state }) => new Loading({ name: state.name }),
    FetchGreeting: {
      onDone: { success: ({ payload }) => payload },
      onError: ({ state }) => new Failure({ name: state.name }),
    },
  },
  programs: {
    FetchGreeting: ({ input }) =>
      Greetings.use((api) => api.get(input.name)).pipe(
        Effect.map((greeting) => new Success({ name: input.name, data: { greeting } })),
      ),
  },
});
