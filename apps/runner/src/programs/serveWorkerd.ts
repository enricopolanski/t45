// @effect-diagnostics nodeBuiltinImport:off - The runner on Node talks to its processes directly.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import * as Effect from "effect/Effect";

import { PlaceError } from "./Place.ts";
import { spawnProcess } from "./spawnProcess.ts";

const workerd = NodeModule.createRequire(import.meta.url)("workerd") as {
  readonly default: string;
};

/**
 * Kills workerd, also a busy one, once the runner closes the shell's input or dies. On Linux it also
 * limits its memory; macOS has no such limit, so there a program can use all there is.
 */
const supervise = (dataLimit: number) =>
  `ulimit -d ${dataLimit} 2>/dev/null; "$0" "$@" </dev/null & exec 3>&-; read _; { kill -9 $!; wait $!; } 2>/dev/null`;

/** The port workerd chose, which it reports on its control descriptor. */
const portOf = (control: NodeStream.Readable) =>
  Effect.callback<number, PlaceError>((resume) => {
    let reported = "";
    control.on("data", (chunk) => {
      reported += String(chunk);
      const port = /"port":(\d+)/u.exec(reported)?.[1];
      if (port !== undefined) resume(Effect.succeed(Number(port)));
    });
    control.once("end", () =>
      resume(Effect.fail(new PlaceError({ reason: "The sandbox didn't start." }))),
    );
  });

/**
 * Serves the `config.capnp` of `directory` in a workerd process, and returns its port once it has read
 * every file. `dataLimit` is in KiB. The scope kills it.
 */
export const serveWorkerd = Effect.fnUntraced(function* (
  directory: string,
  dataLimit: number,
  options: readonly string[] = [],
) {
  const child = yield* Effect.acquireRelease(
    spawnProcess(
      "/bin/sh",
      [
        "-c",
        supervise(dataLimit),
        workerd.default,
        "serve",
        "--experimental",
        "--socket-addr=http=127.0.0.1:0",
        "--control-fd=3",
        ...options,
        NodePath.join(directory, "config.capnp"),
      ],
      // Detached, so a Ctrl-C meant for the runner doesn't end the shell before workerd.
      { detached: true, env: {}, stdio: ["pipe", "inherit", "inherit", "pipe"] },
    ),
    (child) =>
      Effect.callback<void>((resume) => {
        if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.void);
        child.once("exit", () => resume(Effect.void));
        child.stdin?.end();
      }),
  );
  return yield* portOf(child.stdio[3] as NodeStream.Readable);
});
