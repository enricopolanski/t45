import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

// You borrow a laptop, a projector or a camera. There is a friendly reminder the day before it is
// due, then up to five letters. A lost or stolen thing stops everything.

const request = { thing: Schema.String, days: Schema.Number };
export class AskingWhatYouNeed extends Core.State<AskingWhatYouNeed>()("AskingWhatYouNeed", {
  onTheShelf: Schema.Array(Schema.String),
}) {}
export class OnWaitingList extends Core.State<OnWaitingList>()("OnWaitingList", request) {}
const loan = { days: Schema.Number };
export class AskingIfUsedOneBefore extends Core.State<AskingIfUsedOneBefore>()(
  "AskingIfUsedOneBefore",
  loan,
) {}
export class ShowingHowItWorks extends Core.State<ShowingHowItWorks>()("ShowingHowItWorks", loan) {}
export class SigningTheBook extends Core.State<SigningTheBook>()("SigningTheBook", loan) {}

const overdue = { hasGivenNewDay: Schema.Boolean };
export class LentOut extends Core.State<LentOut>()("LentOut", { ...loan, ...overdue }) {}
export class DueTomorrow extends Core.State<DueTomorrow>()("DueTomorrow", overdue) {}
export class WaitingForAnswer extends Core.State<WaitingForAnswer>()("WaitingForAnswer", {
  ...overdue,
  letters: Schema.Number,
}) {}
export class TeamLeadDecidesIfYouPay extends Core.State<TeamLeadDecidesIfYouPay>()(
  "TeamLeadDecidesIfYouPay",
  {},
) {}
export class FinanceDirectorDecidesWhoPays extends Core.State<FinanceDirectorDecidesWhoPays>()(
  "FinanceDirectorDecidesWhoPays",
  {},
) {}
const payment = { whoPays: Schema.String };
export class PaymentDecided extends Core.State<PaymentDecided>()("PaymentDecided", payment) {}
export class BackOnMyDesk extends Core.State<BackOnMyDesk>()("BackOnMyDesk", {}) {}

/** While you have it and I expect it back. */
const withYou = [LentOut, DueTomorrow, WaitingForAnswer] as const;
const before = [OnWaitingList, AskingIfUsedOneBefore, ShowingHowItWorks, SigningTheBook] as const;
const deciding = [TeamLeadDecidesIfYouPay, FinanceDirectorDecidesWhoPays] as const;
class EquipmentLendingState extends Core.State<EquipmentLendingState>()(
  "EquipmentLendingState",
  {},
  {
    states: [AskingWhatYouNeed, ...before, ...withYou, ...deciding, PaymentDecided, BackOnMyDesk],
    initial: AskingWhatYouNeed,
  },
) {}

class RemindTheDayBefore extends Core.Program<RemindTheDayBefore>()("RemindTheDayBefore", {
  input: LentOut,
}) {}
class WriteToYou extends Core.Program<WriteToYou>()("WriteToYou", { input: WaitingForAnswer }) {}

export class EquipmentLending extends Core.Actor<EquipmentLending>()("EquipmentLending", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("YOU_NEED_SOMETHING", { payload: request }),
    Core.Message.make("IT_IS_BACK_ON_THE_SHELF"),
    Core.Message.make("USED_ONE_BEFORE"),
    Core.Message.make("NEVER_USED_ONE"),
    Core.Message.make("SHOWN_HOW_IT_WORKS"),
    Core.Message.make("SIGNED_AND_TAKEN"),
    Core.Message.make("NOT_BACK_ON_THE_DAY"),
    Core.Message.make("NOBODY_ANSWERED"),
    Core.Message.make("NEW_DAY_GIVEN", { payload: loan }),
    Core.Message.make("BROUGHT_BACK"),
    Core.Message.make("LOST_OR_STOLEN"),
    Core.Message.make("DECIDED", { payload: payment }),
  ),
}) {}

