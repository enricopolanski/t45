import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Stopped extends Core.State<Stopped>()("stopped", { seconds: Schema.Number }) {}
class Running extends Core.State<Running>()("running", { seconds: Schema.Number }) {}

class TimerState extends Core.State<TimerState>()(
  "TimerState",
  {},
  { states: [Stopped, Running], initial: Stopped },
) {}

class Ticks extends Core.Program<Ticks>()("Ticks", {
  outgoing: Core.MessageGroup.make(Core.Message.make("TICK")),
}) {}

class Timer extends Core.Actor<Timer>()("Timer", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("minute"),
    Core.Message.make("second"),
    Core.Message.make("start"),
    Core.Message.make("stop"),
    Core.Message.make("reset"),
  ),
}) {}

const chart = Timer.statechart({
  state: TimerState,
  transitions: [
    Core.transition({ from: Stopped, tag: "minute", to: Stopped }),
    Core.transition({ from: Stopped, tag: "second", to: Stopped }),
    Core.transition({ from: Stopped, tag: "start", to: Running, triggers: Ticks }),
    Core.transition({ from: Stopped, tag: "start", to: Stopped }),
    Core.transition({ from: Running, tag: "stop", to: Stopped }),
    Core.transition({ from: Running, tag: "TICK", to: [Running, Stopped] }),
    Core.transition({ from: Running, when: Ticks.Stopped, to: Stopped }),
    Core.transition({ from: Running, tag: "reset", to: Stopped }),
    Core.transition({ from: Stopped, tag: "reset", to: Stopped }),
  ],
});

export const initial = new Stopped({ seconds: 0 });
export const machine = chart.implement({
  reducers: {
    minute: ({ state }) => new Stopped({ seconds: state.seconds + 60 }),
    second: ({ state }) => new Stopped({ seconds: state.seconds + 1 }),
    start: ({ state }) => (state.seconds > 0 ? new Running({ seconds: state.seconds }) : state),
    stop: ({ state }) => new Stopped({ seconds: state.seconds }),
    reset: () => initial,
    TICK: ({ state }) =>
      state.seconds <= 1 ? initial : new Running({ seconds: state.seconds - 1 }),
    Ticks: { Stopped: ({ state }) => new Stopped({ seconds: state.seconds }) },
  },
  programs: {
    Ticks: ({ emit }) => Effect.forever(Effect.andThen(Effect.sleep(1000), emit.TICK())),
  },
});
