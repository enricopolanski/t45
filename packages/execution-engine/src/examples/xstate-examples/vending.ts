import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const prices = { cola: 125, chips: 100, gum: 65 };
const Item = Schema.Literals(["cola", "chips", "gum"]);
const fields = {
  credit: Schema.Number,
  stock: Schema.Record(Item, Schema.Number),
  dispensing: Schema.NullOr(Item),
  change: Schema.Number,
  message: Schema.String,
};

function returnChange({ credit, stock }: Idle | Dispensing) {
  return new ReturningChange({
    credit: 0,
    stock,
    dispensing: null,
    change: credit,
    message: "Returning " + credit + "¢",
  });
}
class Idle extends Core.State<Idle>()("idle", fields) {}
class Dispensing extends Core.State<Dispensing>()("dispensing", fields) {}
class ReturningChange extends Core.State<ReturningChange>()("returningChange", fields) {}

class VendingState extends Core.State<VendingState>()(
  "VendingState",
  {},
  { states: [Idle, Dispensing, ReturningChange], initial: Idle },
) {}

class Vending extends Core.Program<Vending>()("Vending", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("insertCoin", { payload: { value: Schema.Number } }),
    Core.Message.make("select", { payload: { id: Item } }),
    Core.Message.make("refund"),
    Core.Message.make("dispenseTime"),
    Core.Message.make("changeTime"),
  ),
}) {}

const chart = Vending.statechart({
  state: VendingState,
  transitions: [
    Core.transition({ from: Idle, tag: "insertCoin", to: Idle }),
    Core.transition({ from: Idle, tag: "select", to: [Idle, Dispensing] }),
    Core.transition({ from: Idle, tag: "refund", to: [Idle, ReturningChange] }),
    Core.transition({
      from: Dispensing,
      tag: "dispenseTime",
      to: [ReturningChange, Idle],
      after: 1200,
    }),
    Core.transition({ from: ReturningChange, tag: "changeTime", to: Idle, after: 800 }),
  ],
});

export const initial = new Idle({
  credit: 0,
  stock: { cola: 2, chips: 1, gum: 0 },
  dispensing: null,
  change: 0,
  message: "Insert coins",
});
export const machine = chart.implement({
  reducers: {
    insertCoin: ({ state, payload }) =>
      new Idle({
        ...state,
        credit: state.credit + payload.value,
        change: 0,
        message: "Insert coins or make a selection",
      }),
    select: ({ state, payload }) => {
      const { id } = payload;
      const quantity = state.stock[id];
      if (!quantity) return new Idle({ ...state, message: "Sold out" });
      const credit = state.credit - prices[id];
      if (credit < 0) return new Idle({ ...state, message: "Add " + -credit + "¢ more" });
      return new Dispensing({
        credit,
        stock: { ...state.stock, [id]: quantity - 1 },
        dispensing: id,
        change: state.change,
        message: "Dispensing…",
      });
    },
    refund: ({ state }) => (state.credit ? returnChange(state) : state),
    dispenseTime: ({ state }) =>
      state.credit
        ? returnChange(state)
        : new Idle({
            credit: 0,
            change: state.change,
            stock: state.stock,
            dispensing: null,
            message: "Enjoy!",
          }),
    changeTime: ({ state }) =>
      new Idle({
        credit: 0,
        stock: state.stock,
        dispensing: null,
        change: state.change,
        message: "Insert coins",
      }),
  },
});
