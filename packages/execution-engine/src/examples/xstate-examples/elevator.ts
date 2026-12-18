import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { currentFloor: Schema.Number, queue: Schema.Array(Schema.Number) };

function close({ currentFloor, queue }: DoorsOpen) {
  return queue.length
    ? new Moving({ currentFloor, queue })
    : new DoorsClosed({ currentFloor, queue });
}
class DoorsClosed extends Core.State<DoorsClosed>()("doorsClosed", fields) {}
class Moving extends Core.State<Moving>()("moving", fields) {}
class DoorsOpen extends Core.State<DoorsOpen>()("doorsOpen", fields) {}

class ElevatorState extends Core.State<ElevatorState>()(
  "ElevatorState",
  {},
  { states: [DoorsClosed, Moving, DoorsOpen], initial: DoorsClosed },
) {}

class Travel extends Core.Program<Travel>()("Travel", {
  outgoing: Core.MessageGroup.make(Core.Message.make("travelTime")),
}) {}

class Elevator extends Core.Actor<Elevator>()("Elevator", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("call", { payload: { floor: Schema.Number } }),
    Core.Message.make("closeDoors"),
    Core.Message.make("doorsCloseDelay"),
  ),
}) {}

const chart = Elevator.statechart({
  state: ElevatorState,
  transitions: [
    Core.transition({ from: DoorsClosed, tag: "call", to: Moving, triggers: Travel }),
    Core.transition({ from: DoorsClosed, tag: "call", to: DoorsOpen }),
    Core.transition({ from: Moving, tag: "call", to: Moving }),
    Core.transition({ from: DoorsOpen, tag: "call", to: DoorsOpen }),
    Core.transition({ from: Moving, tag: "travelTime", to: [Moving, DoorsOpen] }),
    Core.transition({ from: Moving, when: Travel.Stopped, to: DoorsClosed }),
    Core.transition({ from: DoorsOpen, tag: "closeDoors", to: Moving, triggers: Travel }),
    Core.transition({ from: DoorsOpen, tag: "closeDoors", to: DoorsClosed }),
    Core.transition({
      from: DoorsOpen,
      tag: "doorsCloseDelay",
      to: Moving,
      after: 3000,
      triggers: Travel,
    }),
    Core.transition({ from: DoorsOpen, tag: "doorsCloseDelay", to: DoorsClosed, after: 3000 }),
  ],
});

export const initial = new DoorsClosed({ currentFloor: 1, queue: [] });
export const machine = chart.implement({
  reducers: {
    call: ({ state, payload }) => {
      const { floor } = payload;
      const { queue, currentFloor } = state;
      if (floor === currentFloor)
        return state._tag === "doorsClosed" ? new DoorsOpen({ currentFloor, queue }) : state;
      const data = { currentFloor, queue: queue.includes(floor) ? queue : [...queue, floor] };
      return state._tag === "doorsOpen" ? new DoorsOpen(data) : new Moving(data);
    },
    closeDoors: ({ state }) => close(state),
    doorsCloseDelay: ({ state }) => close(state),
    travelTime: ({ state }) => {
      const [target, ...queue] = state.queue;
      if (target === undefined) return state;
      const currentFloor = state.currentFloor + Math.sign(target - state.currentFloor);
      return target === currentFloor
        ? new DoorsOpen({ currentFloor, queue })
        : new Moving({ ...state, currentFloor });
    },
    Travel: {
      Stopped: ({ state: { currentFloor, queue } }) => new DoorsClosed({ currentFloor, queue }),
    },
  },
  programs: {
    Travel: ({ emit }) => Effect.forever(Effect.andThen(Effect.sleep(900), emit.travelTime())),
  },
});
