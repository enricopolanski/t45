import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Cart extends Core.State<Cart>()("cart", {}) {}
class Shipping extends Core.State<Shipping>()("shipping", {
  zip: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
}) {}
class Payment extends Core.State<Payment>()("payment", { zip: Schema.String }) {}
class Declined extends Core.State<Declined>()("declined", {
  zip: Schema.String,
  error: Schema.String,
}) {}
class Confirmed extends Core.State<Confirmed>()("confirmed", {
  zip: Schema.String,
  paid: Schema.Literal(true),
}) {}

class ModelCheckoutState extends Core.State<ModelCheckoutState>()(
  "ModelCheckoutState",
  {},
  { states: [Cart, Shipping, Payment, Declined, Confirmed], initial: Cart },
) {}

class ModelCheckout extends Core.Program<ModelCheckout>()("ModelCheckout", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("startCheckout"),
    Core.Message.make("submitAddress", { payload: { zip: Schema.String } }),
    Core.Message.make("pay", { payload: { card: Schema.String } }),
    Core.Message.make("back"),
    Core.Message.make("retry"),
  ),
  onDone: [Confirmed],
}) {}

const chart = ModelCheckout.statechart({
  state: ModelCheckoutState,
  transitions: [
    Core.transition({ from: Cart, tag: "startCheckout", to: Shipping }),
    Core.transition({ from: Shipping, tag: "submitAddress", to: [Shipping, Payment] }),
    Core.transition({ from: Payment, tag: "pay", to: [Declined, Confirmed] }),
    Core.transition({ from: Payment, tag: "back", to: Shipping }),
    Core.transition({ from: Declined, tag: "retry", to: Payment }),
  ],
});

export const initial = new Cart();
export const machine = chart.implement({
  reducers: {
    startCheckout: () => new Shipping({ zip: null, error: null }),
    submitAddress: ({ state, payload }) =>
      /^\d{5}$/.test(payload.zip)
        ? new Payment(payload)
        : new Shipping({ ...state, error: "Enter a 5-digit ZIP code" }),
    pay: ({ state, payload }) =>
      payload.card.startsWith("4")
        ? new Confirmed({ zip: state.zip, paid: true })
        : new Declined({ zip: state.zip, error: "Card declined" }),
    back: ({ state }) => new Shipping({ zip: state.zip, error: null }),
    retry: ({ state }) => new Payment({ zip: state.zip }),
  },
});
