import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

export class Greetings extends Core.Capability<Greetings>()(
  "@t45/execution-engine/examples/xstate-examples/fetch/Greetings",
  {
    needs: [],
    tools: { get: { input: Schema.String, output: Schema.String, error: Schema.String } },
  },
) {}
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
  outgoing: Core.MessageGroup.make(
    Core.Message.make("FETCHED", { payload: { greeting: Schema.String } }),
  ),
}) {}

const fetchGreeting = FetchGreeting.implement({
  capabilities: [Greetings],
  run: ({ input, emit }) =>
    Effect.flatMap(
      Greetings.use((api) => api.get(input.name)),
      (greeting) => emit.FETCHED({ greeting }),
    ),
});

class Fetch extends Core.Actor<Fetch>()("Fetch", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("FETCH"),
    Core.Message.make("RETRY"),
    Core.Message.make("retryDelay"),
  ),
}) {}

const chart = Fetch.statechart({
  state: FetchState,
  transitions: [
    Core.transition({ from: Idle, tag: "FETCH", to: Loading, triggers: FetchGreeting }),
    Core.transition({ from: Loading, tag: "FETCHED", to: Success }),
    Core.transition({ from: Loading, when: FetchGreeting.Stopped, to: Failure }),
    Core.transition({ from: Failure, tag: "RETRY", to: Loading, triggers: FetchGreeting }),
    Core.transition({
      from: Failure,
      tag: "retryDelay",
      to: Loading,
      after: 1000,
      triggers: FetchGreeting,
    }),
  ],
});

export const initial = new Idle({ name: "World" });
export const machine = chart.implement({
  reducers: {
    FETCH: ({ state }) => new Loading({ name: state.name }),
    FETCHED: ({ state, payload }) => new Success({ name: state.name, data: payload }),
    retryDelay: ({ state }) => new Loading({ name: state.name }),
    RETRY: ({ state }) => new Loading({ name: state.name }),
    FetchGreeting: { Stopped: ({ state }) => new Failure({ name: state.name }) },
  },
  programs: { FetchGreeting: fetchGreeting },
});
