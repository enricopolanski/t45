import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Reading extends Core.State<Reading>()("reading", {
  celsius: Schema.UndefinedOr(Schema.Number),
  fahrenheit: Schema.UndefinedOr(Schema.Number),
}) {}

class RoundedTemperature extends Core.Program<RoundedTemperature>()("RoundedTemperature", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("changeC", { payload: { value: Schema.String } }),
    Core.Message.make("changeF", { payload: { value: Schema.String } }),
  ),
}) {}

const chart = RoundedTemperature.statechart({
  state: Reading,
  transitions: [
    Core.transition({ from: Reading, tag: "changeC", to: Reading }),
    Core.transition({ from: Reading, tag: "changeF", to: Reading }),
  ],
});

export const initial = new Reading({ celsius: undefined, fahrenheit: undefined });
export const machine = chart.implement({
  reducers: {
    changeC: ({ state, payload }) => {
      if (!payload.value.trim()) return initial;
      const value = Number(payload.value);
      return Number.isNaN(value)
        ? state
        : new Reading({ celsius: value, fahrenheit: Math.round(value * 1.8 + 32) });
    },
    changeF: ({ state, payload }) => {
      if (!payload.value.trim()) return initial;
      const value = Number(payload.value);
      return Number.isNaN(value)
        ? state
        : new Reading({ fahrenheit: value, celsius: Math.round((value - 32) * (5 / 9)) });
    },
  },
});
