import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Stopped extends Core.State<Stopped>()("stopped", { elapsed: Schema.Number }) {}
class Running extends Core.State<Running>()("running", { elapsed: Schema.Number }) {}

class StopwatchState extends Core.State<StopwatchState>()(
  "StopwatchState",
  {},
  { states: [Stopped, Running], initial: Stopped },
) {}

class Ticks extends Core.Program<Ticks>()("Ticks", {
  outgoing: Core.MessageGroup.make(Core.Message.make("TICK")),
}) {}

class Stopwatch extends Core.Actor<Stopwatch>()("Stopwatch", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("start"),
    Core.Message.make("stop"),
    Core.Message.make("reset"),
  ),
}) {}

const chart = Stopwatch.statechart({
  state: StopwatchState,
  transitions: [
    Core.transition({ from: Stopped, tag: "start", to: Running, triggers: Ticks }),
    Core.transition({ from: Running, tag: "TICK", to: Running }),
    Core.transition({ from: Running, when: Ticks.Stopped, to: Stopped }),
    Core.transition({ from: Running, tag: "stop", to: Stopped }),
    Core.transition({ from: Stopped, tag: "reset", to: Stopped }),
    Core.transition({ from: Running, tag: "reset", to: Stopped }),
  ],
});

export const initial = new Stopped({ elapsed: 0 });
export const machine = chart.implement({
  reducers: {
    start: ({ state }) => new Running({ elapsed: state.elapsed }),
    stop: ({ state }) => new Stopped({ elapsed: state.elapsed }),
    TICK: ({ state }) => new Running({ elapsed: state.elapsed + 1 }),
    reset: () => initial,
    Ticks: { Stopped: ({ state }) => new Stopped({ elapsed: state.elapsed }) },
  },
  programs: { Ticks: ({ emit }) => Effect.forever(Effect.andThen(Effect.sleep(10), emit.TICK())) },
});
