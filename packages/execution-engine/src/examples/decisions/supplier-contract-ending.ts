import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

// A supplier contract ends in ninety days. Do we still need it, are we happy with them, and is next
// year's price fine? Until the notice has gone out, the manager can start it all over with a call.

const contract = { supplier: Schema.String };
const offers = { ...contract, offers: Schema.Array(Schema.String) };
const notice = { ...contract, newSupplier: Schema.NullOr(Schema.String) };

export class ContractRunning extends Core.State<ContractRunning>()("ContractRunning", contract) {}
export class AskingManagerIfNeeded extends Core.State<AskingManagerIfNeeded>()(
  "AskingManagerIfNeeded",
  contract,
) {}
export class ManagerReminded extends Core.State<ManagerReminded>()("ManagerReminded", contract) {}
export class AskingBossIfNeeded extends Core.State<AskingBossIfNeeded>()(
  "AskingBossIfNeeded",
  contract,
) {}
export class AskingManagerIfHappy extends Core.State<AskingManagerIfHappy>()(
  "AskingManagerIfHappy",
  contract,
) {}
export class WaitingForPrice extends Core.State<WaitingForPrice>()("WaitingForPrice", contract) {}
export class BossDecidesOnPrice extends Core.State<BossDecidesOnPrice>()("BossDecidesOnPrice", {
  ...contract,
  percentMore: Schema.Number,
}) {}
export class GettingOffersElsewhere extends Core.State<GettingOffersElsewhere>()(
  "GettingOffersElsewhere",
  offers,
) {}
export class BossChoosesSupplier extends Core.State<BossChoosesSupplier>()(
  "BossChoosesSupplier",
  offers,
) {}
export class PreparingNotice extends Core.State<PreparingNotice>()("PreparingNotice", notice) {}
export class NoticeGiven extends Core.State<NoticeGiven>()("NoticeGiven", notice) {}
export class NoticeTooLate extends Core.State<NoticeTooLate>()("NoticeTooLate", notice) {}
export class ContractRenewed extends Core.State<ContractRenewed>()("ContractRenewed", contract) {}

class SupplierContractState extends Core.State<SupplierContractState>()(
  "SupplierContractState",
  {},
  {
    states: [
      ContractRunning,
      AskingManagerIfNeeded,
      ManagerReminded,
      AskingBossIfNeeded,
      AskingManagerIfHappy,
      WaitingForPrice,
      BossDecidesOnPrice,
      GettingOffersElsewhere,
      BossChoosesSupplier,
      PreparingNotice,
      NoticeGiven,
      NoticeTooLate,
      ContractRenewed,
    ],
    initial: ContractRunning,
  },
) {}

export class SupplierContract extends Core.Actor<SupplierContract>()("SupplierContract", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("NINETY_DAYS_LEFT"),
    Core.Message.make("STILL_NEEDED"),
    Core.Message.make("NOT_NEEDED"),
    Core.Message.make("NO_ANSWER"),
    Core.Message.make("HAPPY"),
    Core.Message.make("NOT_HAPPY"),
    Core.Message.make("PRICE_RECEIVED", { payload: { percentMore: Schema.Number } }),
    Core.Message.make("BOSS_SAYS_YES"),
    Core.Message.make("BOSS_SAYS_NO"),
    Core.Message.make("OFFER_RECEIVED", { payload: { from: Schema.String } }),
    Core.Message.make("BOSS_CHOOSES", { payload: { newSupplier: Schema.String } }),
    Core.Message.make("NOTICE_SENT", { payload: { daysLeftOnArrival: Schema.Number } }),
    Core.Message.make("MANAGER_CHANGED_THEIR_MIND"),
  ),
}) {}

// The same arrow from every state between the manager's answer and the notice.
const startAgain = { tag: "MANAGER_CHANGED_THEIR_MIND", to: AskingManagerIfNeeded } as const;

