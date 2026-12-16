import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const Value = Schema.Union([Schema.Number, Schema.String, Schema.Undefined]);
class Reading extends Core.State<Reading>()("reading", { tempC: Value, tempF: Value }) {}

class Temperature extends Core.Program<Temperature>()("Temperature", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("CELSIUS", { payload: { value: Schema.String } }),
    Core.Message.make("FAHRENHEIT", { payload: { value: Schema.String } }),
  ),
}) {}

const chart = Temperature.statechart({
  state: Reading,
  transitions: [
    Core.transition({ from: Reading, tag: "CELSIUS", to: Reading }),
    Core.transition({ from: Reading, tag: "FAHRENHEIT", to: Reading }),
  ],
});

export const initial = new Reading({ tempC: undefined, tempF: undefined });
export const machine = chart.implement({
  reducers: {
    CELSIUS: ({ payload }) =>
      new Reading({
        tempC: payload.value,
        tempF: payload.value ? Number(payload.value) * 1.8 + 32 : "",
      }),
    FAHRENHEIT: ({ payload }) =>
      new Reading({
        tempF: payload.value,
        tempC: payload.value ? (Number(payload.value) - 32) * (5 / 9) : "",
      }),
  },
});
