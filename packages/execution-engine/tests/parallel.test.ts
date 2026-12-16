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
    class Player extends Core.Program<Player>()("Player", {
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
      assert.deepEqual(yield* actor.getState(), new Playback());
      yield* actor.send.play("intro");
      yield* actor.send.play("ignored");
      assert.deepEqual(
        yield* actor.getState(),
        new Playback({
          audio: new PlayingAudio({ track: "intro" }),
          video: new PlayingVideo({ track: "intro" }),
        }),
      );
    }
    const audio = new PlayingAudio({ track: "music" });
    const initial = new Playback({ audio });
    const actor = yield* Adapter.createActor(machine, { initial });
    assert.deepEqual(yield* actor.waitFor(PlayingAudio), audio);
    yield* actor.send.play("film");
    assert.deepEqual(
      yield* actor.getState(),
      new Playback({
        audio,
        video: new PlayingVideo({ track: "film" }),
      }),
    );
  }),
);

it.effect("the same timer tag stays local to the region that scheduled it", () =>
  Effect.gen(function* () {
    class Player extends Core.Program<Player>()("Player", {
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
      yield* actor.getState(),
      new Playback({ audio: new PlayingAudio({ track: "intro" }) }),
    );
    yield* TestClock.adjust(10);
    assert.deepEqual(yield* actor.waitFor(PlayingVideo), new PlayingVideo({ track: "intro" }));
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
    class Player extends Core.Program<Player>()("Player", {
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
      ],
    }).implement({
      reducers: { play: playTracks, stop: () => new Stopped() },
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
    assert.deepEqual(yield* actor.getState(), new Stopped());
  }),
);

it.effect("a parallel final waits for both regions and hands their data to the parent", () =>
  Effect.gen(function* () {
    class LoadedAudio extends Core.State<LoadedAudio>()(
      "audio",
      {},
      {
        states: [WaitingForAudio, PlayingAudio],
        initial: WaitingForAudio,
        onDone: [PlayingAudio],
      },
    ) {}
    class LoadedVideo extends Core.State<LoadedVideo>()(
      "video",
      {},
      {
        states: [WaitingForVideo, PlayingVideo],
        initial: WaitingForVideo,
        onDone: [PlayingVideo],
      },
    ) {}
    class Loading extends Core.State<Loading>()(
      "loading",
      {},
      { parallel: [LoadedAudio, LoadedVideo] },
    ) {}
    class Ready extends Core.State<Ready>()("ready", {
      sound: Schema.String,
      picture: Schema.String,
    }) {}
    class PlayerState extends Core.State<PlayerState>()(
      "player",
      {},
      {
        states: [Loading, Ready],
        initial: Loading,
        onDone: [Loading],
      },
    ) {}
    class Player extends Core.Program<Player>()("Player", {
      incoming: Core.MessageGroup.make(
        Core.Message.make("sound", { payload: Schema.String }),
        Core.Message.make("picture", { payload: Schema.String }),
      ),
    }) {}
    const machine = Player.statechart({
      state: PlayerState,
      transitions: [
        Core.transition({ from: WaitingForAudio, tag: "sound", to: PlayingAudio }),
        Core.transition({ from: WaitingForVideo, tag: "picture", to: PlayingVideo }),
        Core.transition({ from: PlayerState, onDone: Loading, to: Ready }),
      ],
    }).implement({
      reducers: {
        sound: ({ payload }) => new PlayingAudio({ track: payload }),
        picture: ({ payload }) => new PlayingVideo({ track: payload }),
        player: {
          onDone: {
            loading: ({ state }) =>
              new Ready({ sound: state.audio.track, picture: state.video.track }),
          },
        },
      },
    });
    for (const actor of [Core.createActor(machine), yield* Adapter.createActor(machine)]) {
      yield* actor.send.picture("film");
      assert.deepEqual(
        yield* actor.getState(),
        new Loading({ video: new PlayingVideo({ track: "film" }) }),
      );
      yield* actor.send.sound("music");
      assert.deepEqual(yield* actor.getState(), new Ready({ sound: "music", picture: "film" }));
    }
  }),
);
