import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = {
  tokens: Schema.Number,
  waiting: Schema.Array(Schema.String),
  granted: Schema.Array(Schema.String),
};

function grant(state: Open, id: string, tokens: number, waiting: readonly string[]) {
  const data = { tokens, waiting, granted: [...state.granted, id] };
  return data.granted.length === 10 ? new Drained(data) : new Open(data);
}
class Starting extends Core.State<Starting>()("starting", {}) {}
class Open extends Core.State<Open>()("open", fields) {}
class Drained extends Core.State<Drained>()("drained", fields) {}
class Broken extends Core.State<Broken>()("broken", fields) {}

class RateLimiterState extends Core.State<RateLimiterState>()(
  "RateLimiterState",
  {},
  { states: [Starting, Open, Drained, Broken], initial: Starting },
) {}

class Refill extends Core.Program<Refill>()("Refill", {
  outgoing: Core.MessageGroup.make(Core.Message.make("refill")),
}) {}

class RateLimiter extends Core.Actor<RateLimiter>()("RateLimiter", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("acquire", { payload: { id: Schema.String } }),
  ),
}) {}

const chart = RateLimiter.statechart({
  state: RateLimiterState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Open, triggers: Refill }),
    Core.transition({ from: Open, tag: "acquire", to: [Open, Drained] }),
    Core.transition({ from: Open, tag: "refill", to: [Open, Drained] }),
    Core.transition({ from: Open, when: Refill.Stopped, to: Broken }),
  ],
});

export const initial = new Starting();
export const machine = chart.implement({
  reducers: {
    begin: () => new Open({ tokens: 3, waiting: [], granted: [] }),
    acquire: ({ state, payload }) =>
      state.tokens
        ? grant(state, payload.id, state.tokens - 1, state.waiting)
        : new Open({ ...state, waiting: [...state.waiting, payload.id] }),
    refill: ({ state }) => {
      const [next, ...waiting] = state.waiting;
      return next !== undefined
        ? grant(state, next, state.tokens, waiting)
        : new Open({ ...state, tokens: Math.min(3, state.tokens + 1) });
    },
    Refill: {
      Stopped: ({ state: { tokens, waiting, granted } }) =>
        new Broken({ tokens, waiting, granted }),
    },
  },
  programs: {
    Refill: ({ emit }) => Effect.forever(Effect.andThen(Effect.sleep(200), emit.refill())),
  },
});
