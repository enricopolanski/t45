import * as Core from "@t45/execution-engine/core";
import * as Schema from "effect/Schema";

/** An agent in OpenCode. Its instructions, model, messages and disk are in the run's settings. */
export class OpenCode extends Core.Capability<OpenCode>()("@t45/OpenCode", {
  needs: ["shell", "browser"],
  tools: {
    runTurn: {
      input: Schema.Void,
      /** `keyRefused`: the model's provider refused the key, so the turn may work with another one. */
      output: Schema.Literals(["ended", "failed", "keyRefused"]),
      error: Schema.String,
    },
  },
}) {}
