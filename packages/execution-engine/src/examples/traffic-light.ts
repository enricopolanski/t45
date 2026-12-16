import * as Core from "../core.ts";

class Red extends Core.State<Red>()("Red", {}) {}
class Green extends Core.State<Green>()("Green", {}) {}
class Yellow extends Core.State<Yellow>()("Yellow", {}) {}

class TrafficLightState extends Core.State<TrafficLightState>()(
  "TrafficLightState",
  {},
  { states: [Red, Green, Yellow], initial: Red },
) {}

export class TrafficLightActor extends Core.Actor<TrafficLightActor>()(
  "TrafficLightActor",
  {},
  {
    state: TrafficLightState,
    messages: Core.MessageGroup.make(
      Core.Message.make("GO"),
      Core.Message.make("CAUTION"),
      Core.Message.make("STOP"),
    ),
    transitions: [
      Core.transition({ from: Red, tag: "GO", after: "1 second", to: Green }),
      Core.transition({ from: Green, tag: "CAUTION", after: "1 second", to: Yellow }),
      Core.transition({ from: Yellow, tag: "STOP", after: "1 second", to: Red }),
    ],
  },
) {}

export const trafficLight = TrafficLightActor.implement({
  reducers: {
    GO: () => new Green(),
    CAUTION: () => new Yellow(),
    STOP: () => new Red(),
  },
});
