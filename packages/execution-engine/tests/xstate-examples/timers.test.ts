import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../../src/adapter.ts";
import * as Core from "../../src/core.ts";
import * as Elevator from "../../src/examples/xstate-examples/elevator.ts";
import * as GuiTimer from "../../src/examples/xstate-examples/gui-timer.ts";
import * as Stopwatch from "../../src/examples/xstate-examples/stopwatch.ts";
import * as TimedToggle from "../../src/examples/xstate-examples/timed-toggle.ts";
import * as Timer from "../../src/examples/xstate-examples/timer.ts";
import * as Toast from "../../src/examples/xstate-examples/toast.ts";
import * as TrafficCycle from "../../src/examples/xstate-examples/traffic-cycle.ts";
import * as TrafficLight from "../../src/examples/xstate-examples/traffic-light.ts";
import * as Vending from "../../src/examples/xstate-examples/vending.ts";
import * as Video from "../../src/examples/xstate-examples/video.ts";

it.effect("traffic-cycle counts only complete cycles", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(TrafficCycle.machine, {
      initial: TrafficCycle.initial,
    });
    yield* actor.send.TIMER();
    assert.deepNestedInclude(yield* actor.send.TIMER(), {
      _tag: "Accepted",
      "state._tag": "red",
      "state.cycles": 0,
    });
    assert.deepNestedInclude(yield* actor.send.TIMER(), {
      _tag: "Accepted",
      "state._tag": "green",
      "state.cycles": 1,
    });
  }),
);

it.effect("toast restarts auto-dismiss on resume", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Toast.machine, { initial: Toast.initial });
    yield* TestClock.adjust(3000);
    yield* actor.send.pause();
    yield* TestClock.adjust(5000);
    assert.deepInclude(yield* actor.state, { _tag: "paused" });
    yield* actor.send.resume();
    yield* TestClock.adjust(3999);
    assert.deepInclude(yield* actor.state, { _tag: "showing" });
    yield* TestClock.adjust(1);
    assert.deepInclude(yield* actor.state, { _tag: "dismissed", id: "1" });
  }),
);

it.effect("stopwatch pauses ticks and resets elapsed time", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Stopwatch.machine, { initial: Stopwatch.initial });
    yield* actor.send.start();
    yield* TestClock.adjust(30);
    yield* actor.send.stop();
    yield* TestClock.adjust(20);
    assert.deepInclude(yield* actor.state, { _tag: "stopped", elapsed: 3 });
    assert.deepNestedInclude(yield* actor.send.reset(), {
      _tag: "Accepted",
      "state._tag": "stopped",
      "state.elapsed": 0,
    });
  }),
);

it.effect("timer ignores empty starts and stops at zero", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Timer.machine, { initial: Timer.initial });
    assert.deepNestedInclude(yield* actor.send.start(), {
      _tag: "Accepted",
      "state._tag": "stopped",
    });
    yield* actor.send.second();
    yield* actor.send.second();
    yield* actor.send.start();
    yield* TestClock.adjust(1000);
    assert.deepInclude(yield* actor.state, { _tag: "running", seconds: 1 });
    yield* TestClock.adjust(1000);
    assert.deepInclude(yield* actor.state, { _tag: "stopped", seconds: 0 });
  }),
);

it.effect("vending handles stock, insufficient credit and timed change", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Vending.machine, { initial: Vending.initial });
    assert.deepNestedInclude(yield* actor.send.select({ id: "gum" }), {
      _tag: "Accepted",
      "state._tag": "idle",
      "state.message": "Sold out",
    });
    yield* actor.send.insertCoin({ value: 100 });
    assert.deepNestedInclude(yield* actor.send.select({ id: "cola" }), {
      _tag: "Accepted",
      "state._tag": "idle",
      "state.message": "Add 25\u00a2 more",
    });
    yield* actor.send.insertCoin({ value: 100 });
    assert.deepNestedInclude(yield* actor.send.select({ id: "cola" }), {
      _tag: "Accepted",
      "state._tag": "dispensing",
      "state.credit": 75,
    });
    yield* TestClock.adjust(1200);
    assert.deepInclude(yield* actor.state, { _tag: "returningChange", change: 75 });
    yield* TestClock.adjust(800);
    assert.deepInclude(yield* actor.state, {
      _tag: "idle",
      credit: 0,
      stock: { cola: 1, chips: 1, gum: 0 },
    });
  }),
);

