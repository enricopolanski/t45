import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class Pages extends Core.Capability<Pages>()(
  "@t45/runner/tests/programs/check-links/Pages",
  {
    needs: [],
    tools: { exists: { input: Schema.String, output: Schema.Boolean, error: Schema.String } },
  },
) {}

export class CheckLinks extends Core.Program<CheckLinks>()("CheckLinks", {
  input: Schema.Struct({ links: Schema.Array(Schema.String) }),
  outgoing: Core.MessageGroup.make(Core.Message.make("DEAD_LINK", { payload: Schema.String })),
}) {}

/** Tells the links that lead nowhere, one after the other. Throws on one that isn't a path. */
export const program = CheckLinks.implement({
  capabilities: [Pages],
  run: ({ input, emit }) =>
    Effect.gen(function* () {
      const pages = yield* Pages;
      for (const link of input.links) {
        if (!link.startsWith("/")) throw new Error(`"${link}" isn't a path.`);
        if (!(yield* pages.exists(link))) yield* emit.DEAD_LINK(link);
      }
    }),
});
