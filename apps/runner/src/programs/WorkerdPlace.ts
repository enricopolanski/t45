// @effect-diagnostics nodeBuiltinImport:off - The runner on Node talks to its processes directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import * as Effect from "effect/Effect";

import { HARNESS, ISOLATE_MAIN } from "./harness.ts";
import { ISOLATE_HOST } from "./isolateHost.ts";
import { linesOf, type Place } from "./Place.ts";
import { serveWorkerd } from "./serveWorkerd.ts";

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

const start = Effect.acquireUseRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t45-workerd-"))),
  (directory) =>
    Effect.gen(function* () {
      for (const [name, content] of Object.entries(CONFIG_FILES))
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(directory, name), content));
      return yield* serveWorkerd(directory, DATA_LIMIT);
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
