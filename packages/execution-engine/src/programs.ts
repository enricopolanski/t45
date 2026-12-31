import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import type { Program, Reply } from "./core.ts";

/** Where code runs: this process, or a relay to the runner. None of these wait for the program. */
export interface Programs {
  readonly start: (run: StartedRun) => Effect.Effect<void>;
  readonly send: (
    run: string,
    message: { readonly id: string; readonly tag: string; readonly payload: unknown },
  ) => Effect.Effect<void>;
  readonly stop: (run: string) => Effect.Effect<void>;
}

export type StartedRun = {
  readonly id: string;
  readonly actor: string;
  readonly chart: string;
  readonly version: string;
  readonly definition: Program["definition"];
  readonly implementation: unknown;
  readonly input: unknown;
};

/** Returns once saved. `after` is the last message the program had received. */
export type Report = (
  run: string,
  message: {
    readonly id: string;
    readonly version: string;
    readonly tag: string;
    readonly payload: Schema.Json;
    readonly hasStopped: boolean;
    readonly after?: string;
  },
) => Effect.Effect<Reply>;
