// @effect-diagnostics nodeBuiltinImport:off - The runner on Node talks to its processes directly.
import * as NodeChildProcess from "node:child_process";

import * as Effect from "effect/Effect";

import { PlaceError } from "./Place.ts";

/** A process that runs. Without an answer to its `error` event, one that can't start ends the runner. */
export const spawnProcess = (
  command: string,
  args: readonly string[],
  options: NodeChildProcess.SpawnOptions,
) =>
  Effect.callback<NodeChildProcess.ChildProcess, PlaceError>((resume) => {
    const child = NodeChildProcess.spawn(command, args, options);
    child.on("error", ({ message }) =>
      resume(Effect.fail(new PlaceError({ reason: `The sandbox didn't start: ${message}` }))),
    );
    child.once("spawn", () => resume(Effect.succeed(child)));
  });
