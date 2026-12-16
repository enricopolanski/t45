import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { tool: Schema.String, args: Schema.String };
class Starting extends Core.State<Starting>()("starting", { goal: Schema.String }) {}
class Proposing extends Core.State<Proposing>()("proposing", { goal: Schema.String }) {}
export class AwaitingApproval extends Core.State<AwaitingApproval>()("awaitingApproval", fields) {}
class Executing extends Core.State<Executing>()("executing", fields) {}
export class Done extends Core.State<Done>()("done", { ...fields, outcome: Schema.String }) {}
class Escalated extends Core.State<Escalated>()("escalated", fields) {}
class Abandoned extends Core.State<Abandoned>()("abandoned", {
  ...fields,
  outcome: Schema.String,
}) {}

class HumanReviewState extends Core.State<HumanReviewState>()(
  "HumanReviewState",
  {},
  {
    states: [Starting, Proposing, AwaitingApproval, Executing, Done, Escalated, Abandoned],
    initial: Starting,
  },
) {}

class Propose extends Core.Program<Propose>()("Propose", {
  input: Proposing,
  onDone: [AwaitingApproval],
}) {}

class Execute extends Core.Program<Execute>()("Execute", { input: Executing, onDone: [Done] }) {}

const propose = Core.invoke(Propose, { onDone: { awaitingApproval: AwaitingApproval } });

const execute = Core.invoke(Execute, { onDone: { done: Done } });

class HumanReview extends Core.Program<HumanReview>()("HumanReview", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("edit", { payload: { args: Schema.String } }),
    Core.Message.make("approve"),
    Core.Message.make("reject", { payload: { reason: Schema.String } }),
    Core.Message.make("reviewWindow"),
  ),
  onDone: [Done, Escalated, Abandoned],
}) {}

const chart = HumanReview.statechart({
  state: HumanReviewState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Proposing, triggers: propose }),
    Core.transition({ from: AwaitingApproval, tag: "edit", to: AwaitingApproval }),
    Core.transition({ from: AwaitingApproval, tag: "approve", to: Executing, triggers: execute }),
    Core.transition({ from: AwaitingApproval, tag: "reject", to: Abandoned }),
    Core.transition({ from: AwaitingApproval, tag: "reviewWindow", to: Escalated, after: 1500 }),
  ],
});

export const initial = new Starting({ goal: "request a receipt" });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Proposing({ goal: state.goal }),
    Propose: { onDone: { awaitingApproval: ({ payload }) => payload } },
    Execute: { onDone: { done: ({ payload }) => payload } },
    edit: ({ state, payload }) => new AwaitingApproval({ ...state, args: payload.args }),
    approve: ({ state }) => new Executing({ tool: state.tool, args: state.args }),
    reject: ({ state, payload }) =>
      new Abandoned({ tool: state.tool, args: state.args, outcome: "rejected: " + payload.reason }),
    reviewWindow: ({ state }) => new Escalated({ tool: state.tool, args: state.args }),
  },
  programs: {
    Propose: ({ input }) =>
      Effect.as(Effect.sleep(150), new AwaitingApproval({ tool: "send_email", args: input.goal })),
    Execute: ({ input }) =>
      Effect.as(
        Effect.sleep(150),
        new Done({ tool: input.tool, args: input.args, outcome: "executed (mock receipt)" }),
      ),
  },
});
