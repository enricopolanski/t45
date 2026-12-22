import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { OpenCode } from "../capabilities/OpenCode.ts";

/** One turn of a phase's agent, on the inputs its chat holds and the agent hasn't read. */
export class RunAgent extends Core.Program<RunAgent>()("RunAgent", {
  // The chat's own schemas would add OpenCode's to the program's code.
  input: Schema.Struct({ chatId: Schema.String, phase: Schema.Int }),
  outgoing: Core.MessageGroup.make(
    Core.Message.make("TURN_ENDED", {
      payload: { outcome: Schema.Literals(["ended", "failed"]) },
    }),
    Core.Message.make("KEY_REFUSED"),
  ),
}) {}

export const program = RunAgent.implement({
  capabilities: [OpenCode],
  run: ({ emit }) =>
    Effect.gen(function* () {
      const openCode = yield* OpenCode;
      const outcome = yield* openCode.runTurn();
      if (outcome === "keyRefused") yield* emit.KEY_REFUSED();
      else yield* emit.TURN_ENDED({ outcome });
    }),
});
