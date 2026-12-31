import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class Stopwatch extends Core.Program<Stopwatch>()("Stopwatch", {
  input: Schema.Struct({ startedAt: Schema.Date }),
  incoming: Core.MessageGroup.make(
    Core.Message.make("LAP", { payload: Schema.Date }),
    Core.Message.make("END"),
  ),
  outgoing: Core.MessageGroup.make(Core.Message.make("MEASURED", { payload: Schema.Number })),
}) {}

/** Tells how many milliseconds after its start each lap was, until told to end. */
export const program = Stopwatch.implement({
  run: ({ input, receive, emit }) =>
    Effect.gen(function* () {
      while (true) {
        const message = yield* receive;
        if (message.tag === "END") return;
        yield* emit.MEASURED(message.payload.getTime() - input.startedAt.getTime());
      }
    }),
});
