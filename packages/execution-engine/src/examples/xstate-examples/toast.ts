import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = {
  id: Schema.String,
  kind: Schema.Literals(["info", "success", "error"]),
  message: Schema.String,
};

function spec({ id, kind, message }: Showing | Paused) {
  return { id, kind, message };
}
class Showing extends Core.State<Showing>()("showing", fields) {}
class Paused extends Core.State<Paused>()("paused", fields) {}
class Dismissed extends Core.State<Dismissed>()("dismissed", fields) {}

class ToastState extends Core.State<ToastState>()(
  "ToastState",
  {},
  { states: [Showing, Paused, Dismissed], initial: Showing },
) {}

class Toast extends Core.Program<Toast>()("Toast", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("pause"),
    Core.Message.make("resume"),
    Core.Message.make("dismiss"),
    Core.Message.make("autoDismiss"),
  ),
  onDone: [Dismissed],
}) {}

const chart = Toast.statechart({
  state: ToastState,
  transitions: [
    Core.transition({ from: Showing, tag: "pause", to: Paused }),
    Core.transition({ from: Paused, tag: "resume", to: Showing }),
    Core.transition({ from: Showing, tag: "dismiss", to: Dismissed }),
    Core.transition({ from: Paused, tag: "dismiss", to: Dismissed }),
    Core.transition({ from: Showing, tag: "autoDismiss", to: Dismissed, after: 4000 }),
  ],
});

export const initial = new Showing({ id: "1", kind: "info", message: "Saved" });
export const machine = chart.implement({
  reducers: {
    pause: ({ state }) => new Paused(spec(state)),
    resume: ({ state }) => new Showing(spec(state)),
    dismiss: ({ state }) => new Dismissed(spec(state)),
    autoDismiss: ({ state }) => new Dismissed(spec(state)),
  },
});
