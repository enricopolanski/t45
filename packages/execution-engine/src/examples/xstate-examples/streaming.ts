import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = {
  prompt: Schema.String,
  text: Schema.String,
  attempts: Schema.Number,
  failAfter: Schema.NullOr(Schema.Number),
};

function request({ prompt, text, attempts, failAfter }: Streaming | Starting | Retrying) {
  return { prompt, text, attempts, failAfter };
}
class Starting extends Core.State<Starting>()("starting", fields) {}
class Streaming extends Core.State<Streaming>()("streaming", fields) {}
class Retrying extends Core.State<Retrying>()("retrying", fields) {}
class Done extends Core.State<Done>()("done", fields) {}
class Failed extends Core.State<Failed>()("failed", fields) {}
class Cancelled extends Core.State<Cancelled>()("cancelled", fields) {}

class StreamResponseState extends Core.State<StreamResponseState>()(
  "StreamResponseState",
  {},
  { states: [Starting, Streaming, Retrying, Done, Failed, Cancelled], initial: Starting },
) {}

class Tokens extends Core.Program<Tokens>()("Tokens", {
  input: Streaming,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("chunk", { payload: { text: Schema.String } }),
    Core.Message.make("streamDone"),
    Core.Message.make("streamError"),
  ),
}) {}

class StreamResponse extends Core.Program<StreamResponse>()("StreamResponse", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("chunk", { payload: { text: Schema.String } }),
    Core.Message.make("streamDone"),
    Core.Message.make("streamError"),
    Core.Message.make("cancel"),
    Core.Message.make("retryBackoff"),
  ),
  onDone: [Done, Failed, Cancelled],
}) {}

const chart = StreamResponse.statechart({
  state: StreamResponseState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Streaming, triggers: Tokens }),
    Core.transition({ from: Streaming, tag: "chunk", to: Streaming }),
    Core.transition({ from: Streaming, tag: "streamError", to: [Retrying, Failed] }),
    Core.transition({ from: Streaming, tag: "streamDone", to: Done }),
    Core.transition({ from: Streaming, tag: "cancel", to: Cancelled }),
    Core.transition({ from: Retrying, tag: "cancel", to: Cancelled }),
    Core.transition({
      from: Retrying,
      tag: "retryBackoff",
      to: Streaming,
      after: 150,
      triggers: Tokens,
    }),
  ],
});

export const initial = new Starting({ text: "", attempts: 0, prompt: "Explain", failAfter: 2 });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Streaming(request(state)),
    retryBackoff: ({ state }) => new Streaming(request(state)),
    chunk: ({ state, payload }) => new Streaming({ ...state, text: state.text + payload.text }),
    streamDone: ({ state }) => new Done(request(state)),
    streamError: ({ state }) =>
      state.attempts === 0
        ? new Retrying({ ...request(state), text: "", attempts: 1 })
        : new Failed(request(state)),
    cancel: ({ state }) => new Cancelled(request(state)),
  },
  programs: {
    Tokens: ({ input, emit }) =>
      Effect.gen(function* () {
        const chunks = ["State ", "machines ", "make ", "streaming ", "boring."];
        for (const [index, text] of chunks.entries()) {
          yield* Effect.sleep(120);
          if (input.attempts === 0 && index === input.failAfter) return yield* emit.streamError();
          yield* emit.chunk({ text });
        }
        yield* Effect.sleep(120);
        if (input.attempts === 0 && input.failAfter === chunks.length)
          return yield* emit.streamError();
        yield* emit.streamDone();
      }),
  },
});
