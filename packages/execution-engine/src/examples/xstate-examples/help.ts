import * as Core from "../../core.ts";

class Hidden extends Core.State<Hidden>()("hidden", {}) {}
class Shown extends Core.State<Shown>()("shown", {}) {}

class HelpState extends Core.State<HelpState>()(
  "HelpState",
  {},
  { states: [Hidden, Shown], initial: Hidden },
) {}

class Help extends Core.Program<Help>()("Help", {
  incoming: Core.MessageGroup.make(Core.Message.make("toggle")),
}) {}

const chart = Help.statechart({
  state: HelpState,
  transitions: [
    Core.transition({ from: Hidden, tag: "toggle", to: Shown }),
    Core.transition({ from: Shown, tag: "toggle", to: Hidden }),
  ],
});

export const initial = new Hidden();
export const machine = chart.implement({
  reducers: {
    toggle: ({ state }) => (state._tag === "hidden" ? new Shown() : new Hidden()),
  },
});
