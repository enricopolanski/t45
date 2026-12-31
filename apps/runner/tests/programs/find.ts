import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Titles } from "./titles.ts";

class Find extends Core.Program<Find>()("Find", {
  input: Schema.Struct({ prefix: Schema.String }),
  incoming: Core.MessageGroup.make(
    Core.Message.make("LOOK", { payload: { topic: Schema.String } }),
  ),
  outgoing: Core.MessageGroup.make(
    Core.Message.make("FOUND", { payload: { title: Schema.String } }),
  ),
}) {}

/** Waits for a topic, tells the titles its capability finds, and ends. */
export const program = Find.implement({
  capabilities: [Titles],
  run: ({ input, receive, emit }) =>
    Effect.gen(function* () {
      const { payload } = yield* receive;
      const titles = yield* Titles.use(({ find }) => find(payload.topic));
      for (const title of titles) yield* emit.FOUND({ title: `${input.prefix}${title}` });
    }),
});
