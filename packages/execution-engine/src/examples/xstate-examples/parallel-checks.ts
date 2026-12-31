import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class CheckStock extends Core.State<CheckStock>()("checkStock", {}) {}
class CheckingStock extends Core.State<CheckingStock>()("running", {}) {}
class StockChecked extends Core.State<StockChecked>()("done", { result: Schema.String }) {}
class Inventory extends Core.State<Inventory>()(
  "inventory",
  {},
  {
    states: [CheckStock, CheckingStock, StockChecked],
    initial: CheckStock,
  },
) {}

class Authorize extends Core.State<Authorize>()("authorize", {}) {}
class Authorizing extends Core.State<Authorizing>()("running", {}) {}
class Authorized extends Core.State<Authorized>()("done", { result: Schema.String }) {}
class Payment extends Core.State<Payment>()(
  "payment",
  {},
  {
    states: [Authorize, Authorizing, Authorized],
    initial: Authorize,
  },
) {}

class Screen extends Core.State<Screen>()("screen", {}) {}
class Screening extends Core.State<Screening>()("running", {}) {}
class Screened extends Core.State<Screened>()("done", { result: Schema.String }) {}
class Fraud extends Core.State<Fraud>()(
  "fraud",
  {},
  {
    states: [Screen, Screening, Screened],
    initial: Screen,
  },
) {}

export class Checking extends Core.State<Checking>()(
  "checking",
  {},
  {
    parallel: [Inventory, Payment, Fraud],
  },
) {}
export class Approved extends Core.State<Approved>()("approved", {
  inventory: Schema.String,
  payment: Schema.String,
  fraud: Schema.String,
}) {}
class Unavailable extends Core.State<Unavailable>()("unavailable", {
  check: Schema.String,
}) {}
class ParallelChecksState extends Core.State<ParallelChecksState>()(
  "checkout",
  {},
  { states: [Checking, Approved, Unavailable], initial: Checking },
) {}

const result = { payload: { result: Schema.String } };
class CheckInventory extends Core.Program<CheckInventory>()("CheckInventory", {
  outgoing: Core.MessageGroup.make(Core.Message.make("inventory", result)),
}) {}
class AuthorizePayment extends Core.Program<AuthorizePayment>()("AuthorizePayment", {
  outgoing: Core.MessageGroup.make(Core.Message.make("payment", result)),
}) {}
class ScreenForFraud extends Core.Program<ScreenForFraud>()("ScreenForFraud", {
  outgoing: Core.MessageGroup.make(Core.Message.make("fraud", result)),
}) {}

class ParallelChecks extends Core.Actor<ParallelChecks>()("ParallelChecks", {
  incoming: Core.MessageGroup.make(Core.Message.make("approve")),
}) {}

const chart = ParallelChecks.statechart({
  state: ParallelChecksState,
  start: "begin",
  transitions: [
    Core.transition({
      from: CheckStock,
      tag: "begin",
      to: CheckingStock,
      triggers: CheckInventory,
    }),
    Core.transition({
      from: Authorize,
      tag: "begin",
      to: Authorizing,
      triggers: AuthorizePayment,
    }),
    Core.transition({ from: Screen, tag: "begin", to: Screening, triggers: ScreenForFraud }),
    Core.transition({ from: CheckingStock, tag: "inventory", to: StockChecked }),
    Core.transition({ from: Authorizing, tag: "payment", to: Authorized }),
    Core.transition({ from: Screening, tag: "fraud", to: Screened }),
    Core.transition({
      from: [StockChecked, Authorized, Screened],
      tag: "approve",
      after: 0,
      to: Approved,
    }),
    Core.transition({ from: CheckingStock, when: CheckInventory.Stopped, to: Unavailable }),
    Core.transition({ from: Authorizing, when: AuthorizePayment.Stopped, to: Unavailable }),
    Core.transition({ from: Screening, when: ScreenForFraud.Stopped, to: Unavailable }),
  ],
});

export const initial = new Checking();
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => {
      switch (state._tag) {
        case "checkStock":
          return new CheckingStock();
        case "authorize":
          return new Authorizing();
        case "screen":
          return new Screening();
      }
    },
    inventory: ({ payload }) => new StockChecked(payload),
    payment: ({ payload }) => new Authorized(payload),
    fraud: ({ payload }) => new Screened(payload),
    approve: ({ state: [stock, payment, fraud] }) =>
      new Approved({ inventory: stock.result, payment: payment.result, fraud: fraud.result }),
    CheckInventory: { Stopped: () => new Unavailable({ check: "inventory" }) },
    AuthorizePayment: { Stopped: () => new Unavailable({ check: "payment" }) },
    ScreenForFraud: { Stopped: () => new Unavailable({ check: "fraud" }) },
  },
  programs: {
    CheckInventory: ({ emit }) =>
      Effect.andThen(Effect.sleep(300), emit.inventory({ result: "in stock" })),
    AuthorizePayment: ({ emit }) =>
      Effect.andThen(Effect.sleep(900), emit.payment({ result: "authorized" })),
    ScreenForFraud: ({ emit }) =>
      Effect.andThen(Effect.sleep(600), emit.fraud({ result: "clean" })),
  },
});
