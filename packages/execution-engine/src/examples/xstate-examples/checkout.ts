import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Shopping extends Core.State<Shopping>()("shopping", { items: Schema.Number }) {}
class Paid extends Core.State<Paid>()("paid", { items: Schema.Number }) {}

class CheckoutState extends Core.State<CheckoutState>()(
  "CheckoutState",
  {},
  { states: [Shopping, Paid], initial: Shopping },
) {}

class Checkout extends Core.Program<Checkout>()("Checkout", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("addItem"),
    Core.Message.make("pay"),
    Core.Message.make("reset"),
  ),
}) {}

const chart = Checkout.statechart({
  state: CheckoutState,
  transitions: [
    Core.transition({ from: Shopping, tag: "addItem", to: Shopping }),
    Core.transition({ from: Shopping, tag: "pay", to: [Shopping, Paid] }),
    Core.transition({ from: Paid, tag: "reset", to: Shopping }),
  ],
});

export const initial = new Shopping({ items: 0 });
export const machine = chart.implement({
  reducers: {
    addItem: ({ state }) => new Shopping({ items: state.items + 1 }),
    pay: ({ state }) => (state.items > 0 ? new Paid({ items: state.items }) : state),
    reset: () => initial,
  },
});
