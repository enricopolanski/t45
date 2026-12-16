import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Counter extends Core.State<Counter>()("counter", { count: Schema.Number }) {}

class GuiCount extends Core.Program<GuiCount>()("GuiCount", {
  incoming: Core.MessageGroup.make(Core.Message.make("INCREMENT")),
}) {}

const chart = GuiCount.statechart({
  state: Counter,
  transitions: [Core.transition({ from: Counter, tag: "INCREMENT", to: Counter })],
});

export const initial = new Counter({ count: 0 });
export const machine = chart.implement({
  reducers: {
    INCREMENT: ({ state }) => new Counter({ count: state.count + 1 }),
  },
});
