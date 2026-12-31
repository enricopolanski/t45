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
/** The clock or the cancellation broke, so a person has to look at the order. */
class Broken extends Core.State<Broken>()("broken", { orderId: Schema.String }) {}

class DeadlineState extends Core.State<DeadlineState>()(
  "DeadlineState",
  {},
  {
    states: [Starting, AwaitingConfirmation, Completed, Cancelling, Cancelled, Broken],
    initial: Starting,
  },
) {}

class DeadlineClock extends Core.Program<DeadlineClock>()("DeadlineClock", {}) {}

class CancelOrder extends Core.Program<CancelOrder>()("CancelOrder", { input: Cancelling }) {}

class Deadline extends Core.Actor<Deadline>()("Deadline", {
  incoming: Core.MessageGroup.make(Core.Message.make("confirm"), Core.Message.make("ship")),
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
      when: DeadlineClock.Ended,
      to: Cancelling,
      triggers: CancelOrder,
    }),
    Core.transition({ from: AwaitingConfirmation, when: DeadlineClock.Stopped, to: Broken }),
    Core.transition({ from: Cancelling, when: CancelOrder.Ended, to: Cancelled }),
    Core.transition({ from: Cancelling, when: CancelOrder.Stopped, to: Broken }),
  ],
});

export const initial = new Starting({ orderId: "order-1" });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new AwaitingConfirmation({ orderId: state.orderId, confirmed: false }),
    confirm: ({ state }) => new AwaitingConfirmation({ ...state, confirmed: true }),
    ship: ({ state }) => (state.confirmed ? new Completed({ orderId: state.orderId }) : state),
    DeadlineClock: {
      Ended: ({ state }) => new Cancelling({ orderId: state.orderId }),
      Stopped: ({ state }) => new Broken({ orderId: state.orderId }),
    },
    CancelOrder: {
      Ended: ({ state }) => new Cancelled({ orderId: state.orderId }),
      Stopped: ({ state }) => new Broken({ orderId: state.orderId }),
    },
  },
  programs: {
    DeadlineClock: () => Effect.sleep(2000),
    CancelOrder: () => Effect.sleep(200),
  },
});
