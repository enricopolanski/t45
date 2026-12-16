import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = {
  past: Schema.Array(Schema.String),
  present: Schema.String,
  future: Schema.Array(Schema.String),
};

function push(state: Idle | Editing) {
  return [...state.past, state.present].slice(-20);
}
class Idle extends Core.State<Idle>()("idle", fields) {}
class Editing extends Core.State<Editing>()("editing", fields) {}

class EditorState extends Core.State<EditorState>()(
  "EditorState",
  {},
  { states: [Idle, Editing], initial: Idle },
) {}

class Quiet extends Core.Program<Quiet>()("Quiet", {
  outgoing: Core.MessageGroup.make(Core.Message.make("quiet")),
}) {}

class Editor extends Core.Program<Editor>()("Editor", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("type", { payload: { value: Schema.String } }),
    Core.Message.make("undo"),
    Core.Message.make("redo"),
    Core.Message.make("quiet"),
  ),
}) {}

const chart = Editor.statechart({
  state: EditorState,
  transitions: [
    Core.transition({ from: Idle, tag: "type", to: Editing, triggers: Quiet }),
    Core.transition({ from: Editing, tag: "type", to: Editing, triggers: Quiet }),
    Core.transition({ from: Editing, tag: "quiet", to: Idle }),
    Core.transition({ from: Idle, tag: "undo", to: Idle }),
    Core.transition({ from: Editing, tag: "undo", to: [Editing, Idle] }),
    Core.transition({ from: Idle, tag: "redo", to: Idle }),
    Core.transition({ from: Editing, tag: "redo", to: [Editing, Idle] }),
  ],
});

export const initial = new Idle({ past: [], present: "", future: [] });
export const machine = chart.implement({
  reducers: {
    type: ({ state, payload }) =>
      new Editing({
        past: state._tag === "idle" ? push(state) : state.past,
        present: payload.value,
        future: [],
      }),
    quiet: ({ state }) =>
      new Idle({ past: state.past, present: state.present, future: state.future }),
    undo: ({ state }) => {
      const present = state.past.at(-1);
      return present === undefined
        ? state
        : new Idle({
            past: state.past.slice(0, -1),
            present,
            future: [state.present, ...state.future],
          });
    },
    redo: ({ state }) => {
      const [present, ...future] = state.future;
      return present === undefined ? state : new Idle({ past: push(state), present, future });
    },
  },
  programs: { Quiet: ({ emit }) => Effect.andThen(Effect.sleep(700), emit.quiet()) },
});
