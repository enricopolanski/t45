import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Idle extends Core.State<Idle>()("idle", {}) {}
class Clarifying extends Core.State<Clarifying>()("clarifying", {}) {}
class Retrieving extends Core.State<Retrieving>()("retrieving", {}) {}
class Answering extends Core.State<Answering>()("answering", {}) {}
class Done extends Core.State<Done>()("done", {
  retrieved: Schema.Boolean,
  answered: Schema.Boolean,
}) {}

class EvalHarnessState extends Core.State<EvalHarnessState>()(
  "EvalHarnessState",
  {},
  { states: [Idle, Clarifying, Retrieving, Answering, Done], initial: Idle },
) {}

class EvalHarness extends Core.Program<EvalHarness>()("EvalHarness", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("ask", { payload: { question: Schema.String } }),
    Core.Message.make("clarify"),
    Core.Message.make("retrieved"),
    Core.Message.make("answer"),
    Core.Message.make("abort"),
  ),
  onDone: [Done],
}) {}

const chart = EvalHarness.statechart({
  state: EvalHarnessState,
  transitions: [
    Core.transition({ from: Idle, tag: "ask", to: [Clarifying, Retrieving] }),
    Core.transition({ from: Clarifying, tag: "clarify", to: Retrieving }),
    Core.transition({ from: Clarifying, tag: "abort", to: Done }),
    Core.transition({ from: Retrieving, tag: "abort", to: Done }),
    Core.transition({ from: Retrieving, tag: "retrieved", to: Answering }),
    Core.transition({ from: Answering, tag: "answer", to: Done }),
  ],
});

export const initial = new Idle();
export const machine = chart.implement({
  reducers: {
    ask: ({ payload }) => (payload.question.length < 5 ? new Clarifying() : new Retrieving()),
    clarify: () => new Retrieving(),
    retrieved: () => new Answering(),
    answer: () => new Done({ retrieved: true, answered: true }),
    abort: () => new Done({ retrieved: false, answered: false }),
  },
});
