import { assert, it } from "@effect/vitest";
import { Effect, Queue, Schema } from "effect";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";

class WaitingForAudio extends Core.State<WaitingForAudio>()("waitingForAudio", {}) {}
class PlayingAudio extends Core.State<PlayingAudio>()("playingAudio", { track: Schema.String }) {}
class Audio extends Core.State<Audio>()(
  "audio",
  {},
  {
    states: [WaitingForAudio, PlayingAudio],
    initial: WaitingForAudio,
  },
) {}
class WaitingForVideo extends Core.State<WaitingForVideo>()("waitingForVideo", {}) {}
class PlayingVideo extends Core.State<PlayingVideo>()("playingVideo", { track: Schema.String }) {}
class Video extends Core.State<Video>()(
  "video",
  {},
  {
    states: [WaitingForVideo, PlayingVideo],
    initial: WaitingForVideo,
  },
) {}
class Playback extends Core.State<Playback>()("playback", {}, { parallel: [Audio, Video] }) {}
class Stopped extends Core.State<Stopped>()("stopped", {}) {}

const play = Core.Message.make("play", { payload: Schema.String });
const playTracks = ({
  state,
  payload,
}: {
  state: WaitingForAudio | WaitingForVideo;
  payload: string;
}) =>
  state._tag === "waitingForAudio"
    ? new PlayingAudio({ track: payload })
    : new PlayingVideo({ track: payload });

it.effect("one message advances every listening region and preserves an already active track", () =>
  Effect.gen(function* () {
    class Player extends Core.Actor<Player>()("Player", {
      incoming: Core.MessageGroup.make(play),
    }) {}
    const machine = Player.statechart({
      state: Playback,
      transitions: [
        Core.transition({ from: WaitingForAudio, tag: "play", to: PlayingAudio }),
        Core.transition({ from: WaitingForVideo, tag: "play", to: PlayingVideo }),
      ],
    }).implement({ reducers: { play: playTracks } });
    for (const actor of [Core.createActor(machine), yield* Adapter.createActor(machine)]) {
      assert.deepEqual(yield* actor.state, new Playback());
      yield* actor.send.play("intro");
      assert.deepEqual(
        yield* actor.send.play("ignored"),
        new Core.Refused({ reason: '"playback" has no transition for "play".' }),
      );
      assert.deepEqual(
        yield* actor.state,
        new Playback({
          audio: new PlayingAudio({ track: "intro" }),
          video: new PlayingVideo({ track: "intro" }),
        }),
      );
    }
    const audio = new PlayingAudio({ track: "music" });
    const initial = new Playback({ audio });
    const actor = yield* Adapter.createActor(machine, { initial });
    assert.deepEqual(yield* actor.states.pipe(Core.waitFor(PlayingAudio)), audio);
    assert.deepEqual(
      yield* actor.send.play("film"),
      new Core.Accepted({
        state: new Playback({
          audio,
          video: new PlayingVideo({ track: "film" }),
        }),
      }),
    );
  }),
);

it.effect("the same timer tag stays local to the region that scheduled it", () =>
  Effect.gen(function* () {
    class Player extends Core.Actor<Player>()("Player", {
      incoming: Core.MessageGroup.make(Core.Message.make("ready")),
    }) {}
    const machine = Player.statechart({
      state: Playback,
      transitions: [
        Core.transition({ from: WaitingForAudio, tag: "ready", after: 10, to: PlayingAudio }),
        Core.transition({ from: WaitingForVideo, tag: "ready", after: 20, to: PlayingVideo }),
      ],
    }).implement({ reducers: { ready: ({ state }) => playTracks({ state, payload: "intro" }) } });
    const actor = yield* Adapter.createActor(machine);
    yield* TestClock.adjust(10);
    assert.deepEqual(
      yield* actor.state,
      new Playback({ audio: new PlayingAudio({ track: "intro" }) }),
    );
    yield* TestClock.adjust(10);
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(PlayingVideo)),
      new PlayingVideo({ track: "intro" }),
    );
  }),
);

