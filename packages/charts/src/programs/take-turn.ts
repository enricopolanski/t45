import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { OpenCode } from "../capabilities/OpenCode.ts";

/** One turn of the agent that does an actor's work, on the inputs its chat holds and it hasn't read. */
export class TakeTurn extends Core.Program<TakeTurn>()("TakeTurn", {
  outgoing: Core.MessageGroup.make(
    Core.Message.make("TURN_ENDED", {
      payload: { outcome: Schema.Literals(["ended", "failed"]) },
    }),
    Core.Message.make("KEY_REFUSED"),
  ),
}) {}

export const program = TakeTurn.implement({
  capabilities: [OpenCode],
  run: ({ emit }) =>
    Effect.gen(function* () {
      const openCode = yield* OpenCode;
      const outcome = yield* openCode.runTurn();
      if (outcome === "keyRefused") yield* emit.KEY_REFUSED();
      else yield* emit.TURN_ENDED({ outcome });
    }),
});
