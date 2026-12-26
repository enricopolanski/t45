import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Titles } from "./titles.ts";

class Repeat extends Core.Program<Repeat>()("Repeat", {
  input: Schema.Struct({ canGiveUp: Schema.Boolean }),
  incoming: Core.MessageGroup.make(
    Core.Message.make("SAY", { payload: Schema.String }),
    Core.Message.make("END"),
  ),
  outgoing: Core.MessageGroup.make(Core.Message.make("SAID", { payload: Schema.String })),
}) {}

/** Says again all it's told, until told to end. It can give up its first wait. */
export const program = Repeat.implement({
  capabilities: [Titles],
  run: ({ input, receive, emit }) =>
    Effect.gen(function* () {
      if (input.canGiveUp) {
        yield* Effect.raceFirst(
          receive,
          Titles.use(({ find }) => find("none")),
        );
        yield* emit.SAID("gave up");
      }
      while (true) {
        const message = yield* receive;
        if (message.tag === "END") return;
        yield* emit.SAID(message.payload);
      }
    }),
});
