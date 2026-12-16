import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class AwaitingPayment extends Core.State<AwaitingPayment>()("awaitingPayment", {}) {}
class Paid extends Core.State<Paid>()("paid", { paid: Schema.Number }) {}
class Shipped extends Core.State<Shipped>()("shipped", {
  paid: Schema.Number,
  carrier: Schema.String,
}) {}
class Delivered extends Core.State<Delivered>()("delivered", {
  paid: Schema.Number,
  carrier: Schema.String,
}) {}
class Cancelled extends Core.State<Cancelled>()("cancelled", {
  paid: Schema.Number,
  cancelReason: Schema.String,
}) {}

class FulfillmentState extends Core.State<FulfillmentState>()(
  "FulfillmentState",
  {},
  { states: [AwaitingPayment, Paid, Shipped, Delivered, Cancelled], initial: AwaitingPayment },
) {}

class Fulfillment extends Core.Program<Fulfillment>()("Fulfillment", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("pay", { payload: { amount: Schema.Number } }),
    Core.Message.make("ship", { payload: { carrier: Schema.String } }),
    Core.Message.make("deliver"),
    Core.Message.make("cancel", { payload: { reason: Schema.String } }),
  ),
  onDone: [Delivered, Cancelled],
}) {}

const chart = Fulfillment.statechart({
  state: FulfillmentState,
  transitions: [
    Core.transition({ from: AwaitingPayment, tag: "pay", to: Paid }),
    Core.transition({ from: Paid, tag: "ship", to: Shipped }),
    Core.transition({ from: Shipped, tag: "deliver", to: Delivered }),
    Core.transition({ from: AwaitingPayment, tag: "cancel", to: Cancelled }),
    Core.transition({ from: Paid, tag: "cancel", to: Cancelled }),
  ],
});

export const initial = new AwaitingPayment();
export const machine = chart.implement({
  reducers: {
    pay: ({ payload }) => new Paid({ paid: payload.amount }),
    ship: ({ state, payload }) => new Shipped({ paid: state.paid, ...payload }),
    deliver: ({ state }) => new Delivered({ paid: state.paid, carrier: state.carrier }),
    cancel: ({ state, payload }) =>
      new Cancelled({ paid: state._tag === "paid" ? state.paid : 0, cancelReason: payload.reason }),
  },
});
