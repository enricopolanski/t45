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
class Failed extends Core.State<Failed>()("failed", { error: Schema.String }) {}

class HumanReviewState extends Core.State<HumanReviewState>()(
  "HumanReviewState",
  {},
  {
    states: [Starting, Proposing, AwaitingApproval, Executing, Done, Escalated, Abandoned, Failed],
    initial: Starting,
  },
) {}

class Propose extends Core.Program<Propose>()("Propose", {
  input: Proposing,
  outgoing: Core.MessageGroup.make(Core.Message.make("proposed", { payload: fields })),
}) {}

class Execute extends Core.Program<Execute>()("Execute", {
  input: Executing,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("executed", { payload: { outcome: Schema.String } }),
  ),
}) {}

class HumanReview extends Core.Actor<HumanReview>()("HumanReview", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("edit", { payload: { args: Schema.String } }),
    Core.Message.make("approve"),
    Core.Message.make("reject", { payload: { reason: Schema.String } }),
    Core.Message.make("reviewWindow"),
  ),
}) {}

const chart = HumanReview.statechart({
  state: HumanReviewState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Proposing, triggers: Propose }),
    Core.transition({ from: Proposing, tag: "proposed", to: AwaitingApproval }),
    Core.transition({ from: Proposing, when: Propose.Stopped, to: Failed }),
    Core.transition({ from: AwaitingApproval, tag: "edit", to: AwaitingApproval }),
    Core.transition({ from: AwaitingApproval, tag: "approve", to: Executing, triggers: Execute }),
    Core.transition({ from: AwaitingApproval, tag: "reject", to: Abandoned }),
    Core.transition({ from: AwaitingApproval, tag: "reviewWindow", to: Escalated, after: 1500 }),
    Core.transition({ from: Executing, tag: "executed", to: Done }),
    Core.transition({ from: Executing, when: Execute.Stopped, to: Failed }),
  ],
});

export const initial = new Starting({ goal: "request a receipt" });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Proposing({ goal: state.goal }),
    proposed: ({ payload }) => new AwaitingApproval(payload),
    Propose: {
      Stopped: ({ payload }) =>
        new Failed({ error: payload._tag === "Failed" ? payload.error : payload._tag }),
    },
    edit: ({ state, payload }) => new AwaitingApproval({ ...state, args: payload.args }),
    approve: ({ state }) => new Executing({ tool: state.tool, args: state.args }),
    reject: ({ state, payload }) =>
      new Abandoned({ tool: state.tool, args: state.args, outcome: "rejected: " + payload.reason }),
    reviewWindow: ({ state }) => new Escalated({ tool: state.tool, args: state.args }),
    executed: ({ state, payload }) =>
      new Done({ tool: state.tool, args: state.args, outcome: payload.outcome }),
    Execute: {
      Stopped: ({ payload }) =>
        new Failed({ error: payload._tag === "Failed" ? payload.error : payload._tag }),
    },
  },
  programs: {
    Propose: ({ input, emit }) =>
      Effect.andThen(Effect.sleep(150), emit.proposed({ tool: "send_email", args: input.goal })),
    Execute: ({ emit }) =>
      Effect.andThen(Effect.sleep(150), emit.executed({ outcome: "executed (mock receipt)" })),
  },
});
