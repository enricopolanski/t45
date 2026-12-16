import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const Entry = Schema.Struct({
  modal: Schema.Literals(["sheet", "form", "confirm"]),
  returnFocusTo: Schema.NullOr(Schema.String),
});
class Modals extends Core.State<Modals>()("modals", { stack: Schema.Array(Entry) }) {}

class ModalStack extends Core.Program<ModalStack>()("ModalStack", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("open", { payload: Entry }),
    Core.Message.make("close"),
  ),
}) {}

const chart = ModalStack.statechart({
  state: Modals,
  transitions: [
    Core.transition({ from: Modals, tag: "open", to: Modals }),
    Core.transition({ from: Modals, tag: "close", to: Modals }),
  ],
});

export const initial = new Modals({ stack: [] });
export const machine = chart.implement({
  reducers: {
    open: ({ state, payload }) => new Modals({ stack: [...state.stack, payload] }),
    close: ({ state }) =>
      state.stack.length ? new Modals({ stack: state.stack.slice(0, -1) }) : state,
  },
});