it.effect("traffic-light interrupts a green light and runs two fault clocks", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(TrafficLight.machine, {
      initial: TrafficLight.initial,
    });
    assert.deepNestedInclude(yield* actor.send.pedestrianRequest(), {
      _tag: "Accepted",
      "state._tag": "yellow",
      "state.pedestrianWaiting": true,
    });
    yield* TestClock.adjust(2000);
    assert.deepInclude(yield* actor.state, {
      _tag: "red",
      cycles: 1,
      pedestrianWaiting: false,
    });
    yield* actor.send.fault();
    const signals = () =>
      actor.states.pipe(
        Core.waitFor(TrafficLight.Fault),
        Effect.map(({ lamp, buzzer }) => [lamp._tag, buzzer._tag]),
      );
    assert.deepEqual(yield* signals(), ["on", "silent"]);
    yield* TestClock.adjust(500);
    assert.deepEqual(yield* signals(), ["off", "silent"]);
    yield* TestClock.adjust(300);
    assert.deepEqual(yield* signals(), ["off", "beeping"]);
    yield* TestClock.adjust(200);
    assert.deepEqual(yield* signals(), ["on", "beeping"]);
    assert.deepNestedInclude(yield* actor.send.reset(), {
      _tag: "Accepted",
      "state._tag": "green",
      "state.cycles": 1,
    });
    yield* TestClock.adjust(400);
    yield* actor.send.fault();
    yield* TestClock.adjust(499);
    assert.deepEqual(yield* signals(), ["on", "silent"]);
    yield* TestClock.adjust(1);
    assert.deepEqual(yield* signals(), ["off", "silent"]);
  }),
);

it.effect("timed-toggle extends the timer without counting a new activation", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(TimedToggle.machine, { initial: TimedToggle.initial });
    yield* actor.send.toggle();
    yield* TestClock.adjust(2000);
    yield* actor.send.keepOn();
    yield* TestClock.adjust(1000);
    assert.deepInclude(yield* actor.state, { _tag: "on", onCount: 1 });
    yield* TestClock.adjust(2000);
    assert.deepInclude(yield* actor.state, { _tag: "off", onCount: 1 });
  }),
);

it.effect("elevator queues distinct floors and continues after the doors close", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Elevator.machine, { initial: Elevator.initial });
    yield* actor.send.call({ floor: 3 });
    yield* actor.send.call({ floor: 2 });
    yield* actor.send.call({ floor: 2 });
    yield* TestClock.adjust(900);
    assert.deepInclude(yield* actor.state, { _tag: "moving", queue: [3, 2], currentFloor: 2 });
    yield* TestClock.adjust(900);
    assert.deepInclude(yield* actor.state, { _tag: "doorsOpen", currentFloor: 3 });
    yield* actor.send.closeDoors();
    yield* TestClock.adjust(900);
    assert.deepInclude(yield* actor.state, { _tag: "doorsOpen", currentFloor: 2 });
    yield* TestClock.adjust(3000);
    assert.deepInclude(yield* actor.state, { _tag: "doorsClosed", queue: [] });
  }),
);

it.effect("gui-timer extends a completed timer without clearing elapsed time", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(GuiTimer.machine, { initial: GuiTimer.initial });
    yield* actor.send.setDuration({ duration: 250 });
    yield* TestClock.adjust(300);
    assert.deepInclude(yield* actor.state, { _tag: "done", elapsed: 250 });
    yield* actor.send.setDuration({ duration: 500 });
    yield* TestClock.adjust(100);
    assert.deepInclude(yield* actor.state, { _tag: "running", elapsed: 350 });
    assert.deepNestedInclude(yield* actor.send.reset(), {
      _tag: "Accepted",
      "state._tag": "running",
      "state.elapsed": 0,
    });
  }),
);

it.effect("video resumes after buffering and replays from the beginning", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Video.machine, { initial: Video.initial });
    yield* TestClock.adjust(800);
    yield* actor.send.PLAY();
    yield* TestClock.adjust(1000);
    yield* actor.send.STALL();
    yield* TestClock.adjust(1500);
    yield* actor.send.SEEK({ time: 29 });
    yield* TestClock.adjust(1000);
    assert.deepInclude(yield* actor.state, { _tag: "ended", currentTime: 30 });
    assert.deepNestedInclude(yield* actor.send.REPLAY(), {
      _tag: "Accepted",
      "state._tag": "playing",
      "state.currentTime": 0,
    });
  }),
);