const write = { to: WaitingForAnswer, triggers: WriteToYou } as const;
const chart = EquipmentLending.statechart({
  state: EquipmentLendingState,
  transitions: [
    Core.transition({
      from: AskingWhatYouNeed,
      tag: "YOU_NEED_SOMETHING",
      to: [AskingWhatYouNeed, AskingIfUsedOneBefore, SigningTheBook, OnWaitingList],
      description: {
        AskingWhatYouNeed: { "How long do you need it?": "more than 14 days" },
        AskingIfUsedOneBefore: {
          "How long do you need it?": "14 days or less",
          "Is it on the shelf?": "yes",
          "Is it a camera?": "yes",
        },
        SigningTheBook: {
          "How long do you need it?": "14 days or less",
          "Is it on the shelf?": "yes",
          "Is it a camera?": "no",
        },
        OnWaitingList: {
          "How long do you need it?": "14 days or less",
          "Is it on the shelf?": "no",
        },
      },
    }),
    Core.transition({
      from: OnWaitingList,
      tag: "IT_IS_BACK_ON_THE_SHELF",
      to: [AskingIfUsedOneBefore, SigningTheBook],
      description: {
        AskingIfUsedOneBefore: { "Is it a camera?": "yes" },
        SigningTheBook: { "Is it a camera?": "no" },
      },
    }),
    Core.transition({ from: AskingIfUsedOneBefore, tag: "USED_ONE_BEFORE", to: SigningTheBook }),
    Core.transition({ from: AskingIfUsedOneBefore, tag: "NEVER_USED_ONE", to: ShowingHowItWorks }),
    Core.transition({ from: ShowingHowItWorks, tag: "SHOWN_HOW_IT_WORKS", to: SigningTheBook }),
    Core.transition({
      from: SigningTheBook,
      tag: "SIGNED_AND_TAKEN",
      to: LentOut,
      triggers: RemindTheDayBefore,
    }),
    Core.transition({ from: LentOut, when: RemindTheDayBefore.Stopped, to: DueTomorrow }),
    Core.transition({ from: DueTomorrow, tag: "NOT_BACK_ON_THE_DAY", after: "1 day", ...write }),
    // The letter is out, or it got stuck. The two days run either way.
    Core.transition({ from: WaitingForAnswer, when: WriteToYou.Stopped, to: WaitingForAnswer }),
    Core.transition({
      from: WaitingForAnswer,
      tag: "NOBODY_ANSWERED",
      after: "2 days",
      ...write,
      description: {
        WaitingForAnswer: { "How often have I written about this day?": "fewer than five times" },
      },
    }),
    Core.transition({
      from: WaitingForAnswer,
      tag: "NOBODY_ANSWERED",
      after: "2 days",
      to: TeamLeadDecidesIfYouPay,
      description: {
        TeamLeadDecidesIfYouPay: { "How often have I written about this day?": "five times" },
      },
    }),
    Core.transition({
      from: WaitingForAnswer,
      tag: "NEW_DAY_GIVEN",
      to: LentOut,
      triggers: RemindTheDayBefore,
      description: { LentOut: { "Is it your first new day?": "yes" } },
    }),
    Core.transition({
      from: WaitingForAnswer,
      tag: "NEW_DAY_GIVEN",
      to: WaitingForAnswer,
      description: { WaitingForAnswer: { "Is it your first new day?": "no" } },
    }),
    ...withYou.map((from) => Core.transition({ from, tag: "BROUGHT_BACK", to: BackOnMyDesk })),
    ...[...withYou, TeamLeadDecidesIfYouPay].map((from) =>
      Core.transition({ from, tag: "LOST_OR_STOLEN", to: FinanceDirectorDecidesWhoPays }),
    ),
    ...deciding.map((from) => Core.transition({ from, tag: "DECIDED", to: PaymentDecided })),
  ],
});

export const initial = new AskingWhatYouNeed({ onTheShelf: ["laptop", "camera"] });
type Days = { readonly state: { readonly days: number } };
const sign = ({ state: { days } }: Days) => new SigningTheBook({ days });
type Request = { readonly state: { readonly thing: string; readonly days: number } };
const handOver = ({ state: { thing, days } }: Request) =>
  thing === "camera" ? new AskingIfUsedOneBefore({ days }) : sign({ state: { days } });
export const machine = chart.implement({
  reducers: {
    YOU_NEED_SOMETHING: ({ state, payload }) => {
      if (payload.days > 14) return state;
      return state.onTheShelf.includes(payload.thing)
        ? handOver({ state: payload })
        : new OnWaitingList(payload);
    },
    IT_IS_BACK_ON_THE_SHELF: handOver,
    USED_ONE_BEFORE: sign,
    NEVER_USED_ONE: ({ state: { days } }) => new ShowingHowItWorks({ days }),
    SHOWN_HOW_IT_WORKS: sign,
    SIGNED_AND_TAKEN: ({ state: { days } }) => new LentOut({ days, hasGivenNewDay: false }),
    RemindTheDayBefore: {
      Stopped: ({ state: { hasGivenNewDay } }) => new DueTomorrow({ hasGivenNewDay }),
    },
    NOT_BACK_ON_THE_DAY: ({ state: { hasGivenNewDay } }) =>
      new WaitingForAnswer({ hasGivenNewDay, letters: 1 }),
    WriteToYou: { Stopped: ({ state }) => state },
    NOBODY_ANSWERED: ({ state: { hasGivenNewDay, letters } }) =>
      letters < 5
        ? new WaitingForAnswer({ hasGivenNewDay, letters: letters + 1 })
        : new TeamLeadDecidesIfYouPay(),
    NEW_DAY_GIVEN: ({ state, payload }) =>
      !state.hasGivenNewDay ? new LentOut({ ...payload, hasGivenNewDay: true }) : state,
    BROUGHT_BACK: () => new BackOnMyDesk(),
    LOST_OR_STOLEN: () => new FinanceDirectorDecidesWhoPays(),
    DECIDED: ({ payload }) => new PaymentDecided(payload),
  },
  programs: {
    RemindTheDayBefore: ({ input }) => Effect.sleep(`${input.days - 1} days`),
    WriteToYou: () => Effect.sleep("1 second"),
  },
});
