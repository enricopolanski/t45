import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Green extends Core.State<Green>()("green", { cycles: Schema.Number }) {}
class Yellow extends Core.State<Yellow>()("yellow", { cycles: Schema.Number }) {}
class Red extends Core.State<Red>()("red", { cycles: Schema.Number }) {}

class TrafficCycleState extends Core.State<TrafficCycleState>()(
  "TrafficCycleState",
  {},
  { states: [Green, Yellow, Red], initial: Green },
) {}

class TrafficCycle extends Core.Program<TrafficCycle>()("TrafficCycle", {
  incoming: Core.MessageGroup.make(Core.Message.make("TIMER")),
}) {}

const chart = TrafficCycle.statechart({
  state: TrafficCycleState,
  transitions: [
    Core.transition({ from: Green, tag: "TIMER", to: Yellow }),
    Core.transition({ from: Yellow, tag: "TIMER", to: Red }),
    Core.transition({ from: Red, tag: "TIMER", to: Green }),
  ],
});

export const initial = new Green({ cycles: 0 });
export const machine = chart.implement({
  reducers: {
    TIMER: ({ state }) => {
      const { cycles } = state;
      switch (state._tag) {
        case "green":
          return new Yellow({ cycles });
        case "yellow":
          return new Red({ cycles });
        case "red":
          return new Green({ cycles: cycles + 1 });
      }
    },
  },
});
