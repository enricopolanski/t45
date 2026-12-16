import * as Core from "../../core.ts";

class Pending extends Core.State<Pending>()("pending", {}) {}
class Approved extends Core.State<Approved>()("approved", {}) {}

class ReviewStatusState extends Core.State<ReviewStatusState>()(
  "ReviewStatusState",
  {},
  { states: [Pending, Approved], initial: Pending },
) {}

class ReviewStatus extends Core.Program<ReviewStatus>()("ReviewStatus", {
  incoming: Core.MessageGroup.make(Core.Message.make("APPROVE")),
}) {}

const chart = ReviewStatus.statechart({
  state: ReviewStatusState,
  transitions: [Core.transition({ from: Pending, tag: "APPROVE", to: Approved })],
});

export const initial = new Pending();
export const machine = chart.implement({
  reducers: {
    APPROVE: () => new Approved(),
  },
});
