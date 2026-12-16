import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { name: Schema.String, attempts: Schema.Number };
export class Records extends Context.Service<
  Records,
  { store: (name: string) => Effect.Effect<string, string> }
>()("@t45/execution-engine/examples/xstate-examples/retry-policy/Records") {}
class Starting extends Core.State<Starting>()("starting", { name: Schema.String }) {}
class Attempting extends Core.State<Attempting>()("attempting", fields) {}
export class BackingOff extends Core.State<BackingOff>()("backingOff", {
  ...fields,
  error: Schema.String,
}) {}
export class Stored extends Core.State<Stored>()("stored", {
  attempts: Schema.Number,
  recordId: Schema.String,
}) {}
class Exhausted extends Core.State<Exhausted>()("exhausted", {
  attempts: Schema.Number,
  error: Schema.String,
}) {}
export class GaveUp extends Core.State<GaveUp>()("gaveUp", {
  attempts: Schema.Number,
  error: Schema.String,
}) {}

class RetryPolicyState extends Core.State<RetryPolicyState>()(
  "RetryPolicyState",
  {},
  { states: [Starting, Attempting, BackingOff, Stored, Exhausted, GaveUp], initial: Starting },
) {}

class Store extends Core.Program<Store>()("Store", {
  input: Attempting,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("stored", { payload: { recordId: Schema.String } }),
    Core.Message.make("failure", { payload: { error: Schema.String } }),
  ),
}) {}

class Backoff extends Core.Program<Backoff>()("Backoff", {
  input: Schema.Union([BackingOff, Exhausted]),
  outgoing: Core.MessageGroup.make(Core.Message.make("retry"), Core.Message.make("giveUp")),
}) {}

class RetryPolicy extends Core.Program<RetryPolicy>()("RetryPolicy", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("giveUp"),
    Core.Message.make("retry"),
    Core.Message.make("stored", { payload: { recordId: Schema.String } }),
    Core.Message.make("failure", { payload: { error: Schema.String } }),
  ),
  onDone: [Stored, GaveUp],
}) {}

const chart = RetryPolicy.statechart({
  state: RetryPolicyState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Attempting, triggers: Store }),
    Core.transition({ from: Attempting, tag: "stored", to: Stored }),
    Core.transition({
      from: Attempting,
      tag: "failure",
      to: [BackingOff, Exhausted],
      triggers: Backoff,
    }),
    Core.transition({ from: BackingOff, tag: "retry", to: Attempting, triggers: Store }),
    Core.transition({ from: Exhausted, tag: "giveUp", to: GaveUp }),
  ],
});

export const initial = new Starting({ name: "Demo" });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Attempting({ name: state.name, attempts: 0 }),
    stored: ({ state, payload }) => new Stored({ attempts: state.attempts, ...payload }),
    failure: ({ state, payload }) => {
      const attempts = state.attempts + 1;
      return attempts >= 5
        ? new Exhausted({ attempts, ...payload })
        : new BackingOff({ name: state.name, attempts, ...payload });
    },
    giveUp: ({ state }) => new GaveUp({ attempts: state.attempts, error: state.error }),
    retry: ({ state }) => new Attempting({ name: state.name, attempts: state.attempts }),
  },
  programs: {
    Store: ({ input, emit }) =>
      Records.use((api) => api.store(input.name)).pipe(
        Effect.matchEffect({
          onSuccess: (recordId) => emit.stored({ recordId }),
          onFailure: (error) => emit.failure({ error }),
        }),
      ),
    Backoff: ({ input, emit }) =>
      input._tag === "exhausted"
        ? emit.giveUp()
        : Effect.andThen(Effect.sleep(100 * 2 ** input.attempts), emit.retry()),
  },
});
