import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { items: Schema.Number, attempts: Schema.Number };

function totals({ items, attempts }: { items: number; attempts: number }) {
  return { items, attempts };
}
class Cart extends Core.State<Cart>()("cart", fields) {}
class AwaitingPayment extends Core.State<AwaitingPayment>()("awaitingPayment", fields) {}
class Paid extends Core.State<Paid>()("paid", fields) {}
class Shipped extends Core.State<Shipped>()("shipped", fields) {}
class Delivered extends Core.State<Delivered>()("delivered", fields) {}
class Cancelled extends Core.State<Cancelled>()("cancelled", fields) {}

class OrderState extends Core.State<OrderState>()(
  "OrderState",
  {},
  { states: [Cart, AwaitingPayment, Paid, Shipped, Delivered, Cancelled], initial: Cart },
) {}

class Order extends Core.Program<Order>()("Order", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("ADD_ITEM"),
    Core.Message.make("CHECKOUT"),
    Core.Message.make("PAYMENT_OK"),
    Core.Message.make("PAYMENT_FAILED"),
    Core.Message.make("SHIP"),
    Core.Message.make("DELIVER"),
    Core.Message.make("CANCEL"),
  ),
  onDone: [Delivered, Cancelled],
}) {}

const chart = Order.statechart({
  state: OrderState,
  transitions: [
    Core.transition({ from: Cart, tag: "ADD_ITEM", to: Cart }),
    Core.transition({ from: Cart, tag: "CHECKOUT", to: [Cart, AwaitingPayment] }),
    Core.transition({ from: AwaitingPayment, tag: "PAYMENT_OK", to: Paid }),
    Core.transition({ from: AwaitingPayment, tag: "PAYMENT_FAILED", to: AwaitingPayment }),
    Core.transition({ from: Paid, tag: "SHIP", to: Shipped }),
    Core.transition({ from: Shipped, tag: "DELIVER", to: Delivered }),
    Core.transition({ from: Cart, tag: "CANCEL", to: Cancelled }),
    Core.transition({ from: AwaitingPayment, tag: "CANCEL", to: Cancelled }),
  ],
});

export const initial = new Cart({ items: 0, attempts: 0 });
export const machine = chart.implement({
  reducers: {
    ADD_ITEM: ({ state }) => new Cart({ ...state, items: state.items + 1 }),
    CHECKOUT: ({ state }) => (state.items ? new AwaitingPayment(totals(state)) : state),
    PAYMENT_OK: ({ state }) => new Paid(totals(state)),
    PAYMENT_FAILED: ({ state }) => new AwaitingPayment({ ...state, attempts: state.attempts + 1 }),
    SHIP: ({ state }) => new Shipped(totals(state)),
    DELIVER: ({ state }) => new Delivered(totals(state)),
    CANCEL: ({ state }) => new Cancelled(totals(state)),
  },
});