const chart = SupplierContract.statechart({
  state: SupplierContractState,
  transitions: [
    Core.transition({ from: ContractRunning, tag: "NINETY_DAYS_LEFT", to: AskingManagerIfNeeded }),
    Core.transition({ from: AskingManagerIfNeeded, tag: "STILL_NEEDED", to: AskingManagerIfHappy }),
    Core.transition({ from: AskingManagerIfNeeded, tag: "NOT_NEEDED", to: PreparingNotice }),
    Core.transition({
      from: AskingManagerIfNeeded,
      tag: "NO_ANSWER",
      after: "2 days",
      to: ManagerReminded,
    }),
    Core.transition({ from: ManagerReminded, tag: "STILL_NEEDED", to: AskingManagerIfHappy }),
    Core.transition({ from: ManagerReminded, tag: "NOT_NEEDED", to: PreparingNotice }),
    Core.transition({
      from: ManagerReminded,
      tag: "NO_ANSWER",
      after: "2 days",
      to: AskingBossIfNeeded,
    }),
    Core.transition({ from: AskingBossIfNeeded, tag: "STILL_NEEDED", to: AskingManagerIfHappy }),
    Core.transition({ from: AskingBossIfNeeded, tag: "NOT_NEEDED", to: PreparingNotice }),

    Core.transition({ from: AskingManagerIfHappy, tag: "HAPPY", to: WaitingForPrice }),
    Core.transition({ from: AskingManagerIfHappy, tag: "NOT_HAPPY", to: GettingOffersElsewhere }),
    Core.transition({ from: AskingManagerIfHappy, ...startAgain }),
    Core.transition({
      from: WaitingForPrice,
      tag: "PRICE_RECEIVED",
      to: [ContractRenewed, BossDecidesOnPrice, GettingOffersElsewhere],
      description: {
        ContractRenewed: { "How much higher is the price?": "up to 3 percent" },
        BossDecidesOnPrice: {
          "How much higher is the price?": "more than 3 percent",
          "Is it up to 10 percent higher?": "yes",
        },
        GettingOffersElsewhere: {
          "How much higher is the price?": "more than 3 percent",
          "Is it up to 10 percent higher?": "no",
        },
      },
    }),
    Core.transition({ from: WaitingForPrice, ...startAgain }),
    Core.transition({ from: BossDecidesOnPrice, tag: "BOSS_SAYS_YES", to: ContractRenewed }),
    Core.transition({ from: BossDecidesOnPrice, tag: "BOSS_SAYS_NO", to: GettingOffersElsewhere }),
    Core.transition({ from: BossDecidesOnPrice, ...startAgain }),

    Core.transition({
      from: GettingOffersElsewhere,
      tag: "OFFER_RECEIVED",
      to: [BossChoosesSupplier, GettingOffersElsewhere],
      description: {
        BossChoosesSupplier: { "Is this the third offer?": "yes" },
        GettingOffersElsewhere: { "Is this the third offer?": "no" },
      },
    }),
    Core.transition({ from: GettingOffersElsewhere, ...startAgain }),
    Core.transition({ from: BossChoosesSupplier, tag: "BOSS_CHOOSES", to: PreparingNotice }),
    Core.transition({ from: BossChoosesSupplier, ...startAgain }),
    Core.transition({
      from: PreparingNotice,
      tag: "NOTICE_SENT",
      to: [NoticeGiven, NoticeTooLate],
      description: {
        NoticeGiven: { "Does it arrive at least 60 days before the end?": "yes" },
        NoticeTooLate: { "Does it arrive at least 60 days before the end?": "no" },
      },
    }),
    Core.transition({ from: PreparingNotice, ...startAgain }),
  ],
});

export const initial = new ContractRunning({ supplier: "Bright Cleaning" });
export const machine = chart.implement({
  reducers: {
    NINETY_DAYS_LEFT: ({ state: { supplier } }) => new AskingManagerIfNeeded({ supplier }),
    STILL_NEEDED: ({ state: { supplier } }) => new AskingManagerIfHappy({ supplier }),
    NOT_NEEDED: ({ state: { supplier } }) => new PreparingNotice({ supplier, newSupplier: null }),
    NO_ANSWER: ({ state: { _tag, supplier } }) =>
      _tag === "AskingManagerIfNeeded"
        ? new ManagerReminded({ supplier })
        : new AskingBossIfNeeded({ supplier }),
    HAPPY: ({ state: { supplier } }) => new WaitingForPrice({ supplier }),
    NOT_HAPPY: ({ state: { supplier } }) => new GettingOffersElsewhere({ supplier, offers: [] }),
    PRICE_RECEIVED: ({ state: { supplier }, payload: { percentMore } }) => {
      if (percentMore <= 3) return new ContractRenewed({ supplier });
      return percentMore <= 10
        ? new BossDecidesOnPrice({ supplier, percentMore })
        : new GettingOffersElsewhere({ supplier, offers: [] });
    },
    BOSS_SAYS_YES: ({ state: { supplier } }) => new ContractRenewed({ supplier }),
    BOSS_SAYS_NO: ({ state: { supplier } }) => new GettingOffersElsewhere({ supplier, offers: [] }),
    OFFER_RECEIVED: ({ state: { supplier, offers }, payload: { from } }) =>
      offers.length === 2
        ? new BossChoosesSupplier({ supplier, offers: [...offers, from] })
        : new GettingOffersElsewhere({ supplier, offers: [...offers, from] }),
    BOSS_CHOOSES: ({ state: { supplier }, payload: { newSupplier } }) =>
      new PreparingNotice({ supplier, newSupplier }),
    NOTICE_SENT: ({ state: { supplier, newSupplier }, payload: { daysLeftOnArrival } }) =>
      daysLeftOnArrival >= 60
        ? new NoticeGiven({ supplier, newSupplier })
        : new NoticeTooLate({ supplier, newSupplier }),
    MANAGER_CHANGED_THEIR_MIND: ({ state: { supplier } }) =>
      new AskingManagerIfNeeded({ supplier }),
  },
});
