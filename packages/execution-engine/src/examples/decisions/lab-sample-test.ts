import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

// A sample arrives at the lab. It is dried until its weight stays the same. Then each substance on
// the order form is measured in pairs, up to three pairs, and the lab manager signs the report.

const order = { toMeasure: Schema.Array(Schema.String) };
const report = {
  ...order,
  report: Schema.Array(Schema.Struct({ substance: Schema.String, result: Schema.String })),
};
export class LookingAtSeal extends Core.State<LookingAtSeal>()("LookingAtSeal", order) {}
export class SentBackAndNewOneRequested extends Core.State<SentBackAndNewOneRequested>()(
  "SentBackAndNewOneRequested",
  {},
) {}
const drying = { ...order, lastGrams: Schema.NullOr(Schema.Number) };
export class InTheOven extends Core.State<InTheOven>()("InTheOven", drying) {}
export class Weighing extends Core.State<Weighing>()("Weighing", drying) {}
export class MeasuringTwice extends Core.State<MeasuringTwice>()("MeasuringTwice", {
  ...report,
  pair: Schema.Number,
}) {}
export class WritingAverage extends Core.State<WritingAverage>()("WritingAverage", report) {}
export class WritingNoReliableResult extends Core.State<WritingNoReliableResult>()(
  "WritingNoReliableResult",
  report,
) {}
export class WaitingForLabManager extends Core.State<WaitingForLabManager>()(
  "WaitingForLabManager",
  { report: report.report },
) {}
export class SentToCustomer extends Core.State<SentToCustomer>()("SentToCustomer", {
  report: report.report,
}) {}

class LabSampleState extends Core.State<LabSampleState>()(
  "LabSampleState",
  {},
  {
    states: [
      LookingAtSeal,
      SentBackAndNewOneRequested,
      InTheOven,
      Weighing,
      MeasuringTwice,
      WritingAverage,
      WritingNoReliableResult,
      WaitingForLabManager,
      SentToCustomer,
    ],
    initial: LookingAtSeal,
  },
) {}

export class LabSample extends Core.Actor<LabSample>()("LabSample", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("SEAL_IS_BROKEN"),
    Core.Message.make("SEAL_IS_INTACT"),
    Core.Message.make("HOUR_IS_OVER"),
    Core.Message.make("WEIGHED", { payload: { grams: Schema.Number } }),
    Core.Message.make("MEASURED", { payload: { first: Schema.Number, second: Schema.Number } }),
    Core.Message.make("WRITTEN"),
    Core.Message.make("SIGNED"),
  ),
}) {}

const chart = LabSample.statechart({
  state: LabSampleState,
  transitions: [
    Core.transition({
      from: LookingAtSeal,
      tag: "SEAL_IS_BROKEN",
      to: SentBackAndNewOneRequested,
    }),
    Core.transition({ from: LookingAtSeal, tag: "SEAL_IS_INTACT", to: InTheOven }),
    Core.transition({ from: InTheOven, tag: "HOUR_IS_OVER", after: "1 hour", to: Weighing }),
    Core.transition({
      from: Weighing,
      tag: "WEIGHED",
      to: [MeasuringTwice, InTheOven],
      description: {
        MeasuringTwice: { "Do the last two weighings differ by less than 0.1 grams?": "yes" },
        InTheOven: { "Do the last two weighings differ by less than 0.1 grams?": "no" },
      },
    }),
    Core.transition({
      from: MeasuringTwice,
      tag: "MEASURED",
      to: [WritingAverage, MeasuringTwice, WritingNoReliableResult],
      description: {
        WritingAverage: { "Are the two results within 5 percent of each other?": "yes" },
        MeasuringTwice: {
          "Are the two results within 5 percent of each other?": "no",
          "Which pair for this substance was it?": "the first or second",
        },
        WritingNoReliableResult: {
          "Are the two results within 5 percent of each other?": "no",
          "Which pair for this substance was it?": "the third",
        },
      },
    }),
    Core.transition({
      from: WritingAverage,
      tag: "WRITTEN",
      to: [MeasuringTwice, WaitingForLabManager],
      description: {
        MeasuringTwice: { "Is there another substance to measure?": "yes" },
        WaitingForLabManager: { "Is there another substance to measure?": "no" },
      },
    }),
    Core.transition({
      from: WritingNoReliableResult,
      tag: "WRITTEN",
      to: [MeasuringTwice, WaitingForLabManager],
      description: {
        MeasuringTwice: { "Is there another substance to measure?": "yes" },
        WaitingForLabManager: { "Is there another substance to measure?": "no" },
      },
    }),
    Core.transition({ from: WaitingForLabManager, tag: "SIGNED", to: SentToCustomer }),
  ],
});

export const initial = new LookingAtSeal({ toMeasure: ["lead", "zinc", "copper"] });

/** Crosses off the substance being measured and puts its result in the report. */
const finish = (
  { toMeasure: [substance = "", ...rest], report }: MeasuringTwice,
  result: string,
) => ({
  toMeasure: rest,
  report: [...report, { substance, result }],
});
export const machine = chart.implement({
  reducers: {
    SEAL_IS_BROKEN: () => new SentBackAndNewOneRequested(),
    SEAL_IS_INTACT: ({ state: { toMeasure } }) => new InTheOven({ toMeasure, lastGrams: null }),
    HOUR_IS_OVER: ({ state: { toMeasure, lastGrams } }) => new Weighing({ toMeasure, lastGrams }),
    WEIGHED: ({ state: { toMeasure, lastGrams }, payload }) =>
      // Scales show milligrams, and 10.1 - 10 isn't exactly 0.1 for a computer.
      lastGrams !== null && Math.round(Math.abs(payload.grams - lastGrams) * 1000) < 100
        ? new MeasuringTwice({ toMeasure, report: [], pair: 1 })
        : new InTheOven({ toMeasure, lastGrams: payload.grams }),
    MEASURED: ({ state, payload: { first, second } }) => {
      if (Math.abs(first - second) <= 0.05 * Math.max(first, second))
        return new WritingAverage(finish(state, String((first + second) / 2)));
      const { toMeasure, report, pair } = state;
      return pair < 3
        ? new MeasuringTwice({ toMeasure, report, pair: pair + 1 })
        : new WritingNoReliableResult(finish(state, "no reliable result"));
    },
    WRITTEN: ({ state: { toMeasure, report } }) =>
      toMeasure.length > 0
        ? new MeasuringTwice({ toMeasure, report, pair: 1 })
        : new WaitingForLabManager({ report }),
    SIGNED: ({ state: { report } }) => new SentToCustomer({ report }),
  },
});
