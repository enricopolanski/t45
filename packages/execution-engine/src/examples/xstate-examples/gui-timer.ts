import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { duration: Schema.Number, elapsed: Schema.Number };

function timer(elapsed: number, duration: number) {
  return elapsed >= duration ? new Done({ elapsed, duration }) : new Running({ elapsed, duration });
}
class Starting extends Core.State<Starting>()("starting", fields) {}
class Running extends Core.State<Running>()("running", fields) {}
class Done extends Core.State<Done>()("done", fields) {}

class GuiTimerState extends Core.State<GuiTimerState>()(
  "GuiTimerState",
  {},
  { states: [Starting, Running, Done], initial: Starting },
) {}

class Ticks extends Core.Program<Ticks>()("Ticks", {
  input: Schema.Union([Running, Done]),
  outgoing: Core.MessageGroup.make(Core.Message.make("TICK")),
}) {}

class GuiTimer extends Core.Program<GuiTimer>()("GuiTimer", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("setDuration", { payload: { duration: Schema.Number } }),
    Core.Message.make("reset"),
    Core.Message.make("TICK"),
  ),
}) {}

const chart = GuiTimer.statechart({
  state: GuiTimerState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Running, triggers: Ticks }),
    Core.transition({ from: Running, tag: "setDuration", to: [Running, Done], triggers: Ticks }),
    Core.transition({ from: Done, tag: "setDuration", to: [Running, Done], triggers: Ticks }),
    Core.transition({ from: Running, tag: "reset", to: [Running, Done], triggers: Ticks }),
    Core.transition({ from: Done, tag: "reset", to: [Running, Done], triggers: Ticks }),
    Core.transition({ from: Running, tag: "TICK", to: [Running, Done] }),
  ],
});

export const initial = new Starting({ duration: 10000, elapsed: 0 });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Running({ duration: state.duration, elapsed: 0 }),
    setDuration: ({ state, payload }) => timer(state.elapsed, payload.duration),
    reset: ({ state }) => timer(0, state.duration),
    TICK: ({ state }) => timer(Math.min(state.elapsed + 100, state.duration), state.duration),
  },
  programs: {
    Ticks: ({ input, emit }) =>
      input._tag === "running"
        ? Effect.forever(Effect.andThen(Effect.sleep(100), emit.TICK()))
        : Effect.void,
  },
});
