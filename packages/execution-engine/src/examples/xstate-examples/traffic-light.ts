import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { cycles: Schema.Number, pedestrianWaiting: Schema.Boolean };

function lights({ cycles, pedestrianWaiting }: Green | Red | Yellow | Fault) {
  return { cycles, pedestrianWaiting };
}
class Green extends Core.State<Green>()("green", fields) {}
class Yellow extends Core.State<Yellow>()("yellow", fields) {}
class Red extends Core.State<Red>()("red", fields) {}

class On extends Core.State<On>()("on", {}) {}
class Off extends Core.State<Off>()("off", {}) {}
class Lamp extends Core.State<Lamp>()("lamp", {}, { states: [On, Off], initial: On }) {}

class Silent extends Core.State<Silent>()("silent", {}) {}
class Beeping extends Core.State<Beeping>()("beeping", {}) {}
class Buzzer extends Core.State<Buzzer>()(
  "buzzer",
  {},
  { states: [Silent, Beeping], initial: Silent },
) {}

export class Fault extends Core.State<Fault>()("fault", fields, { parallel: [Lamp, Buzzer] }) {}
class Operating extends Core.State<Operating>()(
  "operating",
  {},
  { states: [Green, Yellow, Red], initial: Green },
) {}
class TrafficLightState extends Core.State<TrafficLightState>()(
  "trafficLight",
  {},
  { states: [Operating, Fault], initial: Operating },
) {}

class TrafficLight extends Core.Program<TrafficLight>()("TrafficLight", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("pedestrianRequest"),
    Core.Message.make("fault"),
    Core.Message.make("reset"),
    Core.Message.make("greenDuration"),
    Core.Message.make("yellowDuration"),
    Core.Message.make("redDuration"),
    Core.Message.make("flash"),
    Core.Message.make("beep"),
  ),
}) {}

const chart = TrafficLight.statechart({
  state: TrafficLightState,
  transitions: [
    Core.transition({ from: Green, tag: "pedestrianRequest", to: Yellow }),
    Core.transition({ from: Green, tag: "greenDuration", to: Yellow, after: 6000 }),
    Core.transition({ from: Yellow, tag: "yellowDuration", to: Red, after: 2000 }),
    Core.transition({ from: Red, tag: "redDuration", to: Green, after: 5000 }),
    Core.transition({ from: Green, tag: "fault", to: Fault }),
    Core.transition({ from: Yellow, tag: "fault", to: Fault }),
    Core.transition({ from: Red, tag: "fault", to: Fault }),
    Core.transition({ from: On, tag: "flash", to: Off, after: 500 }),
    Core.transition({ from: Off, tag: "flash", to: On, after: 500 }),
    Core.transition({ from: Silent, tag: "beep", to: Beeping, after: 800 }),
    Core.transition({ from: Beeping, tag: "beep", to: Silent, after: 800 }),
    Core.transition({ from: Fault, tag: "reset", to: Green }),
  ],
});

export const initial = new Green({ cycles: 0, pedestrianWaiting: false });
export const machine = chart.implement({
  reducers: {
    pedestrianRequest: ({ state }) => new Yellow({ cycles: state.cycles, pedestrianWaiting: true }),
    greenDuration: ({ state }) => new Yellow(lights(state)),
    yellowDuration: ({ state }) => new Red({ cycles: state.cycles + 1, pedestrianWaiting: false }),
    redDuration: ({ state }) => new Green(lights(state)),
    fault: ({ state }) => new Fault(lights(state)),
    flash: ({ state }) => (state._tag === "on" ? new Off() : new On()),
    beep: ({ state }) => (state._tag === "silent" ? new Beeping() : new Silent()),
    reset: ({ state }) => new Green(lights(state)),
  },
});
