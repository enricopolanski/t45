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

class Countdown extends Core.Program<Countdown>()("Countdown", {
  outgoing: Core.MessageGroup.make(Core.Message.make("autoOff")),
}) {}

class TimedToggle extends Core.Program<TimedToggle>()("TimedToggle", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("toggle"),
    Core.Message.make("keepOn"),
    Core.Message.make("autoOff"),
  ),
}) {}

const chart = TimedToggle.statechart({
  state: TimedToggleState,
  transitions: [
    Core.transition({ from: Off, tag: "toggle", to: On, triggers: Countdown }),
    Core.transition({ from: On, tag: "toggle", to: Off }),
    Core.transition({ from: On, tag: "keepOn", to: On, triggers: Countdown }),
    Core.transition({ from: On, tag: "autoOff", to: Off }),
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
    autoOff: ({ state }) => new Off({ onCount: state.onCount }),
  },
  programs: { Countdown: ({ emit }) => Effect.andThen(Effect.sleep(3000), emit.autoOff()) },
});
