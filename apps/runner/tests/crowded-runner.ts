// @effect-diagnostics nodeBuiltinImport:off - A process of its own, whose file descriptors a test limits.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";

import { makePrograms } from "../src/programs/Runner.ts";
import { workerdPlace } from "../src/programs/WorkerdPlace.ts";
import { requestOf, runToEnd } from "./runs.testkit.ts";

const programs = Effect.runSync(makePrograms({ places: [workerdPlace], implementations: [] }));
const run = async () => {
  const events = await Effect.runPromise(
    runToEnd(programs, requestOf({ code: "export default async () => ({});" })),
  );
  process.stdout.write(`${events.map(({ _tag }) => _tag).join()}\n`);
};

/** Takes all the descriptors there are. */
const taken: number[] = [];
try {
  for (;;) taken.push(NodeFS.openSync("/dev/null", "r"));
} catch {
  // Enough to write the run's files, and too few to start its process.
  for (const one of taken.splice(-2)) NodeFS.closeSync(one);
}
await run();
for (const one of taken) NodeFS.closeSync(one);
await run();
