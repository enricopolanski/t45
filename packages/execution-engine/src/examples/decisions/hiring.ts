import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

// Someone applies for a job. After the interview, two references are rung while the salary is
// worked out, then the offer goes out. The candidate can pull out until they've signed.

export class TeamLeadReading extends Core.State<TeamLeadReading>()("TeamLeadReading", {}) {}
export class InterviewArranged extends Core.State<InterviewArranged>()("InterviewArranged", {}) {}

/** Which of the two people is being rung. */
const reference = { person: Schema.Literals([1, 2]) };
export class RingingReferences extends Core.State<RingingReferences>()(
  "RingingReferences",
  reference,
) {}
export class ManagingDirectorDeciding extends Core.State<ManagingDirectorDeciding>()(
  "ManagingDirectorDeciding",
  reference,
) {}
export class ReferencesDone extends Core.State<ReferencesDone>()("Done", {}) {}
class References extends Core.State<References>()(
  "References",
  {},
  {
    states: [RingingReferences, ManagingDirectorDeciding, ReferencesDone],
    initial: RingingReferences,
  },
) {}

const offer = { salary: Schema.Number };
export class FinanceDirectorWorkingOutSalary extends Core.State<FinanceDirectorWorkingOutSalary>()(
  "FinanceDirectorWorkingOutSalary",
  {},
) {}
export class SalaryDone extends Core.State<SalaryDone>()("Done", offer) {}
class Salary extends Core.State<Salary>()(
  "Salary",
  {},
  {
    states: [FinanceDirectorWorkingOutSalary, SalaryDone],
    initial: FinanceDirectorWorkingOutSalary,
  },
) {}
export class PreparingOffer extends Core.State<PreparingOffer>()(
  "PreparingOffer",
  {},
  { parallel: [References, Salary] },
) {}

export class OfferOut extends Core.State<OfferOut>()("OfferOut", offer) {}
export class CandidateRung extends Core.State<CandidateRung>()("CandidateRung", offer) {}
export class ManagingDirectorSigning extends Core.State<ManagingDirectorSigning>()(
  "ManagingDirectorSigning",
  offer,
) {}
export class CandidateSigning extends Core.State<CandidateSigning>()("CandidateSigning", offer) {}
export class ContractSigned extends Core.State<ContractSigned>()("ContractSigned", offer) {}
export class FriendlyNoSent extends Core.State<FriendlyNoSent>()("FriendlyNoSent", {}) {}
export class FileClosed extends Core.State<FileClosed>()("FileClosed", {}) {}

/** Until the candidate has signed. */
const open = [
  TeamLeadReading,
  InterviewArranged,
  PreparingOffer,
  OfferOut,
  CandidateRung,
  ManagingDirectorSigning,
  CandidateSigning,
] as const;
class HiringState extends Core.State<HiringState>()(
  "HiringState",
  {},
  { states: [...open, ContractSigned, FriendlyNoSent, FileClosed], initial: TeamLeadReading },
) {}

export class Hiring extends Core.Actor<Hiring>()("Hiring", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("WE_WANT_TO_MEET"),
    Core.Message.make("NOT_FOR_US"),
    Core.Message.make("YES_AFTER_INTERVIEW"),
    Core.Message.make("NO_AFTER_INTERVIEW"),
    Core.Message.make("REFERENCE_ANSWERED", { payload: { isBad: Schema.Boolean } }),
    Core.Message.make("WE_GO_ON"),
    Core.Message.make("WE_STOP_HERE"),
    Core.Message.make("SALARY_WORKED_OUT", { payload: offer }),
    Core.Message.make("BOTH_DONE"),
    Core.Message.make("NO_ANSWER_YET"),
    Core.Message.make("STILL_NO_ANSWER"),
    Core.Message.make("ACCEPTED"),
    Core.Message.make("DECLINED"),
    Core.Message.make("MANAGING_DIRECTOR_SIGNED"),
    Core.Message.make("CANDIDATE_SIGNED"),
    Core.Message.make("PULLED_OUT"),
  ),
}) {}

