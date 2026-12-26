import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Adapter from "../../adapter.ts";
import * as Core from "../../core.ts";
import {
  machine as provision,
  Starting as StartOrder,
  Failed,
  Provisioned,
  Order,
} from "./provision.ts";

const Result = Schema.Struct({ id: Schema.String, status: Schema.String });
class Starting extends Core.State<Starting>()("starting", { orders: Schema.Array(Order) }) {}
class Processing extends Core.State<Processing>()("processing", {
  orders: Schema.Array(Order),
  results: Schema.Array(Result),
}) {}
export class Done extends Core.State<Done>()("done", { results: Schema.Array(Result) }) {}

class ProvisionBatchState extends Core.State<ProvisionBatchState>()(
  "ProvisionBatchState",
  {},
  { states: [Starting, Processing, Done], initial: Starting },
) {}

class Batch extends Core.Program<Batch>()("Batch", {
  input: Processing,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("itemSettled", { payload: { result: Result } }),
  ),
}) {}

class ProvisionBatch extends Core.Actor<ProvisionBatch>()("ProvisionBatch", {}) {}

const chart = ProvisionBatch.statechart({
  state: ProvisionBatchState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Processing, triggers: Batch }),
    Core.transition({ from: Processing, tag: "itemSettled", to: [Processing, Done] }),
    Core.transition({ from: Processing, when: Batch.Stopped, to: Done }),
  ],
});

export const initial = new Starting({
  orders: [
    { id: "A", item: "desk", quantity: 1 },
    { id: "B", item: "", quantity: 1 },
    { id: "C", item: "desk", quantity: 0 },
  ],
});
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Processing({ orders: state.orders, results: [] }),
    itemSettled: ({ state, payload }) => {
      const results = [...state.results, payload.result];
      return results.length === state.orders.length
        ? new Done({ results })
        : new Processing({ ...state, results });
    },
    Batch: {
      Stopped: ({ state, payload }) => {
        const status = "failed: " + (payload._tag === "Failed" ? payload.error : payload._tag);
        return new Done({
          results: state.orders.map(
            ({ id }) => state.results.find((result) => result.id === id) ?? { id, status },
          ),
        });
      },
    },
  },
  programs: {
    Batch: ({ input, emit }) =>
      Effect.forEach(
        input.orders,
        (order) =>
          Effect.scoped(
            Effect.gen(function* () {
              const actor = yield* Adapter.createActor(provision, {
                initial: new StartOrder({ order }),
              });
              const outcome = yield* actor.states.pipe(Core.waitFor(Provisioned, Failed));
              const status =
                outcome._tag === "failed" ? "failed: " + outcome.problem : "provisioned";
              yield* emit.itemSettled({ result: { id: order.id, status } });
            }),
          ),
        { concurrency: "unbounded", discard: true },
      ),
  },
});
