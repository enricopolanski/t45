import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = {
  items: Schema.Array(Schema.String),
  sourceIndex: Schema.Number,
  targetIndex: Schema.Number,
  originY: Schema.Number,
  offsetY: Schema.Number,
};
class Idle extends Core.State<Idle>()("idle", fields) {}
class Pressed extends Core.State<Pressed>()("pressed", fields) {}
class Dragging extends Core.State<Dragging>()("dragging", fields) {}

class DragState extends Core.State<DragState>()(
  "DragState",
  {},
  { states: [Idle, Pressed, Dragging], initial: Idle },
) {}

class Drag extends Core.Program<Drag>()("Drag", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("POINTER_DOWN", { payload: { index: Schema.Number, y: Schema.Number } }),
    Core.Message.make("POINTER_MOVE", { payload: { y: Schema.Number } }),
    Core.Message.make("POINTER_OVER", { payload: { index: Schema.Number } }),
    Core.Message.make("POINTER_UP"),
    Core.Message.make("CANCEL"),
  ),
}) {}

const chart = Drag.statechart({
  state: DragState,
  transitions: [
    Core.transition({ from: Idle, tag: "POINTER_DOWN", to: Pressed }),
    Core.transition({ from: Pressed, tag: "POINTER_MOVE", to: [Pressed, Dragging] }),
    Core.transition({ from: Dragging, tag: "POINTER_MOVE", to: Dragging }),
    Core.transition({ from: Dragging, tag: "POINTER_OVER", to: Dragging }),
    Core.transition({ from: Pressed, tag: "POINTER_UP", to: Idle }),
    Core.transition({ from: Dragging, tag: "POINTER_UP", to: Idle }),
    Core.transition({ from: Pressed, tag: "CANCEL", to: Idle }),
    Core.transition({ from: Dragging, tag: "CANCEL", to: Idle }),
  ],
});

export const initial = new Idle({
  items: ["Read the docs", "Write a machine", "Ship it", "Take a break"],
  sourceIndex: -1,
  targetIndex: -1,
  originY: 0,
  offsetY: 0,
});
export const machine = chart.implement({
  reducers: {
    POINTER_DOWN: ({ state, payload }) =>
      new Pressed({
        items: state.items,
        sourceIndex: payload.index,
        targetIndex: payload.index,
        originY: payload.y,
        offsetY: 0,
      }),
    POINTER_MOVE: ({ state, payload }) => {
      const { items, originY, sourceIndex, targetIndex } = state;
      const offsetY = payload.y - originY;
      return state._tag === "pressed" && Math.abs(offsetY) < 5
        ? state
        : new Dragging({ items, sourceIndex, targetIndex, originY, offsetY });
    },
    POINTER_OVER: ({ state, payload }) => new Dragging({ ...state, targetIndex: payload.index }),
    POINTER_UP: ({ state }) => {
      const items = state.items.slice();
      if (state._tag === "pressed")
        return new Idle({
          items,
          sourceIndex: state.sourceIndex,
          targetIndex: state.targetIndex,
          originY: state.originY,
          offsetY: 0,
        });
      const [item] = items.splice(state.sourceIndex, 1);
      if (item !== undefined) items.splice(state.targetIndex, 0, item);
      return new Idle({ ...initial, items, originY: state.originY });
    },
    CANCEL: ({ state }) => new Idle({ ...initial, items: state.items, originY: state.originY }),
  },
});