const chart = Hiring.statechart({
  state: HiringState,
  transitions: [
    Core.transition({ from: TeamLeadReading, tag: "WE_WANT_TO_MEET", to: InterviewArranged }),
    Core.transition({ from: TeamLeadReading, tag: "NOT_FOR_US", to: FriendlyNoSent }),
    Core.transition({ from: InterviewArranged, tag: "YES_AFTER_INTERVIEW", to: PreparingOffer }),
    Core.transition({ from: InterviewArranged, tag: "NO_AFTER_INTERVIEW", to: FriendlyNoSent }),
    Core.transition({
      from: RingingReferences,
      tag: "REFERENCE_ANSWERED",
      to: [ManagingDirectorDeciding, RingingReferences, ReferencesDone],
      description: {
        ManagingDirectorDeciding: { "Is the reference good?": "no" },
        RingingReferences: { "Is the reference good?": "yes", "Have both people been rung?": "no" },
        Done: { "Is the reference good?": "yes", "Have both people been rung?": "yes" },
      },
    }),
    Core.transition({
      from: ManagingDirectorDeciding,
      tag: "WE_GO_ON",
      to: [RingingReferences, ReferencesDone],
      description: {
        RingingReferences: { "Have both people been rung?": "no" },
        Done: { "Have both people been rung?": "yes" },
      },
    }),
    Core.transition({ from: ManagingDirectorDeciding, tag: "WE_STOP_HERE", to: FriendlyNoSent }),
    Core.transition({
      from: FinanceDirectorWorkingOutSalary,
      tag: "SALARY_WORKED_OUT",
      to: SalaryDone,
    }),
    Core.transition({
      from: [ReferencesDone, SalaryDone],
      tag: "BOTH_DONE",
      after: 0,
      to: OfferOut,
    }),
    // Five working days are a week: two days until the call and five after it.
    Core.transition({ from: OfferOut, tag: "NO_ANSWER_YET", after: "2 days", to: CandidateRung }),
    Core.transition({
      from: CandidateRung,
      tag: "STILL_NO_ANSWER",
      after: "5 days",
      to: FileClosed,
    }),
    ...([OfferOut, CandidateRung] as const).flatMap((from) => [
      Core.transition({ from, tag: "ACCEPTED", to: ManagingDirectorSigning }),
      Core.transition({ from, tag: "DECLINED", to: FileClosed }),
    ]),
    Core.transition({
      from: ManagingDirectorSigning,
      tag: "MANAGING_DIRECTOR_SIGNED",
      to: CandidateSigning,
    }),
    Core.transition({ from: CandidateSigning, tag: "CANDIDATE_SIGNED", to: ContractSigned }),
    ...open.map((from) => Core.transition({ from, tag: "PULLED_OUT", to: FileClosed })),
  ],
});

export const initial = new TeamLeadReading();
const ringNext = ({ state }: { readonly state: Pick<RingingReferences, "person"> }) =>
  state.person === 1 ? new RingingReferences({ person: 2 }) : new ReferencesDone();
export const machine = chart.implement({
  reducers: {
    WE_WANT_TO_MEET: () => new InterviewArranged(),
    NOT_FOR_US: () => new FriendlyNoSent(),
    YES_AFTER_INTERVIEW: () =>
      new PreparingOffer({ References: new RingingReferences({ person: 1 }) }),
    NO_AFTER_INTERVIEW: () => new FriendlyNoSent(),
    REFERENCE_ANSWERED: ({ state, payload }) =>
      payload.isBad ? new ManagingDirectorDeciding({ person: state.person }) : ringNext({ state }),
    WE_GO_ON: ringNext,
    WE_STOP_HERE: () => new FriendlyNoSent(),
    SALARY_WORKED_OUT: ({ payload }) => new SalaryDone(payload),
    BOTH_DONE: ({ state: [, { salary }] }) => new OfferOut({ salary }),
    NO_ANSWER_YET: ({ state: { salary } }) => new CandidateRung({ salary }),
    STILL_NO_ANSWER: () => new FileClosed(),
    ACCEPTED: ({ state: { salary } }) => new ManagingDirectorSigning({ salary }),
    DECLINED: () => new FileClosed(),
    MANAGING_DIRECTOR_SIGNED: ({ state: { salary } }) => new CandidateSigning({ salary }),
    CANDIDATE_SIGNED: ({ state: { salary } }) => new ContractSigned({ salary }),
    PULLED_OUT: () => new FileClosed(),
  },
});
