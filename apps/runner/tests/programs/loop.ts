import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";

import { Titles } from "./titles.ts";

class Loop extends Core.Program<Loop>()("Loop", {}) {}

/** Asks its capability once, then never gives its thread back. */
export const program = Loop.implement({
  capabilities: [Titles],
  run: () =>
    Effect.andThen(
      Titles.use(({ find }) => find("loop")),
      Effect.sync(() => {
        while (true);
      }),
    ),
});
