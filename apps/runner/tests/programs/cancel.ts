import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";

class Cancel extends Core.Program<Cancel>()("Cancel", {}) {}

/** Interrupts itself. */
export const program = Cancel.implement({ run: () => Effect.interrupt });
