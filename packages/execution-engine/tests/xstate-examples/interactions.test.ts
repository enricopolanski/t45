import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Adapter from "../../src/adapter.ts";
import * as CountedToggle from "../../src/examples/xstate-examples/counted-toggle.ts";
import * as Counter from "../../src/examples/xstate-examples/counter.ts";
import * as Drag from "../../src/examples/xstate-examples/drag.ts";
import * as GuiCounter from "../../src/examples/xstate-examples/gui-counter.ts";
import * as Help from "../../src/examples/xstate-examples/help.ts";
import * as History from "../../src/examples/xstate-examples/history.ts";
import * as ModalStack from "../../src/examples/xstate-examples/modal-stack.ts";
import * as Toggle from "../../src/examples/xstate-examples/toggle.ts";

it.effect("toggle alternates between inactive and active", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Toggle.machine, { initial: Toggle.initial });
    assert.deepNestedInclude(yield* actor.send.toggle(), {
      _tag: "Accepted",
      "state._tag": "active",
    });
    assert.deepNestedInclude(yield* actor.send.toggle(), {
      _tag: "Accepted",
      "state._tag": "inactive",
    });
  }),
);

it.effect("help closes the help panel after a second toggle", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Help.machine, { initial: Help.initial });
    assert.deepNestedInclude(yield* actor.send.toggle(), {
      _tag: "Accepted",
      "state._tag": "shown",
    });
    assert.deepNestedInclude(yield* actor.send.toggle(), {
      _tag: "Accepted",
      "state._tag": "hidden",
    });
  }),
);

it.effect("counted-toggle counts entries into on only", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(CountedToggle.machine, {
      initial: CountedToggle.initial,
    });
    yield* actor.send.toggle();
    yield* actor.send.toggle();
    assert.deepNestedInclude(yield* actor.send.toggle(), {
      _tag: "Accepted",
      "state._tag": "on",
      "state.onCount": 2,
    });
  }),
);

it.effect("counter allows negative counts", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Counter.machine, { initial: Counter.initial });
    assert.deepNestedInclude(yield* actor.send.decrement(), {
      _tag: "Accepted",
      "state._tag": "counter",
      "state.count": -1,
    });
    assert.deepNestedInclude(yield* actor.send.increment(), {
      _tag: "Accepted",
      "state._tag": "counter",
      "state.count": 0,
    });
  }),
);

it.effect("gui-counter accumulates increments", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(GuiCounter.machine, { initial: GuiCounter.initial });
    yield* actor.send.INCREMENT();
    assert.deepNestedInclude(yield* actor.send.INCREMENT(), {
      _tag: "Accepted",
      "state._tag": "counter",
      "state.count": 2,
    });
  }),
);

it.effect("modal-stack unwinds nested modals one level at a time", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(ModalStack.machine, { initial: ModalStack.initial });
    yield* actor.send.close();
    yield* actor.send.open({ modal: "sheet", returnFocusTo: "button" });
    yield* actor.send.open({ modal: "confirm", returnFocusTo: null });
    assert.deepNestedInclude(yield* actor.send.close(), {
      _tag: "Accepted",
      "state._tag": "modals",
      "state.stack": [{ modal: "sheet", returnFocusTo: "button" }],
    });
  }),
);

it.effect("drag applies the drag threshold and reorders on drop", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Drag.machine, { initial: Drag.initial });
    yield* actor.send.POINTER_DOWN({ index: 0, y: 40 });
    assert.deepNestedInclude(yield* actor.send.POINTER_MOVE({ y: 44 }), {
      _tag: "Accepted",
      "state._tag": "pressed",
    });
    yield* actor.send.POINTER_MOVE({ y: 45 });
    yield* actor.send.POINTER_OVER({ index: 2 });
    assert.deepNestedInclude(yield* actor.send.POINTER_UP(), {
      _tag: "Accepted",
      "state._tag": "idle",
      "state.items": ["Write a machine", "Ship it", "Read the docs", "Take a break"],
    });
  }),
);

it.effect("history distinguishes deep and shallow restoration", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(History.machine, { initial: History.initial });
    yield* actor.send.selectTab({ tab: "advanced" });
    yield* actor.send.selectSection({ section: "experiments" });
    yield* actor.send.close();
    assert.deepNestedInclude(yield* actor.send.openDeep(), {
      _tag: "Accepted",
      "state._tag": "experiments",
    });
    yield* actor.send.close();
    assert.deepNestedInclude(yield* actor.send.openShallow(), {
      _tag: "Accepted",
      "state._tag": "network",
    });
    yield* actor.send.close();
    assert.deepNestedInclude(yield* actor.send.open(), {
      _tag: "Accepted",
      "state._tag": "general",
    });
  }),
);
