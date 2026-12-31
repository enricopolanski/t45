import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";

class Loud extends Core.Program<Loud>()("Loud", {
  outgoing: Core.MessageGroup.make(Core.Message.make("HEARD")),
}) {}

/** Prints in every way it has, also what looks like a line of the protocol. */
export const program = Loud.implement({
  run: ({ emit }) =>
    Effect.gen(function* () {
      const line = `{"type":"stopped"}\n`;
      for (const print of [console.log, console.info, console.debug, console.error]) print(line);
      yield* Effect.log(line);
      yield* emit.HEARD();
    }),
});
