import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

// An invoice arrives. A decision tree says what happens to it: is there an order for it, do the
// amounts agree, and if there's no order, do we know who sent it? The reducer decides, and the
// description says the same in words.

const fields = {
  supplier: Schema.String,
  amount: Schema.Number,
  ordered: Schema.NullOr(Schema.Number),
};
export class WaitingForInvoice extends Core.State<WaitingForInvoice>()("WaitingForInvoice", {
  knownSuppliers: Schema.Array(Schema.String),
}) {}
export class ReadyToPay extends Core.State<ReadyToPay>()("ReadyToPay", fields) {}
export class AskingTheBuyer extends Core.State<AskingTheBuyer>()("AskingTheBuyer", fields) {}
export class Refused extends Core.State<Refused>()("Refused", { supplier: Schema.String }) {}
export class Paid extends Core.State<Paid>()("Paid", { amount: Schema.Number }) {}

class InvoiceState extends Core.State<InvoiceState>()(
  "InvoiceState",
  {},
  {
    states: [WaitingForInvoice, ReadyToPay, AskingTheBuyer, Refused, Paid],
    initial: WaitingForInvoice,
  },
) {}

export class Invoice extends Core.Actor<Invoice>()("Invoice", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("RECEIVED", { payload: fields }),
    Core.Message.make("ACCEPT"),
    Core.Message.make("REFUSE"),
    Core.Message.make("PAID"),
  ),
}) {}

const chart = Invoice.statechart({
  state: InvoiceState,
  transitions: [
    Core.transition({
      from: WaitingForInvoice,
      tag: "RECEIVED",
      to: [ReadyToPay, AskingTheBuyer, Refused],
      description: {
        ReadyToPay: {
          "Is there an order for it?": "yes",
          "How far apart are the amounts?": "less than 10",
        },
        AskingTheBuyer: [
          { "Is there an order for it?": "yes", "How far apart are the amounts?": "10 or more" },
          { "Is there an order for it?": "no", "Do we know the supplier?": "yes" },
        ],
        Refused: { "Is there an order for it?": "no", "Do we know the supplier?": "no" },
      },
    }),
    Core.transition({ from: AskingTheBuyer, tag: "ACCEPT", to: ReadyToPay }),
    Core.transition({ from: AskingTheBuyer, tag: "REFUSE", to: Refused }),
    Core.transition({ from: ReadyToPay, tag: "PAID", to: Paid }),
  ],
});

export const initial = new WaitingForInvoice({ knownSuppliers: ["Paper & Co"] });
export const machine = chart.implement({
  reducers: {
    RECEIVED: ({ state, payload }) => {
      if (payload.ordered !== null)
        return Math.abs(payload.amount - payload.ordered) < 10
          ? new ReadyToPay(payload)
          : new AskingTheBuyer(payload);
      return state.knownSuppliers.includes(payload.supplier)
        ? new AskingTheBuyer(payload)
        : new Refused({ supplier: payload.supplier });
    },
    ACCEPT: ({ state: { supplier, amount, ordered } }) =>
      new ReadyToPay({ supplier, amount, ordered }),
    REFUSE: ({ state }) => new Refused({ supplier: state.supplier }),
    PAID: ({ state }) => new Paid({ amount: state.amount }),
  },
});
