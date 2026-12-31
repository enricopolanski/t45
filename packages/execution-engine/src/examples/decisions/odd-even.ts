import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

// A number is checked: a question after a question, two reasons for the same place, a chain of
// questions with nothing else beside it, and a way back.

const number = { n: Schema.Number };
export class Waiting extends Core.State<Waiting>()("Waiting", {}) {}
export class Okay extends Core.State<Okay>()("Okay", number) {}
export class Nah extends Core.State<Nah>()("Nah", number) {}
export class Wrong extends Core.State<Wrong>()("Wrong", number) {}
export class Done extends Core.State<Done>()("Done", number) {}

class CheckState extends Core.State<CheckState>()(
  "CheckState",
  {},
  { states: [Waiting, Okay, Nah, Wrong, Done], initial: Waiting },
) {}

export class Check extends Core.Actor<Check>()("Check", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("CHECK", { payload: number }),
    Core.Message.make("CONFIRM"),
    Core.Message.make("RETRY"),
  ),
}) {}

const chart = Check.statechart({
  state: CheckState,
  transitions: [
    Core.transition({
      from: Waiting,
      tag: "CHECK",
      to: [Okay, Nah, Wrong],
      description: {
        Okay: { "Is it a whole number bigger than 10?": "yes", "Is it odd?": "yes" },
        Nah: { "Is it a whole number bigger than 10?": "yes", "Is it odd?": "no" },
        Wrong: { "Is it a whole number bigger than 10?": "no" },
      },
    }),
    Core.transition({
      from: Okay,
      tag: "CONFIRM",
      to: [Done, Waiting],
      description: {
        Done: { "Is it bigger than 100 and still odd?": "yes" },
        Waiting: { "Is it bigger than 100 and still odd?": "no" },
      },
    }),
    Core.transition({ from: Nah, tag: "RETRY", to: Waiting }),
    Core.transition({ from: Wrong, tag: "RETRY", to: Waiting }),
  ],
});

export const initial = new Waiting({});
export const machine = chart.implement({
  reducers: {
    CHECK: ({ payload: { n } }) =>
      Number.isInteger(n) && n > 10
        ? n % 2 === 1
          ? new Okay({ n })
          : new Nah({ n })
        : new Wrong({ n }),
    CONFIRM: ({ state: { n } }) => (n > 100 && n % 2 === 1 ? new Done({ n }) : new Waiting({})),
    RETRY: () => new Waiting({}),
  },
});
