import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

// Two people check an article at the same time, and check it again for as long as one of them has
// remarks. Then the editor picks the day it comes out.

const remarks = { remarks: Schema.Array(Schema.String) };

export class OmarReading extends Core.State<OmarReading>()("OmarReading", {}) {}
export class FactsDone extends Core.State<FactsDone>()("Done", remarks) {}
class FactCheck extends Core.State<FactCheck>()(
  "factCheck",
  {},
  { states: [OmarReading, FactsDone], initial: OmarReading },
) {}
export class SofiaReading extends Core.State<SofiaReading>()("SofiaReading", {}) {}
export class LegalDone extends Core.State<LegalDone>()("Done", remarks) {}
class LegalCheck extends Core.State<LegalCheck>()(
  "legalCheck",
  {},
  { states: [SofiaReading, LegalDone], initial: SofiaReading },
) {}

export class BothChecking extends Core.State<BothChecking>()(
  "BothChecking",
  {},
  { parallel: [FactCheck, LegalCheck] },
) {}
export class LenaRevising extends Core.State<LenaRevising>()("LenaRevising", remarks) {}
export class JonasReading extends Core.State<JonasReading>()("JonasReading", {}) {}
export class WaitingForTheDay extends Core.State<WaitingForTheDay>()("WaitingForTheDay", {
  day: Schema.String,
}) {}
export class Published extends Core.State<Published>()("Published", { day: Schema.String }) {}
export class CorrectionPrinted extends Core.State<CorrectionPrinted>()("CorrectionPrinted", {
  correction: Schema.String,
}) {}
export class ArticleDropped extends Core.State<ArticleDropped>()("ArticleDropped", {}) {}

class ArticleState extends Core.State<ArticleState>()(
  "ArticleState",
  {},
  {
    states: [
      BothChecking,
      LenaRevising,
      JonasReading,
      WaitingForTheDay,
      Published,
      CorrectionPrinted,
      ArticleDropped,
    ],
    initial: BothChecking,
  },
) {}

const found = { payload: { remarks: Schema.NonEmptyArray(Schema.String) } };
export class Article extends Core.Actor<Article>()("Article", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("OMAR_SAYS_YES"),
    Core.Message.make("OMAR_HAS_REMARKS", found),
    Core.Message.make("SOFIA_SAYS_YES"),
    Core.Message.make("SOFIA_HAS_REMARKS", found),
    Core.Message.make("BOTH_ARE_DONE"),
    Core.Message.make("REMARK_WORKED_IN"),
    Core.Message.make("JONAS_PICKS_THE_DAY", { payload: { day: Schema.String } }),
    Core.Message.make("CHECKER_TAKES_BACK_YES", { payload: { remark: Schema.String } }),
    Core.Message.make("THE_DAY_HAS_COME"),
    Core.Message.make("JONAS_ORDERS_A_CORRECTION", { payload: { correction: Schema.String } }),
    Core.Message.make("PERMISSION_TAKEN_BACK"),
  ),
}) {}

const chart = Article.statechart({
  state: ArticleState,
  transitions: [
    Core.transition({ from: OmarReading, tag: "OMAR_SAYS_YES", to: FactsDone }),
    Core.transition({ from: OmarReading, tag: "OMAR_HAS_REMARKS", to: FactsDone }),
    Core.transition({ from: SofiaReading, tag: "SOFIA_SAYS_YES", to: LegalDone }),
    Core.transition({ from: SofiaReading, tag: "SOFIA_HAS_REMARKS", to: LegalDone }),
    // A checker who is done may still find something while the other one is reading.
    Core.transition({ from: FactsDone, tag: "OMAR_HAS_REMARKS", to: FactsDone }),
    Core.transition({ from: LegalDone, tag: "SOFIA_HAS_REMARKS", to: LegalDone }),
    Core.transition({
      from: [FactsDone, LegalDone],
      tag: "BOTH_ARE_DONE",
      after: 0,
      to: [JonasReading, LenaRevising],
      description: {
        JonasReading: { "Did both say yes?": "yes" },
        LenaRevising: { "Did both say yes?": "no" },
      },
    }),
    Core.transition({
      from: LenaRevising,
      tag: "REMARK_WORKED_IN",
      to: [BothChecking, LenaRevising],
      description: {
        BothChecking: { "Was it the last remark?": "yes" },
        LenaRevising: { "Was it the last remark?": "no" },
      },
    }),
    Core.transition({ from: JonasReading, tag: "JONAS_PICKS_THE_DAY", to: WaitingForTheDay }),
    Core.transition({ from: JonasReading, tag: "CHECKER_TAKES_BACK_YES", to: LenaRevising }),
    Core.transition({ from: WaitingForTheDay, tag: "THE_DAY_HAS_COME", to: Published }),
    Core.transition({ from: WaitingForTheDay, tag: "CHECKER_TAKES_BACK_YES", to: LenaRevising }),
    Core.transition({ from: Published, tag: "JONAS_ORDERS_A_CORRECTION", to: CorrectionPrinted }),
    // The same arrow from every state before the article comes out.
    Core.transition({ from: BothChecking, tag: "PERMISSION_TAKEN_BACK", to: ArticleDropped }),
    Core.transition({ from: LenaRevising, tag: "PERMISSION_TAKEN_BACK", to: ArticleDropped }),
    Core.transition({ from: JonasReading, tag: "PERMISSION_TAKEN_BACK", to: ArticleDropped }),
    Core.transition({ from: WaitingForTheDay, tag: "PERMISSION_TAKEN_BACK", to: ArticleDropped }),
  ],
});

const remarksSoFar = (state: OmarReading | SofiaReading | FactsDone | LegalDone) =>
  state._tag === "Done" ? state.remarks : [];
export const initial = new BothChecking();
export const machine = chart.implement({
  reducers: {
    OMAR_SAYS_YES: () => new FactsDone({ remarks: [] }),
    OMAR_HAS_REMARKS: ({ state, payload }) =>
      new FactsDone({ remarks: [...remarksSoFar(state), ...payload.remarks] }),
    SOFIA_SAYS_YES: () => new LegalDone({ remarks: [] }),
    SOFIA_HAS_REMARKS: ({ state, payload }) =>
      new LegalDone({ remarks: [...remarksSoFar(state), ...payload.remarks] }),
    BOTH_ARE_DONE: ({ state: [facts, legal] }) =>
      facts.remarks.length === 0 && legal.remarks.length === 0
        ? new JonasReading()
        : new LenaRevising({ remarks: [...facts.remarks, ...legal.remarks] }),
    REMARK_WORKED_IN: ({ state }) =>
      state.remarks.length === 1
        ? new BothChecking()
        : new LenaRevising({ remarks: state.remarks.slice(1) }),
    JONAS_PICKS_THE_DAY: ({ payload }) => new WaitingForTheDay(payload),
    CHECKER_TAKES_BACK_YES: ({ payload }) => new LenaRevising({ remarks: [payload.remark] }),
    THE_DAY_HAS_COME: ({ state: { day } }) => new Published({ day }),
    JONAS_ORDERS_A_CORRECTION: ({ payload }) => new CorrectionPrinted(payload),
    PERMISSION_TAKEN_BACK: () => new ArticleDropped(),
  },
});
