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
    onDone: [StockChecked],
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
    onDone: [Authorized],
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
    onDone: [Screened],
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
class ParallelChecksState extends Core.State<ParallelChecksState>()(
  "checkout",
  {},
  { states: [Checking, Approved], initial: Checking, onDone: [Checking] },
) {}

class CheckInventory extends Core.Program<CheckInventory>()("CheckInventory", {
  onDone: [StockChecked],
}) {}
class AuthorizePayment extends Core.Program<AuthorizePayment>()("AuthorizePayment", {
  onDone: [Authorized],
}) {}
class ScreenForFraud extends Core.Program<ScreenForFraud>()("ScreenForFraud", {
  onDone: [Screened],
}) {}

class ParallelChecks extends Core.Program<ParallelChecks>()("ParallelChecks", {
  onDone: [Approved],
}) {}

const chart = ParallelChecks.statechart({
  state: ParallelChecksState,
  start: "begin",
  transitions: [
    Core.transition({
      from: CheckStock,
      tag: "begin",
      to: CheckingStock,
      triggers: Core.invoke(CheckInventory, { onDone: { done: StockChecked } }),
    }),
    Core.transition({
      from: Authorize,
      tag: "begin",
      to: Authorizing,
      triggers: Core.invoke(AuthorizePayment, { onDone: { done: Authorized } }),
    }),
    Core.transition({
      from: Screen,
      tag: "begin",
      to: Screening,
      triggers: Core.invoke(ScreenForFraud, { onDone: { done: Screened } }),
    }),
    Core.transition({ from: ParallelChecksState, onDone: Checking, to: Approved }),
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
    CheckInventory: { onDone: { done: ({ payload }) => payload } },
    AuthorizePayment: { onDone: { done: ({ payload }) => payload } },
    ScreenForFraud: { onDone: { done: ({ payload }) => payload } },
    checkout: {
      onDone: {
        checking: ({ state: { inventory, payment, fraud } }) => {
          return new Approved({
            inventory: inventory.result,
            payment: payment.result,
            fraud: fraud.result,
          });
        },
      },
    },
  },
  programs: {
    CheckInventory: () => Effect.as(Effect.sleep(300), new StockChecked({ result: "in stock" })),
    AuthorizePayment: () => Effect.as(Effect.sleep(900), new Authorized({ result: "authorized" })),
    ScreenForFraud: () => Effect.as(Effect.sleep(600), new Screened({ result: "clean" })),
  },
});
