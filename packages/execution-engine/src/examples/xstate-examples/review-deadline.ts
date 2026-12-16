import * as Core from "../../core.ts";

class Pending extends Core.State<Pending>()("pending", {}) {}
class Approved extends Core.State<Approved>()("approved", {}) {}
class Expired extends Core.State<Expired>()("expired", {}) {}

class ReviewDeadlineState extends Core.State<ReviewDeadlineState>()(
  "ReviewDeadlineState",
  {},
  { states: [Pending, Approved, Expired], initial: Pending },
) {}

class ReviewDeadline extends Core.Program<ReviewDeadline>()("ReviewDeadline", {
  incoming: Core.MessageGroup.make(Core.Message.make("APPROVE"), Core.Message.make("expire")),
  onDone: [Approved, Expired],
}) {}

const chart = ReviewDeadline.statechart({
  state: ReviewDeadlineState,
  transitions: [
    Core.transition({ from: Pending, tag: "APPROVE", to: Approved }),
    Core.transition({ from: Pending, tag: "expire", to: Expired, after: 30000 }),
  ],
});

export const initial = new Pending();
export const machine = chart.implement({
  reducers: {
    APPROVE: () => new Approved(),
    expire: () => new Expired(),
  },
});
