import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

// Someone spent their own money for work. Each receipt is checked against the form, the total says
// who decides, and approved money goes out on Friday. Until then they can take the claim back.

const receipts = Schema.Array(Schema.Number);
const held = { claim: Schema.Struct({ person: Schema.String, receipts }) };

export class WaitingForClaim extends Core.State<WaitingForClaim>()("WaitingForClaim", {}) {}
export class CheckingReceipts extends Core.State<CheckingReceipts>()("CheckingReceipts", {
  ...held,
  checked: Schema.Number,
}) {}
export class HandedBack extends Core.State<HandedBack>()("HandedBack", held) {}
export class WaitingForTeamLead extends Core.State<WaitingForTeamLead>()(
  "WaitingForTeamLead",
  held,
) {}
export class WaitingForFinanceDirector extends Core.State<WaitingForFinanceDirector>()(
  "WaitingForFinanceDirector",
  held,
) {}
export class Approved extends Core.State<Approved>()("Approved", held) {}
export class SendingCopy extends Core.State<SendingCopy>()("SendingCopy", held) {}
export class WaitingForFriday extends Core.State<WaitingForFriday>()("WaitingForFriday", held) {}
export class Paid extends Core.State<Paid>()("Paid", held) {}
export class RefusedWithReason extends Core.State<RefusedWithReason>()("RefusedWithReason", {
  reason: Schema.String,
}) {}
export class TornUp extends Core.State<TornUp>()("TornUp", {}) {}

/** Where a claim is after it came in and before it is settled. */
const desks = [
  CheckingReceipts,
  HandedBack,
  WaitingForTeamLead,
  WaitingForFinanceDirector,
  Approved,
  SendingCopy,
  WaitingForFriday,
] as const;
class ExpenseClaimState extends Core.State<ExpenseClaimState>()(
  "ExpenseClaimState",
  {},
  {
    states: [WaitingForClaim, ...desks, Paid, RefusedWithReason, TornUp],
    initial: WaitingForClaim,
  },
) {}

class MailCopyToInvoiceWriter extends Core.Program<MailCopyToInvoiceWriter>()(
  "MailCopyToInvoiceWriter",
  { input: SendingCopy },
) {}
class PayOnFriday extends Core.Program<PayOnFriday>()("PayOnFriday", {
  input: WaitingForFriday,
  outgoing: Core.MessageGroup.make(Core.Message.make("MONEY_WENT_OUT")),
}) {}

export class ExpenseClaim extends Core.Actor<ExpenseClaim>()("ExpenseClaim", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("CLAIM_BROUGHT", { payload: held.claim }),
    Core.Message.make("RECEIPT_MATCHES"),
    Core.Message.make("RECEIPT_MISSING_OR_WRONG"),
    Core.Message.make("PUT_RIGHT", { payload: { receipts } }),
    Core.Message.make("APPROVED"),
    Core.Message.make("REFUSED", { payload: { reason: Schema.String } }),
    Core.Message.make("ANSWERED_ABOUT_CUSTOMER", {
      payload: { wasForCustomer: Schema.Boolean, customerPaysBack: Schema.Boolean },
    }),
    Core.Message.make("TAKEN_BACK"),
  ),
}) {}

