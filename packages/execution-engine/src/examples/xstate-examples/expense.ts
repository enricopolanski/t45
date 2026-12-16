import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Draft extends Core.State<Draft>()("draft", {}) {}
class InReview extends Core.State<InReview>()("inReview", { amount: Schema.Number }) {}
class Approved extends Core.State<Approved>()("approved", {
  amount: Schema.Number,
  approver: Schema.String,
}) {}
class Rejected extends Core.State<Rejected>()("rejected", {
  amount: Schema.Number,
  reason: Schema.String,
}) {}
class Paid extends Core.State<Paid>()("paid", { amount: Schema.Number, approver: Schema.String }) {}

class ExpenseState extends Core.State<ExpenseState>()(
  "ExpenseState",
  {},
  { states: [Draft, InReview, Approved, Rejected, Paid], initial: Draft },
) {}

class Expense extends Core.Program<Expense>()("Expense", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("submit", { payload: { amount: Schema.Number } }),
    Core.Message.make("approve", { payload: { approver: Schema.String } }),
    Core.Message.make("reject", { payload: { reason: Schema.String } }),
    Core.Message.make("pay"),
  ),
  onDone: [Rejected, Paid],
}) {}

const chart = Expense.statechart({
  state: ExpenseState,
  transitions: [
    Core.transition({ from: Draft, tag: "submit", to: [Approved, InReview] }),
    Core.transition({ from: InReview, tag: "approve", to: Approved }),
    Core.transition({ from: InReview, tag: "reject", to: Rejected }),
    Core.transition({ from: Approved, tag: "pay", to: Paid }),
  ],
});

export const initial = new Draft();
export const machine = chart.implement({
  reducers: {
    submit: ({ payload }) =>
      payload.amount <= 100
        ? new Approved({ ...payload, approver: "auto" })
        : new InReview(payload),
    approve: ({ state, payload }) => new Approved({ amount: state.amount, ...payload }),
    reject: ({ state, payload }) => new Rejected({ amount: state.amount, ...payload }),
    pay: ({ state }) => new Paid({ amount: state.amount, approver: state.approver }),
  },
});
