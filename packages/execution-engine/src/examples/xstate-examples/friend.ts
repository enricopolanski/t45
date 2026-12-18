import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { name: Schema.String, prevName: Schema.String };
export class Reading extends Core.State<Reading>()("reading", fields) {}
class Editing extends Core.State<Editing>()("editing", fields) {}
class Saving extends Core.State<Saving>()("saving", fields) {}

class FriendState extends Core.State<FriendState>()(
  "FriendState",
  {},
  { states: [Reading, Editing, Saving], initial: Reading },
) {}

class SaveUser extends Core.Program<SaveUser>()("SaveUser", { input: Saving }) {}

class Friend extends Core.Actor<Friend>()("Friend", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("EDIT"),
    Core.Message.make("SAVE"),
    Core.Message.make("SET_NAME", { payload: { value: Schema.String } }),
    Core.Message.make("CANCEL"),
  ),
}) {}

const chart = Friend.statechart({
  state: FriendState,
  transitions: [
    Core.transition({ from: Reading, tag: "EDIT", to: Editing }),
    Core.transition({ from: Editing, tag: "SET_NAME", to: Editing }),
    Core.transition({ from: Editing, tag: "SAVE", to: Saving, triggers: SaveUser }),
    Core.transition({ from: Saving, when: SaveUser.Ended, to: Reading }),
    Core.transition({ from: Saving, when: SaveUser.Stopped, to: Editing }),
    Core.transition({ from: Reading, tag: "CANCEL", to: Reading }),
    Core.transition({ from: Editing, tag: "CANCEL", to: Reading }),
    Core.transition({ from: Saving, tag: "CANCEL", to: Reading }),
  ],
});

export const initial = new Reading({ name: "Ada", prevName: "Ada" });
export const machine = chart.implement({
  reducers: {
    EDIT: ({ state }) => new Editing({ name: state.name, prevName: state.prevName }),
    SET_NAME: ({ state, payload }) => new Editing({ ...state, name: payload.value }),
    SAVE: ({ state }) => new Saving({ name: state.name, prevName: state.prevName }),
    CANCEL: ({ state }) => new Reading({ name: state.prevName, prevName: state.prevName }),
    SaveUser: {
      Ended: ({ state }) => new Reading({ name: state.name, prevName: state.name }),
      Stopped: ({ state }) => new Editing({ name: state.name, prevName: state.prevName }),
    },
  },
  programs: { SaveUser: () => Effect.sleep(1000) },
});
