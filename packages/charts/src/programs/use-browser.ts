import { RecognisedPage } from "@t45/contracts/models/BrowserStep";
import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Browser } from "../capabilities/Browser.ts";

/** What one step does in the browser of its run. */
export class UseBrowser extends Core.Program<UseBrowser>()("UseBrowser", {
  input: Schema.Struct({ input: Schema.Json }),
  outgoing: Core.MessageGroup.make(Core.Message.make("RECOGNISED", { payload: RecognisedPage })),
}) {}

export const program = UseBrowser.implement({
  capabilities: [Browser],
  run: ({ input: { input }, emit }) =>
    Effect.gen(function* () {
      const { runStep } = yield* Browser;
      yield* emit.RECOGNISED(yield* runStep({ data: input }));
    }),
});
