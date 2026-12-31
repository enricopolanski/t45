import { RecognisedPage } from "@t45/contracts/models/BrowserStep";
import * as Core from "@t45/execution-engine/core";
import * as Schema from "effect/Schema";

/** The browser of the run, which stays open between steps. What the step does is in its settings. */
export class Browser extends Core.Capability<Browser>()("@t45/Browser", {
  // The runner has the browser. The program itself only passes on the step's data.
  needs: [],
  tools: {
    /** Sends the step's commands, and says which of its pages it is on then, with what that shows. */
    runStep: {
      input: Schema.Struct({ data: Schema.Json }),
      output: RecognisedPage,
      error: Schema.String,
    },
  },
}) {}
