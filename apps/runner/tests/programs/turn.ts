import { OpenCode } from "@t45/charts/capabilities/OpenCode";
import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

class Turn extends Core.Program<Turn>()("Turn", {
  outgoing: Core.MessageGroup.make(Core.Message.make("STOPPED", { payload: Schema.String })),
}) {}

/** Runs one turn of an agent, and tells how it went. */
export const program = Turn.implement({
  capabilities: [OpenCode],
  run: ({ emit }) =>
    Effect.flatMap(
      OpenCode.use(({ runTurn }) => runTurn()),
      emit.STOPPED,
    ),
});
