// @effect-diagnostics nodeBuiltinImport:off - Tests look at the runner's real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import type { RunRequest } from "@t45/contracts/resources/Runner";
import { bundleProgram } from "@t45/execution-engine/bundle";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { implementationOf } from "../src/programs/Capabilities.ts";
import type { Place } from "../src/programs/Place.ts";
import type { makePrograms } from "../src/programs/Runner.ts";
import { Titles } from "./programs/titles.ts";

type Programs = Effect.Success<ReturnType<typeof makePrograms>>;

/** The code of a module in `programs`. */
export const bundle = (name: string) =>
  Effect.promise(() => bundleProgram(NodePath.join(import.meta.dirname, "programs", `${name}.ts`)));

export const titles = { id: Titles.key, settings: null };

let runs = 0;
export const requestOf = (run: Pick<RunRequest, "code"> & Partial<RunRequest>): RunRequest => ({
  runId: `actor/${++runs}`,
  input: null,
  capabilities: [],
  ...run,
});

/** Runs a program until it stopped, and returns all it told but the heartbeats. */
export const runToEnd = (programs: Programs, request: RunRequest) =>
  programs.runProgram(request).pipe(
    Stream.filter(({ _tag }) => _tag !== "Heartbeat"),
    Stream.runCollect,
  );

/** Starts a program, and returns once the runner knows the run. */
export const start = Effect.fnUntraced(function* (programs: Programs, request: RunRequest) {
  const events = yield* Queue.unbounded<Stream.Success<ReturnType<Programs["runProgram"]>>>();
  const call = yield* programs.runProgram(request).pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  yield* Queue.take(events);
  return { call, next: Queue.take(events) };
});

/** The runner's half of `Titles`, by topic. */
export const findTitles = (find: (topic: string) => Effect.Effect<readonly string[], string>) =>
  implementationOf(Titles, () => Effect.succeed({ find }));

/** The place, telling what it was asked for. */
export const watch = (place: Place) => {
  const written: string[] = [];
  const opened: string[] = [];
  const watched: Place = {
    ...place,
    open: (run) =>
      Effect.sync(() => void opened.push(run.runId)).pipe(
        Effect.andThen(place.open(run)),
        Effect.map((open) => ({
          ...open,
          write: (line) =>
            Effect.andThen(
              Effect.sync(() => void written.push(line)),
              open.write(line),
            ),
        })),
      ),
  };
  return { place: watched, opened, written };
};

/** The ids of the workerd processes that `ancestor` started and that still exist. */
export const workerdsOf = (ancestor: number) => {
  const { stdout } = NodeChildProcess.spawnSync("ps", ["-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
  });
  const processes = stdout.split("\n").flatMap((line) => {
    const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line) ?? [];
    return command === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), command }];
  });
  const shells = new Set(
    processes.filter(({ parent }) => parent === ancestor).map(({ pid }) => pid),
  );
  return processes
    .filter(({ parent, command }) => shells.has(parent) && command.includes("workerd"))
    .map(({ pid }) => pid);
};
