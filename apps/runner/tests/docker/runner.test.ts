// @effect-diagnostics nodeBuiltinImport:off - Tests look at the runner's real containers.
import * as NodeChildProcess from "node:child_process";

import { assert, layer } from "@effect/vitest";
import { Scripts } from "@t45/charts/capabilities/Scripts";
import type { CapabilitySettings } from "@t45/contracts/resources/Runner";
import { ConfigProvider, Context, Deferred, Effect, Fiber, Layer } from "effect";

import { implementations } from "../../src/programs/Capabilities.ts";
import { makeDockerPlace } from "../../src/programs/DockerPlace.ts";
import type { Place } from "../../src/programs/Place.ts";
import { makePrograms } from "../../src/programs/Runner.ts";
import { workerdPlace } from "../../src/programs/WorkerdPlace.ts";
import { bundle, findTitles, requestOf, runToEnd, start, titles } from "../runs.testkit.ts";

const IMAGE = "node:24-bookworm-slim";
/** No runner's port, so the containers of a real one stay. */
const PORT = "1";

const docker = (...args: readonly string[]) => {
  const { status, stdout, stderr } = NodeChildProcess.spawnSync("docker", args, {
    encoding: "utf8",
  });
  if (status !== 0) throw new Error(stderr);
  return stdout.trim();
};
const containers = () => {
  const ids = docker("ps", "--all", "--quiet", "--filter", `label=t45-runner=${PORT}`);
  return ids === "" ? [] : ids.split("\n");
};
const makePlace = makeDockerPlace(IMAGE).pipe(
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ T45_RUNNER_PORT: PORT }))),
);

class Docker extends Context.Service<Docker, Place>()(
  "@t45/runner/tests/docker/runner.test/Docker",
) {}

const scriptSettings = (source: string): CapabilitySettings => ({
  _tag: "Scripts",
  request: { entrypoint: "add.js", files: { "add.js": source }, inputs: { a: 1, b: 2 } },
});

