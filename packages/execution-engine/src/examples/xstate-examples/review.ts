import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Pending extends Core.State<Pending>()("pending", {}) {}
class Approved extends Core.State<Approved>()("approved", { approved: Schema.Literal(true) }) {}

class ReviewState extends Core.State<ReviewState>()(
  "ReviewState",
  {},
  { states: [Pending, Approved], initial: Pending },
) {}

class Review extends Core.Program<Review>()("Review", {
  incoming: Core.MessageGroup.make(Core.Message.make("APPROVE")),
  onDone: [Approved],
}) {}

const chart = Review.statechart({
  state: ReviewState,
  transitions: [Core.transition({ from: Pending, tag: "APPROVE", to: Approved })],
});

export const initial = new Pending();
export const machine = chart.implement({
  reducers: {
    APPROVE: () => new Approved({ approved: true }),
  },
});
