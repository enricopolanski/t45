// @effect-diagnostics nodeBuiltinImport:off - The runner on Node talks to its processes directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import * as Effect from "effect/Effect";

import { HARNESS, ISOLATE_MAIN } from "./harness.ts";
import { ISOLATE_HOST } from "./isolateHost.ts";
import { linesOf, type Place, PlaceError } from "./Place.ts";
import { spawnProcess } from "./spawnProcess.ts";

const workerd = NodeModule.createRequire(import.meta.url)("workerd") as {
  readonly default: string;
};

const CONFIG_FILES = {
  "host.js": ISOLATE_HOST,
  "harness.js": HARNESS,
  "isolate.js": ISOLATE_MAIN,
  "config.capnp": `
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = .main)],
  sockets = [(name = "http", http = (), service = "main")],
);
const main :Workerd.Worker = (
  modules = [
    (name = "host.js", esModule = embed "host.js"),
    (name = "./harness.txt", text = embed "harness.js"),
    (name = "./isolate.txt", text = embed "isolate.js"),
  ],
  bindings = [(name = "LOADER", workerLoader = ())],
  compatibilityDate = "2026-11-19",
);
`,
};

/** In KiB. workerd itself takes some 300 MB of it, most of which it never uses. */
const DATA_LIMIT = 1024 * 1024;

/**
 * Kills workerd, also a busy one, once the runner closes the shell's input or dies. On Linux it also
 * limits its memory; macOS has no such limit, so there a program can use all there is.
 */
const SUPERVISE = `ulimit -d ${DATA_LIMIT} 2>/dev/null; "$0" "$@" </dev/null & exec 3>&-; read _; { kill -9 $!; wait $!; } 2>/dev/null`;

const spawnWorkerd = (directory: string) =>
  Effect.acquireRelease(
    spawnProcess(
      "/bin/sh",
      [
        "-c",
        SUPERVISE,
        workerd.default,
        "serve",
        "--experimental",
        "--socket-addr=http=127.0.0.1:0",
        "--control-fd=3",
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

const start = Effect.acquireUseRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t45-workerd-"))),
  (directory) =>
    Effect.gen(function* () {
      for (const [name, content] of Object.entries(CONFIG_FILES))
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(directory, name), content));
      const child = yield* spawnWorkerd(directory);
      return yield* portOf(child.stdio[3] as NodeStream.Readable);
    }),
  (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true })),
);

/**
 * An isolate without network, files or processes, in a workerd process of its own: a program stuck
 * in a loop blocks every isolate of its process, and only killing the process stops it.
 */
export const workerdPlace: Place = {
  name: "workerd",
  offer: [],
  open: () =>
    Effect.gen(function* () {
      const port = yield* start;
      // The request and its response are both open for the whole run.
      const output = new NodeStream.PassThrough();
      const end = () => void output.end();
      const input = NodeHttp.request({ host: "127.0.0.1", port, method: "POST" }, (response) => {
        response.once("error", end);
        response.pipe(output);
      });
      input.once("error", end);
      input.flushHeaders();
      return {
        lines: linesOf(EffectNodeStream.fromReadable({ evaluate: () => output })),
        write: (line) => Effect.sync(() => void input.write(`${line}\n`)),
      };
    }),
};