layer(Layer.effect(Docker, makePlace), { timeout: "30 seconds" })("in Docker", (it) => {
  it.effect("runs the same code as an isolate, and prints beside the protocol", () =>
    Effect.gen(function* () {
      const programs = yield* makePrograms({
        places: [yield* Docker],
        implementations: [findTitles((topic) => Effect.succeed([topic]))],
      });
      const request = requestOf({
        code: yield* bundle("find"),
        input: { prefix: "Found " },
        capabilities: [titles],
      });
      const { next } = yield* start(programs, request);
      yield* programs.sendToProgram({
        runId: request.runId,
        messageId: "look",
        tag: "LOOK",
        payload: { topic: "whales" },
      });
      assert.deepStrictEqual(yield* next, {
        _tag: "Message",
        tag: "FOUND",
        payload: { title: "Found whales" },
        after: "look",
      });
      assert.deepStrictEqual(yield* next, { _tag: "Ended" });
      assert.deepStrictEqual(
        yield* runToEnd(programs, requestOf({ code: yield* bundle("loud") })),
        [{ _tag: "Message", tag: "HEARD", payload: null, after: null }, { _tag: "Ended" }],
      );
      assert.deepStrictEqual(containers(), []);
    }),
  );

  it.effect("a line the runner can't read fails the run", () =>
    Effect.gen(function* () {
      const programs = yield* makePrograms({ places: [yield* Docker], implementations: [] });
      const code = `export default async () => { process.stdout.write("hello\\n"); return new Promise(() => {}); };`;
      assert.deepStrictEqual(yield* runToEnd(programs, requestOf({ code })), [
        { _tag: "Failed", error: "The program wrote a line the runner can't read." },
      ]);
    }),
  );

  it.effect("runs a script beside the program", () =>
    Effect.gen(function* () {
      const programs = yield* makePrograms({ places: [yield* Docker], implementations });
      const code = yield* bundle("script");
      const run = (source: string) =>
        runToEnd(
          programs,
          requestOf({
            code,
            capabilities: [{ id: Scripts.key, settings: scriptSettings(source) }],
          }),
        );
      assert.deepStrictEqual(
        yield* run(
          `const { a, b } = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8")); console.log(JSON.stringify({ sum: a + b }));`,
        ),
        [{ _tag: "Message", tag: "PRINTED", payload: { sum: 3 }, after: null }, { _tag: "Ended" }],
      );
      assert.deepStrictEqual(yield* run("process.exit(3);"), [
        { _tag: "Failed", error: "The calculation exited with code 3." },
      ]);
    }),
  );

  it.effect("a program can't read its script, and Docker keeps nothing it prints", () =>
    Effect.gen(function* () {
      const programs = yield* makePrograms({ places: [yield* Docker], implementations });
      const { next } = yield* start(
        programs,
        requestOf({
          code: `export default async ({ call, emit, receive, signal }) => {
            const { output } = await call("${Scripts.key}", "run", null);
            await emit("PRINTED", output);
            const { readdirSync } = process.getBuiltinModule("node:fs");
            try { await emit("READ", readdirSync("/work")); } catch ({ code }) { await emit("READ", code); }
            await receive(signal);
            return {};
          };`,
          capabilities: [
            { id: Scripts.key, settings: scriptSettings(`console.log('{"sum":3}');`) },
          ],
        }),
      );
      assert.deepInclude(yield* next, { tag: "PRINTED", payload: { sum: 3 } });
      assert.deepInclude(yield* next, { tag: "READ", payload: "EACCES" });
      const [container] = containers();
      assert.strictEqual(
        docker("inspect", "--format", "{{.HostConfig.LogConfig.Type}}", container!),
        "none",
      );
    }),
  );

  it.effect("an error outside the program's own flow leaves it running, as in an isolate", () =>
    Effect.gen(function* () {
      const code = `export default ({ emit }) => new Promise((resolve) => {
        setTimeout(() => {
          setTimeout(() => void emit("ALIVE", null).then(() => resolve({})));
          void Promise.reject(new Error("Nobody waits."));
          throw new Error("Nobody catches.");
        });
      });`;
      for (const place of [yield* Docker, workerdPlace]) {
        const programs = yield* makePrograms({ places: [place], implementations: [] });
        assert.deepStrictEqual(yield* runToEnd(programs, requestOf({ code })), [
          { _tag: "Message", tag: "ALIVE", payload: null, after: null },
          { _tag: "Ended" },
        ]);
      }
    }),
  );

  it.effect("stopping a program stuck in a loop removes its container before it returns", () =>
    Effect.gen(function* () {
      const isLooping = yield* Deferred.make<void>();
      const programs = yield* makePrograms({
        places: [yield* Docker],
        implementations: [findTitles(() => Effect.as(Deferred.succeed(isLooping, undefined), []))],
      });
      const request = requestOf({ code: yield* bundle("loop"), capabilities: [titles] });
      const { next } = yield* start(programs, request);
      yield* Deferred.await(isLooping);
      assert.lengthOf(containers(), 1);
      yield* programs.stopProgram({ runId: request.runId });
      assert.deepStrictEqual(containers(), []);
      assert.deepStrictEqual(yield* next, { _tag: "Cancelled" });
    }),
  );

  it.effect("a run ends with its call, and is lost when its container dies", () =>
    Effect.gen(function* () {
      const inSentence = yield* makePrograms({ places: [yield* Docker], implementations: [] });
      assert.deepStrictEqual(
        yield* runToEnd(
          inSentence,
          requestOf({
            code: `export default () => new Promise(() => process.stdout.write('{"type":"mess', () => process.exit(1)));`,
          }),
        ),
        [{ _tag: "Lost" }],
      );

      const isWorking = yield* Deferred.make<void>();
      const programs = yield* makePrograms({
        places: [yield* Docker],
        implementations: [
          findTitles(() => Effect.andThen(Deferred.succeed(isWorking, undefined), Effect.never)),
        ],
      });
      const code = yield* bundle("loop");
      const killed = yield* start(programs, requestOf({ code, capabilities: [titles] }));
      yield* Deferred.await(isWorking);
      docker("kill", ...containers());
      assert.deepStrictEqual(yield* killed.next, { _tag: "Lost" });

      const { call } = yield* start(programs, requestOf({ code, capabilities: [titles] }));
      yield* Fiber.interrupt(call);
      assert.deepStrictEqual(containers(), []);
    }),
  );

  it.effect("removes what a killed runner on its port left, and nothing else", () =>
    Effect.gen(function* () {
      const leave = (port: string) =>
        docker("create", "--label", `t45-runner=${port}`, IMAGE, "true");
      leave(PORT);
      const other = yield* Effect.acquireRelease(
        Effect.sync(() => leave("2")),
        (id) => Effect.sync(() => docker("rm", id)),
      );
      yield* makePlace;
      assert.deepStrictEqual(containers(), []);
      assert.strictEqual(docker("inspect", "--format", "{{.Id}}", other), other);
    }),
  );
});
