import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { name: Schema.String, attempts: Schema.Number };
export class Records extends Core.Capability<Records>()(
  "@t45/execution-engine/examples/xstate-examples/retry-policy/Records",
  {
    needs: [],
    tools: { store: { input: Schema.String, output: Schema.String, error: Schema.String } },
  },
) {}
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
export class GaveUp extends Core.State<GaveUp>()("gaveUp", {
  attempts: Schema.Number,
  error: Schema.String,
}) {}

class RetryPolicyState extends Core.State<RetryPolicyState>()(
  "RetryPolicyState",
  {},
  { states: [Starting, Attempting, BackingOff, Stored, GaveUp], initial: Starting },
) {}

class Store extends Core.Program<Store>()("Store", {
  input: Attempting,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("stored", { payload: { recordId: Schema.String } }),
  ),
}) {}

const storeRecord = Store.implement({
  capabilities: [Records],
  run: ({ input, emit }) =>
    Records.use((api) => api.store(input.name)).pipe(
      Effect.flatMap((recordId) => emit.stored({ recordId })),
    ),
});

class Backoff extends Core.Program<Backoff>()("Backoff", { input: BackingOff }) {}

class RetryPolicy extends Core.Actor<RetryPolicy>()("RetryPolicy", {}) {}

const chart = RetryPolicy.statechart({
  state: RetryPolicyState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Attempting, triggers: Store }),
    Core.transition({ from: Attempting, tag: "stored", to: Stored }),
    Core.transition({ from: Attempting, when: Store.Stopped, to: BackingOff, triggers: Backoff }),
    Core.transition({ from: Attempting, when: Store.Stopped, to: GaveUp }),
    Core.transition({ from: BackingOff, when: Backoff.Ended, to: Attempting, triggers: Store }),
    Core.transition({ from: BackingOff, when: Backoff.Stopped, to: GaveUp }),
  ],
});

export const initial = new Starting({ name: "Demo" });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Attempting({ name: state.name, attempts: 0 }),
    stored: ({ state, payload }) => new Stored({ attempts: state.attempts, ...payload }),
    Store: {
      Stopped: ({ state, payload }) => {
        const attempts = state.attempts + 1;
        const error = payload._tag === "Failed" ? payload.error : payload._tag;
        return attempts >= 5
          ? new GaveUp({ attempts, error })
          : new BackingOff({ name: state.name, attempts, error });
      },
    },
    Backoff: {
      Ended: ({ state }) => new Attempting({ name: state.name, attempts: state.attempts }),
      Stopped: ({ state }) => new GaveUp({ attempts: state.attempts, error: state.error }),
    },
  },
  programs: {
    Store: storeRecord,
    Backoff: ({ input }) => Effect.sleep(100 * 2 ** input.attempts),
  },
});
