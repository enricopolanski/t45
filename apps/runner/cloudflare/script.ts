import * as Effect from "effect/Effect";

import { SCRIPT_TIMEOUT_MS } from "../src/Scripts.ts";

/** What the script printed and the file it wrote, if asked for one; reason when it failed. */
export type ScriptResult = { stdout: string; output: Uint8Array | null } | { reason: string };

export const MAX_STDOUT_BYTES = 1024 * 1024;

export class ScriptFailure extends Error {}

/** A deadline for the entire command, including its output. Interrupting aborts the underlying I/O. */
export const runWithDeadline = <A>(
  kind: "sandbox" | "isolate",
  run: (signal: AbortSignal) => Promise<A>,
) =>
  Effect.runPromise(
    Effect.tryPromise(run).pipe(
      Effect.catch(({ cause }) =>
        Effect.succeed({
          reason:
            cause instanceof ScriptFailure ? cause.message : `The ${kind} failed: ${String(cause)}`,
        }),
      ),
      Effect.timeoutOrElse({
        duration: SCRIPT_TIMEOUT_MS,
        orElse: () =>
          Effect.succeed({ reason: "The calculation did not finish within 30 seconds." }),
      }),
    ),
  );
