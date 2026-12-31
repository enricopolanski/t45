// @effect-diagnostics nodeBuiltinImport:off - The runner on Node talks to its processes directly.
import * as NodeChildProcess from "node:child_process";

import * as NodeStream from "@effect/platform-node/NodeStream";
import { ExecutionFailed } from "@t45/contracts/resources/Runner";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeScripts, type Script, ScriptSandbox } from "../Scripts.ts";
import { NODE_MAIN } from "./harness.ts";
import { linesOf, type Place, PlaceError } from "./Place.ts";
import { spawnProcess } from "./spawnProcess.ts";

/** Its value is the runner's port, so that no runner touches another's containers. */
const LABEL = "t45-runner";

/** Scripts have a user of their own, so the program can't read them or what they work on. */
const SCRIPT_USER = "1000:1000";
const PROGRAM_USER = "1001:1001";

const ISOLATION = [
  "--network=none",
  "--read-only",
  "--tmpfs=/work:uid=1000,gid=1000,mode=0700",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  `--user=${PROGRAM_USER}`,
  // Docker would keep all the program writes in a file on the host.
  "--log-driver=none",
  "--memory=512m",
  "--pids-limit=128",
  "--cpus=1",
  "--init",
];

const docker = (args: readonly string[], input = "") =>
  Effect.callback<string, PlaceError>((resume) => {
    const child = NodeChildProcess.execFile(
      "docker",
      args,
      { maxBuffer: Number.POSITIVE_INFINITY },
      (error, stdout, stderr) =>
        resume(
          error === null
            ? Effect.succeed(stdout.trim())
            : Effect.fail(
                new PlaceError({ reason: `Docker failed: ${stderr.trim() || error.message}` }),
              ),
        ),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });

/** Runs in the container: writes the script's files, runs it, and prints how that went. */
const RUN_SCRIPT = `
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const { files, command: [program, ...args] } = JSON.parse(readFileSync(0, "utf8"));
for (const [path, content] of files) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const { status, stdout, error } = spawnSync(program, args, {
  cwd: "/work",
  encoding: "utf8",
  killSignal: "SIGKILL",
  maxBuffer: 1024 * 1024,
  stdio: ["ignore", "pipe", "inherit"],
  timeout: 30_000,
});
process.stdout.write(JSON.stringify({ code: status, stdout, failure: error?.code ?? null }));
`;
const FAILURES: Readonly<Record<string, string>> = {
  ETIMEDOUT: "The calculation did not finish within 30 seconds.",
  ENOBUFS: "The calculation printed more than 1 MiB.",
};
const encodeScript = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      files: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
      command: Schema.Array(Schema.String),
    }),
  ),
);
const decodeRan = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.NullOr(Schema.Int),
      stdout: Schema.String,
      failure: Schema.NullOr(Schema.String),
    }),
  ),
);

/** A script in the program's own container. */
const runScript = (container: string) =>
  Effect.fnUntraced(function* ({ files, command }: Script) {
    const { code, stdout, failure } = yield* encodeScript({
      files: files.map(([path, content]) => [path, String(content)]),
      command,
    }).pipe(
      Effect.flatMap((script) =>
        docker(
          [
            "exec",
            "--interactive",
            `--user=${SCRIPT_USER}`,
            "--workdir=/work",
            container,
            "node",
            "--input-type=module",
            "-e",
            RUN_SCRIPT,
          ],
          script,
        ),
      ),
      Effect.flatMap(decodeRan),
      Effect.mapError((error) => new ExecutionFailed({ reason: error.message })),
    );
    if (failure !== null || code !== 0)
      return yield* new ExecutionFailed({
        reason: FAILURES[failure ?? ""] ?? `The calculation exited with code ${code}.`,
      });
    return { stdout, output: null };
  });

/**
 * A container of `image`, which has Node, without network: the program and its machine share it.
 * Removes the containers a killed runner on the same port left behind.
 */
export const makeDockerPlace = Effect.fnUntraced(function* (image: string) {
  const label = `${LABEL}=${yield* Config.Port("T45_RUNNER_PORT")}`;
  const leftovers = yield* docker(["ps", "--all", "--quiet", "--filter", `label=${label}`]);
  if (leftovers !== "") yield* docker(["rm", "--force", ...leftovers.split("\n")]);

  const open: Place["open"] = () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        docker([
          "create",
          "--interactive",
          "--label",
          label,
          ...ISOLATION,
          image,
          "node",
          "--input-type=module",
          "-e",
          NODE_MAIN,
        ]),
        (container) => docker(["rm", "--force", container]).pipe(Effect.catch(Effect.logWarning)),
      );
      const { stdin, stdout } = yield* spawnProcess(
        "docker",
        ["start", "--attach", "--interactive", container],
        // Detached, so a Ctrl-C meant for the runner doesn't reach the container first.
        { detached: true, stdio: ["pipe", "pipe", "inherit"] },
      );
      stdin!.on("error", () => {});
      const scripts = yield* makeScripts.pipe(
        Effect.provideService(ScriptSandbox, { run: runScript(container) }),
      );
      return {
        lines: linesOf(NodeStream.fromReadable({ evaluate: () => stdout! })),
        write: (line) => Effect.sync(() => void stdin!.write(`${line}\n`)),
        machine: { runScript: scripts.runScript },
      };
    });
  return { name: "docker", offer: ["shell"], open } satisfies Place;
});
