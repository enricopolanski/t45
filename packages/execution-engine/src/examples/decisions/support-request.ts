import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

// A customer asks for help. The assistant answers, and answers again while the customer isn't
// helped, up to three times. Then a colleague takes over.

const request = { question: Schema.String, answers: Schema.Number };
export class WaitForQuestion extends Core.State<WaitForQuestion>()("WaitForQuestion", {}) {}
export class Answering extends Core.State<Answering>()("Answering", request) {}
export class WaitingForCustomer extends Core.State<WaitingForCustomer>()("WaitingForCustomer", {
  ...request,
  answer: Schema.String,
}) {}
export class WithColleague extends Core.State<WithColleague>()("WithColleague", request) {}
export class Solved extends Core.State<Solved>()("Solved", { answers: Schema.Number }) {}

class SupportRequestState extends Core.State<SupportRequestState>()(
  "SupportRequestState",
  {},
  {
    states: [WaitForQuestion, Answering, WaitingForCustomer, WithColleague, Solved],
    initial: WaitForQuestion,
  },
) {}

export class Assistant extends Core.Program<Assistant>()("Assistant", {
  input: Answering,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("ANSWERED", { payload: { answer: Schema.String } }),
    Core.Message.make("DOES_NOT_KNOW"),
  ),
}) {}

export class SupportRequest extends Core.Actor<SupportRequest>()("SupportRequest", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("QUESTION_RECEIVED", { payload: { question: Schema.String } }),
    Core.Message.make("THAT_HELPED"),
    Core.Message.make("STILL_NOT_WORKING", { payload: { details: Schema.String } }),
    Core.Message.make("CLOSE"),
  ),
}) {}

const chart = SupportRequest.statechart({
  state: SupportRequestState,
  transitions: [
    Core.transition({
      from: WaitForQuestion,
      tag: "QUESTION_RECEIVED",
      to: Answering,
      triggers: Assistant,
    }),
    Core.transition({ from: Answering, tag: "ANSWERED", to: WaitingForCustomer }),
    Core.transition({ from: Answering, tag: "DOES_NOT_KNOW", to: WithColleague }),
    Core.transition({ from: Answering, when: Assistant.Stopped, to: WithColleague }),
    Core.transition({ from: WaitingForCustomer, tag: "THAT_HELPED", to: Solved }),
    Core.transition({
      from: WaitingForCustomer,
      tag: "STILL_NOT_WORKING",
      to: Answering,
      triggers: Assistant,
      description: { Answering: { "Has it answered fewer than 3 times?": "yes" } },
    }),
    Core.transition({
      from: WaitingForCustomer,
      tag: "STILL_NOT_WORKING",
      to: WithColleague,
      description: { WithColleague: { "Has it answered fewer than 3 times?": "no" } },
    }),
    Core.transition({ from: WithColleague, tag: "CLOSE", to: Solved }),
  ],
});

export const initial = new WaitForQuestion();
const handOver = ({ state: { question, answers } }: { state: Answering | WaitingForCustomer }) =>
  new WithColleague({ question, answers });
export const machine = chart.implement({
  reducers: {
    QUESTION_RECEIVED: ({ payload }) => new Answering({ ...payload, answers: 0 }),
    ANSWERED: ({ state: { question, answers }, payload }) =>
      new WaitingForCustomer({ question, answers: answers + 1, ...payload }),
    DOES_NOT_KNOW: handOver,
    Assistant: { Stopped: handOver },
    THAT_HELPED: ({ state }) => new Solved({ answers: state.answers }),
    STILL_NOT_WORKING: ({ state, payload }) => {
      const { question, answers } = state;
      return answers < 3
        ? new Answering({ question: `${question}\n${payload.details}`, answers })
        : handOver({ state });
    },
    CLOSE: ({ state }) => new Solved({ answers: state.answers }),
  },
  programs: {
    Assistant: ({ input, emit }) => emit.ANSWERED({ answer: `About "${input.question}"…` }),
  },
});
