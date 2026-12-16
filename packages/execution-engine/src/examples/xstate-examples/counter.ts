import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Counter extends Core.State<Counter>()("counter", { count: Schema.Number }) {}

class Count extends Core.Program<Count>()("Count", {
  incoming: Core.MessageGroup.make(Core.Message.make("increment"), Core.Message.make("decrement")),
}) {}

const chart = Count.statechart({
  state: Counter,
  transitions: [
    Core.transition({ from: Counter, tag: "increment", to: Counter }),
    Core.transition({ from: Counter, tag: "decrement", to: Counter }),
  ],
});

export const initial = new Counter({ count: 0 });
export const machine = chart.implement({
  reducers: {
    increment: ({ state }) => new Counter({ count: state.count + 1 }),
    decrement: ({ state }) => new Counter({ count: state.count - 1 }),
  },
});
