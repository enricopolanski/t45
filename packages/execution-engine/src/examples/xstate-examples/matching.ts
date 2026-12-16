import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Pending extends Core.State<Pending>()("pending", {}) {}
class Approved extends Core.State<Approved>()("approved", { reviewer: Schema.String }) {}

class MatchingState extends Core.State<MatchingState>()(
  "MatchingState",
  {},
  { states: [Pending, Approved], initial: Pending },
) {}

class Matching extends Core.Program<Matching>()("Matching", {
  incoming: Core.MessageGroup.make(Core.Message.make("APPROVE")),
  onDone: [Approved],
}) {}

const chart = Matching.statechart({
  state: MatchingState,
  transitions: [Core.transition({ from: Pending, tag: "APPROVE", to: Approved })],
});

export const initial = new Pending();
export const machine = chart.implement({
  reducers: {
    APPROVE: () => new Approved({ reviewer: "Ada" }),
  },
});
