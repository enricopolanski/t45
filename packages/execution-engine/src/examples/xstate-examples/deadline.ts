import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Starting extends Core.State<Starting>()("starting", { orderId: Schema.String }) {}
class AwaitingConfirmation extends Core.State<AwaitingConfirmation>()("awaitingConfirmation", {
  orderId: Schema.String,
  confirmed: Schema.Boolean,
}) {}
class Completed extends Core.State<Completed>()("completed", { orderId: Schema.String }) {}
class Cancelling extends Core.State<Cancelling>()("cancelling", { orderId: Schema.String }) {}
export class Cancelled extends Core.State<Cancelled>()("cancelled", { orderId: Schema.String }) {}

class DeadlineState extends Core.State<DeadlineState>()(
  "DeadlineState",
  {},
  { states: [Starting, AwaitingConfirmation, Completed, Cancelling, Cancelled], initial: Starting },
) {}

class DeadlineClock extends Core.Program<DeadlineClock>()("DeadlineClock", {
  outgoing: Core.MessageGroup.make(Core.Message.make("deadline")),
}) {}

class CancelOrder extends Core.Program<CancelOrder>()("CancelOrder", {
  input: Cancelling,
  onDone: [Cancelled],
}) {}

const cancelOrder = Core.invoke(CancelOrder, { onDone: { cancelled: Cancelled } });

class Deadline extends Core.Program<Deadline>()("Deadline", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("confirm"),
    Core.Message.make("ship"),
    Core.Message.make("deadline"),
  ),
  onDone: [Completed, Cancelled],
}) {}

const chart = Deadline.statechart({
  state: DeadlineState,
  start: "begin",
  transitions: [
    Core.transition({
      from: Starting,
      tag: "begin",
      to: AwaitingConfirmation,
      triggers: DeadlineClock,
    }),
    Core.transition({ from: AwaitingConfirmation, tag: "confirm", to: AwaitingConfirmation }),
    Core.transition({
      from: AwaitingConfirmation,
      tag: "ship",
      to: [AwaitingConfirmation, Completed],
    }),
    Core.transition({
      from: AwaitingConfirmation,
      tag: "deadline",
      to: Cancelling,
      triggers: cancelOrder,
    }),
  ],
});

export const initial = new Starting({ orderId: "order-1" });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new AwaitingConfirmation({ orderId: state.orderId, confirmed: false }),
    confirm: ({ state }) => new AwaitingConfirmation({ ...state, confirmed: true }),
    ship: ({ state }) => (state.confirmed ? new Completed({ orderId: state.orderId }) : state),
    deadline: ({ state }) => new Cancelling({ orderId: state.orderId }),
    CancelOrder: { onDone: { cancelled: ({ payload }) => payload } },
  },
  programs: {
    DeadlineClock: ({ emit }) => Effect.andThen(Effect.sleep(2000), emit.deadline()),
    CancelOrder: ({ input }) =>
      Effect.as(Effect.sleep(200), new Cancelled({ orderId: input.orderId })),
  },
});
