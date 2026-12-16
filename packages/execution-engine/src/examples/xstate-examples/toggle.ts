import * as Core from "../../core.ts";

class Inactive extends Core.State<Inactive>()("inactive", {}) {}
class Active extends Core.State<Active>()("active", {}) {}

class ToggleState extends Core.State<ToggleState>()(
  "ToggleState",
  {},
  { states: [Inactive, Active], initial: Inactive },
) {}

class Toggle extends Core.Program<Toggle>()("Toggle", {
  incoming: Core.MessageGroup.make(Core.Message.make("toggle")),
}) {}

const chart = Toggle.statechart({
  state: ToggleState,
  transitions: [
    Core.transition({ from: Inactive, tag: "toggle", to: Active }),
    Core.transition({ from: Active, tag: "toggle", to: Inactive }),
  ],
});

export const initial = new Inactive();
export const machine = chart.implement({
  reducers: {
    toggle: ({ state }) => (state._tag === "inactive" ? new Active() : new Inactive()),
  },
});
