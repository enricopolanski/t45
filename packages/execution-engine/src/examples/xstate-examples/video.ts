import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { currentTime: Schema.Number, duration: Schema.Number };

function position({ currentTime, duration }: Schema.Struct.Type<typeof fields>) {
  return { currentTime, duration };
}

function advance({ duration }: Playing, currentTime: number) {
  return currentTime >= duration
    ? new Ended({ duration, currentTime })
    : new Playing({ duration, currentTime });
}
class Loading extends Core.State<Loading>()("loading", fields) {}
class Paused extends Core.State<Paused>()("paused", fields) {}
class Playing extends Core.State<Playing>()("playing", fields) {}
class Buffering extends Core.State<Buffering>()("buffering", fields) {}
class Ended extends Core.State<Ended>()("ended", fields) {}
class Ready extends Core.State<Ready>()(
  "ready",
  {},
  { states: [Paused, Playing, Buffering, Ended], initial: Paused },
) {}
class VideoState extends Core.State<VideoState>()(
  "video",
  {},
  { states: [Loading, Ready], initial: Loading },
) {}

class Clock extends Core.Program<Clock>()("Clock", {
  outgoing: Core.MessageGroup.make(Core.Message.make("TICK")),
}) {}

class Video extends Core.Actor<Video>()("Video", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("PLAY"),
    Core.Message.make("PAUSE"),
    Core.Message.make("STALL"),
    Core.Message.make("REPLAY"),
    Core.Message.make("SEEK", { payload: { time: Schema.Number } }),
    Core.Message.make("loaded"),
    Core.Message.make("bufferRefill"),
  ),
}) {}

const chart = Video.statechart({
  state: VideoState,
  transitions: [
    Core.transition({ from: Loading, tag: "loaded", to: Paused, after: 800 }),
    Core.transition({ from: Paused, tag: "PLAY", to: Playing, triggers: Clock }),
    Core.transition({ from: Playing, tag: "PAUSE", to: Paused }),
    Core.transition({ from: Buffering, tag: "PAUSE", to: Paused }),
    Core.transition({ from: Playing, tag: "STALL", to: Buffering }),
    Core.transition({
      from: Buffering,
      tag: "bufferRefill",
      to: Playing,
      after: 1500,
      triggers: Clock,
    }),
    Core.transition({ from: Playing, tag: "TICK", to: [Playing, Ended] }),
    Core.transition({ from: Playing, when: Clock.Stopped, to: Paused }),
    Core.transition({ from: Ended, tag: "REPLAY", to: Playing, triggers: Clock }),
    Core.transition({ from: Paused, tag: "SEEK", to: Paused }),
    Core.transition({ from: Ended, tag: "SEEK", to: Paused }),
    Core.transition({ from: Playing, tag: "SEEK", to: [Playing, Ended] }),
    Core.transition({ from: Buffering, tag: "SEEK", to: Buffering }),
  ],
});

export const initial = new Loading({ currentTime: 0, duration: 30 });
export const machine = chart.implement({
  reducers: {
    loaded: ({ state }) => new Paused(position(state)),
    PLAY: ({ state }) => new Playing(position(state)),
    PAUSE: ({ state }) => new Paused(position(state)),
    STALL: ({ state }) => new Buffering(position(state)),
    bufferRefill: ({ state }) => new Playing(position(state)),
    TICK: ({ state }) => advance(state, state.currentTime + 1),
    Clock: { Stopped: ({ state }) => new Paused(position(state)) },
    REPLAY: ({ state }) => new Playing({ duration: state.duration, currentTime: 0 }),
    SEEK: ({ state, payload }) => {
      const { duration } = state;
      const currentTime = Math.max(0, Math.min(payload.time, duration));
      if (state._tag === "playing") return advance(state, currentTime);
      if (state._tag === "buffering") return new Buffering({ currentTime, duration });
      return new Paused({ currentTime, duration });
    },
  },
  programs: {
    Clock: ({ emit }) => Effect.forever(Effect.andThen(Effect.sleep(1000), emit.TICK())),
  },
});