it.effect("a parent exit interrupts every program still playing", () =>
  Effect.gen(function* () {
    class PlayerState extends Core.State<PlayerState>()(
      "player",
      {},
      {
        states: [Playback, Stopped],
        initial: Playback,
      },
    ) {}
    class PlayTrack extends Core.Program<PlayTrack>()("PlayTrack", {
      input: Schema.Union([PlayingAudio, PlayingVideo]),
    }) {}
    class Player extends Core.Actor<Player>()("Player", {
      incoming: Core.MessageGroup.make(play, Core.Message.make("stop")),
    }) {}
    const started = yield* Queue.unbounded<string>();
    const interrupted = yield* Queue.unbounded<string>();
    const machine = Player.statechart({
      state: PlayerState,
      transitions: [
        Core.transition({
          from: WaitingForAudio,
          tag: "play",
          to: PlayingAudio,
          triggers: PlayTrack,
        }),
        Core.transition({
          from: WaitingForVideo,
          tag: "play",
          to: PlayingVideo,
          triggers: PlayTrack,
        }),
        Core.transition({ from: Playback, tag: "stop", to: Stopped }),
        Core.transition({ from: Playback, when: PlayTrack.Stopped, to: Stopped }),
      ],
    }).implement({
      reducers: {
        play: playTracks,
        stop: () => new Stopped(),
        PlayTrack: { Stopped: () => new Stopped() },
      },
      programs: {
        PlayTrack: ({ input }) =>
          Effect.andThen(Queue.offer(started, input._tag), Effect.never).pipe(
            Effect.onInterrupt(() => Queue.offer(interrupted, input._tag)),
          ),
      },
    });
    const actor = yield* Adapter.createActor(machine);
    yield* actor.send.play("intro");
    assert.sameMembers(
      [yield* Queue.take(started), yield* Queue.take(started)],
      ["playingAudio", "playingVideo"],
    );
    yield* actor.send.stop();
    assert.sameMembers(
      [yield* Queue.take(interrupted), yield* Queue.take(interrupted)],
      ["playingAudio", "playingVideo"],
    );
    assert.deepEqual(yield* actor.state, new Stopped());
  }),
);

it.effect("a parallel state can wait for both regions and use their data", () =>
  Effect.gen(function* () {
    class Ready extends Core.State<Ready>()("ready", {
      sound: Schema.String,
      picture: Schema.String,
    }) {}
    class PlayerState extends Core.State<PlayerState>()(
      "player",
      {},
      {
        states: [Playback, Ready],
        initial: Playback,
      },
    ) {}
    class Player extends Core.Actor<Player>()("Player", {
      incoming: Core.MessageGroup.make(
        Core.Message.make("sound", { payload: Schema.String }),
        Core.Message.make("picture", { payload: Schema.String }),
      ),
    }) {}
    const machine = Player.statechart({
      state: PlayerState,
      transitions: [
        Core.transition({ from: Playback, tag: "sound", to: [Playback, Ready] }),
        Core.transition({ from: Playback, tag: "picture", to: [Playback, Ready] }),
      ],
    }).implement({
      reducers: {
        sound: ({ state, payload }) =>
          state.video._tag === "playingVideo"
            ? new Ready({ sound: payload, picture: state.video.track })
            : new Playback({ ...state, audio: new PlayingAudio({ track: payload }) }),
        picture: ({ state, payload }) =>
          state.audio._tag === "playingAudio"
            ? new Ready({ sound: state.audio.track, picture: payload })
            : new Playback({ ...state, video: new PlayingVideo({ track: payload }) }),
      },
    });
    for (const actor of [Core.createActor(machine), yield* Adapter.createActor(machine)]) {
      assert.deepEqual(
        yield* actor.send.picture("film"),
        new Core.Accepted({ state: new Playback({ video: new PlayingVideo({ track: "film" }) }) }),
      );
      assert.deepEqual(
        yield* actor.send.sound("music"),
        new Core.Accepted({ state: new Ready({ sound: "music", picture: "film" }) }),
      );
    }
  }),
);