const payOnFriday = { to: WaitingForFriday, triggers: PayOnFriday } as const;
const chart = ExpenseClaim.statechart({
  state: ExpenseClaimState,
  transitions: [
    Core.transition({ from: WaitingForClaim, tag: "CLAIM_BROUGHT", to: CheckingReceipts }),
    Core.transition({ from: CheckingReceipts, tag: "RECEIPT_MISSING_OR_WRONG", to: HandedBack }),
    Core.transition({ from: HandedBack, tag: "PUT_RIGHT", to: CheckingReceipts }),
    Core.transition({
      from: CheckingReceipts,
      tag: "RECEIPT_MATCHES",
      to: [CheckingReceipts, Approved, WaitingForTeamLead, WaitingForFinanceDirector],
      description: {
        CheckingReceipts: { "Are there more receipts to check?": "yes" },
        Approved: {
          "Are there more receipts to check?": "no",
          "What is the total?": "under 100 euros",
        },
        WaitingForTeamLead: {
          "Are there more receipts to check?": "no",
          "What is the total?": "100 to 1000 euros",
        },
        WaitingForFinanceDirector: {
          "Are there more receipts to check?": "no",
          "What is the total?": "over 1000 euros",
        },
      },
    }),
    Core.transition({ from: WaitingForTeamLead, tag: "APPROVED", to: Approved }),
    Core.transition({ from: WaitingForTeamLead, tag: "REFUSED", to: RefusedWithReason }),
    Core.transition({ from: WaitingForFinanceDirector, tag: "APPROVED", to: Approved }),
    Core.transition({ from: WaitingForFinanceDirector, tag: "REFUSED", to: RefusedWithReason }),
    Core.transition({
      from: Approved,
      tag: "ANSWERED_ABOUT_CUSTOMER",
      to: SendingCopy,
      triggers: MailCopyToInvoiceWriter,
      description: {
        SendingCopy: {
          "Was the money spent for a customer?": "yes",
          "Did the customer agree to pay it back?": "yes",
        },
      },
    }),
    Core.transition({
      from: Approved,
      tag: "ANSWERED_ABOUT_CUSTOMER",
      ...payOnFriday,
      description: {
        WaitingForFriday: [
          {
            "Was the money spent for a customer?": "yes",
            "Did the customer agree to pay it back?": "no",
          },
          { "Was the money spent for a customer?": "no" },
        ],
      },
    }),
    Core.transition({ from: SendingCopy, when: MailCopyToInvoiceWriter.Ended, ...payOnFriday }),
    Core.transition({ from: SendingCopy, when: MailCopyToInvoiceWriter.Stopped, ...payOnFriday }),
    Core.transition({ from: WaitingForFriday, tag: "MONEY_WENT_OUT", to: Paid }),
    Core.transition({ from: WaitingForFriday, when: PayOnFriday.Stopped, ...payOnFriday }),
    ...desks.map((from) => Core.transition({ from, tag: "TAKEN_BACK", to: TornUp })),
  ],
});

export const initial = new WaitingForClaim();
type Held = { readonly state: Pick<WaitingForTeamLead, "claim"> };
const total = ({ state }: Held) => state.claim.receipts.reduce((sum, amount) => sum + amount, 0);
const approve = ({ state }: Held) => new Approved({ claim: state.claim });
const waitForFriday = ({ state }: Held) => new WaitingForFriday({ claim: state.claim });
export const machine = chart.implement({
  reducers: {
    CLAIM_BROUGHT: ({ payload }) => new CheckingReceipts({ claim: payload, checked: 0 }),
    RECEIPT_MISSING_OR_WRONG: ({ state }) => new HandedBack({ claim: state.claim }),
    PUT_RIGHT: ({ state, payload }) =>
      new CheckingReceipts({ claim: { ...state.claim, ...payload }, checked: 0 }),
    RECEIPT_MATCHES: ({ state }) => {
      const { claim, checked } = state;
      if (checked + 1 < claim.receipts.length)
        return new CheckingReceipts({ claim, checked: checked + 1 });
      const euros = total({ state });
      if (euros < 100) return approve({ state });
      return euros <= 1000
        ? new WaitingForTeamLead({ claim })
        : new WaitingForFinanceDirector({ claim });
    },
    APPROVED: approve,
    REFUSED: ({ payload }) => new RefusedWithReason(payload),
    ANSWERED_ABOUT_CUSTOMER: ({ state, payload }) =>
      payload.wasForCustomer && payload.customerPaysBack
        ? new SendingCopy({ claim: state.claim })
        : waitForFriday({ state }),
    MailCopyToInvoiceWriter: { Ended: waitForFriday, Stopped: waitForFriday },
    MONEY_WENT_OUT: ({ state }) => new Paid({ claim: state.claim }),
    PayOnFriday: { Stopped: waitForFriday },
    TAKEN_BACK: () => new TornUp(),
  },
  programs: {
    MailCopyToInvoiceWriter: () => Effect.sleep("1 second"),
    // On a Friday, that's the Friday after.
    PayOnFriday: ({ emit }) =>
      DateTime.now.pipe(
        Effect.map((now) => {
          const friday = DateTime.startOf(DateTime.add(now, { weeks: 1 }), "week", {
            weekStartsOn: 5,
          });
          return DateTime.distance(now, friday);
        }),
        Effect.flatMap(Effect.sleep),
        Effect.andThen(emit.MONEY_WENT_OUT()),
      ),
  },
});
