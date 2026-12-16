import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Off extends Core.State<Off>()("off", { onCount: Schema.Number }) {}
class On extends Core.State<On>()("on", { onCount: Schema.Number }) {}

class CountedToggleState extends Core.State<CountedToggleState>()(
  "CountedToggleState",
  {},
  { states: [Off, On], initial: Off },
) {}

class CountedToggle extends Core.Program<CountedToggle>()("CountedToggle", {
  incoming: Core.MessageGroup.make(Core.Message.make("toggle")),
}) {}

const chart = CountedToggle.statechart({
  state: CountedToggleState,
  transitions: [
    Core.transition({ from: Off, tag: "toggle", to: On }),
    Core.transition({ from: On, tag: "toggle", to: Off }),
  ],
});

export const initial = new Off({ onCount: 0 });
export const machine = chart.implement({
  reducers: {
    toggle: ({ state }) =>
      state._tag === "off"
        ? new On({ onCount: state.onCount + 1 })
        : new Off({ onCount: state.onCount }),
  },
});
