import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Off extends Core.State<Off>()("off", { onCount: Schema.Number }) {}
class On extends Core.State<On>()("on", { onCount: Schema.Number }) {}

class TimedToggleState extends Core.State<TimedToggleState>()(
  "TimedToggleState",
  {},
  { states: [Off, On], initial: Off },
) {}

class Countdown extends Core.Program<Countdown>()("Countdown", {}) {}

class TimedToggle extends Core.Actor<TimedToggle>()("TimedToggle", {
  incoming: Core.MessageGroup.make(Core.Message.make("toggle"), Core.Message.make("keepOn")),
}) {}

const chart = TimedToggle.statechart({
  state: TimedToggleState,
  transitions: [
    Core.transition({ from: Off, tag: "toggle", to: On, triggers: Countdown }),
    Core.transition({ from: On, tag: "toggle", to: Off }),
    Core.transition({ from: On, tag: "keepOn", to: On, triggers: Countdown }),
    Core.transition({ from: On, when: Countdown.Stopped, to: Off }),
  ],
});

export const initial = new Off({ onCount: 0 });
export const machine = chart.implement({
  reducers: {
    toggle: ({ state }) =>
      state._tag === "off"
        ? new On({ onCount: state.onCount + 1 })
        : new Off({ onCount: state.onCount }),
    keepOn: ({ state }) => state,
    Countdown: { Stopped: ({ state }) => new Off({ onCount: state.onCount }) },
  },
  programs: { Countdown: () => Effect.sleep(3000) },
});
