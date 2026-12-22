// @effect-diagnostics nodeBuiltinImport:off - Tests look at the runner's real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { OpenCode } from "@t45/charts/capabilities/OpenCode";
import { Scripts } from "@t45/charts/capabilities/Scripts";
import { SessionMessage } from "@opencode/schema/session-message";
import { Session } from "@opencode/schema/session";
import {
  type CapabilitySettings,
  ExecutionFailed,
  type ExecutionUpdate,
} from "@t45/contracts/resources/Runner";
import { AlreadyStarted, NotRunning } from "@t45/execution-engine/protocol";
import { DateTime, Deferred, Effect, Fiber, Redacted, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";

import { implementations } from "../src/programs/Capabilities.ts";
import { linesOf, type Machine, type Place, withMachine } from "../src/programs/Place.ts";
import { makePrograms } from "../src/programs/Runner.ts";
import { workerdPlace } from "../src/programs/WorkerdPlace.ts";
import {
  bundle,
  findTitles,
  requestOf,
  runToEnd,
  start,
  titles,
  watch,
  workerdsOf,
} from "./runs.testkit.ts";

const twoTitles = findTitles((topic) => Effect.succeed([`${topic} 1`, `${topic} 2`]));
const say = (runId: string, messageId: string, payload: string) => ({
  runId,
  messageId,
  tag: "SAY",
  payload,
});
const said = (payload: string, after: string | null) => ({
  _tag: "Message" as const,
  tag: "SAID",
  payload,
  after,
});

it.effect("runs a program with its input, tools and messages, and tells how it stopped", () =>
  Effect.gen(function* () {
    const programs = yield* makePrograms({ places: [workerdPlace], implementations: [twoTitles] });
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
    assert.deepStrictEqual(
      [yield* next, yield* next, yield* next],
      [
        { _tag: "Message", tag: "FOUND", payload: { title: "Found whales 1" }, after: "look" },
        { _tag: "Message", tag: "FOUND", payload: { title: "Found whales 2" }, after: "look" },
        { _tag: "Ended" },
      ],
    );
    assert.deepStrictEqual(workerdsOf(process.pid), []);
  }),
);

it.effect(
  "a program fails with what its tool failed with, what it threw, or code that isn't one",
  () =>
    Effect.gen(function* () {
      const programs = yield* makePrograms({
        places: [workerdPlace],
        implementations: [findTitles(() => Effect.fail("The library is closed."))],
      });
      const run = (code: string) => runToEnd(programs, requestOf({ code, capabilities: [titles] }));
      assert.deepStrictEqual(yield* run(yield* bundle("loop")), [
        { _tag: "Failed", error: "The library is closed." },
      ]);
      assert.deepStrictEqual(yield* run(`export default () => { throw new Error("No idea."); };`), [
        { _tag: "Failed", error: "No idea." },
      ]);
      const [stop, ...rest] = yield* run("This is not code.");
      assert.strictEqual(stop?._tag, "Failed");
      assert.deepStrictEqual(rest, []);
    }),
);

it.effect("a program that interrupts itself is cancelled", () =>
  Effect.gen(function* () {
    const programs = yield* makePrograms({ places: [workerdPlace], implementations: [] });
    assert.deepStrictEqual(
      yield* runToEnd(programs, requestOf({ code: yield* bundle("cancel") })),
      [{ _tag: "Cancelled" }],
    );
  }),
);

it.effect("what a program prints isn't taken for its messages", () =>
  Effect.gen(function* () {
    const programs = yield* makePrograms({ places: [workerdPlace], implementations: [] });
    assert.deepStrictEqual(yield* runToEnd(programs, requestOf({ code: yield* bundle("loud") })), [
      { _tag: "Message", tag: "HEARD", payload: null, after: null },
      { _tag: "Ended" },
    ]);
  }),
);

it.effect("takes the lightest place that has what the capabilities need, or fails", () =>
  Effect.gen(function* () {
    const offering = (name: string, offer: Place["offer"]) =>
      watch({ ...workerdPlace, name, offer });
    const light = offering("light", []);
    const heavy = offering("heavy", ["shell"]);
    const programs = yield* makePrograms({
      places: [light.place, heavy.place],
      implementations: [
        twoTitles,
        { capability: Scripts, make: () => Effect.succeed({}) },
        {
          capability: { key: OpenCode.key, needs: ["browser"], tools: OpenCode.tools },
          make: () => Effect.succeed({}),
        },
      ],
    });
    const code = "export default async () => ({});";
    const run = (...capabilities: readonly string[]) => {
      const request = requestOf({
        code,
        capabilities: capabilities.map((id) => ({ id, settings: null })),
      });
      return Effect.map(runToEnd(programs, request), (events) => ({ id: request.runId, events }));
    };

    const inLight = yield* run(titles.id);
    const inHeavy = yield* run(titles.id, Scripts.key);
    assert.deepStrictEqual([light.opened, heavy.opened], [[inLight.id], [inHeavy.id]]);
    assert.deepStrictEqual(inHeavy.events, [{ _tag: "Ended" }]);

    assert.deepStrictEqual((yield* run(OpenCode.key)).events, [
      { _tag: "Failed", error: "No place has browser." },
    ]);
    assert.deepStrictEqual((yield* run("@t45/Unheard")).events, [
      { _tag: "Failed", error: `This runner has no capability "@t45/Unheard".` },
    ]);
    assert.deepStrictEqual([light.opened.length, heavy.opened.length], [1, 1]);
  }),
);

it.effect("a call to a capability or a tool the program doesn't list fails the run", () =>
  Effect.gen(function* () {
    let calls = 0;
    const programs = yield* makePrograms({
      places: [workerdPlace],
      implementations: [
        findTitles(() => Effect.sync(() => void calls++).pipe(Effect.as([]))),
        ...implementations,
      ],
    });
    const forge = (capability: string, tool: string, listed: readonly (typeof titles)[]) =>
      runToEnd(
        programs,
        requestOf({
          // It says that it ended right after the call, which must not win.
          code: `export default async ({ call }) => { void call("${capability}", "${tool}", "x"); return {}; };`,
          capabilities: listed,
        }),
      );
    const refusal = (capability: string, tool: string) => [
      {
        _tag: "Failed" as const,
        error: `The program called "${tool}" of "${capability}", which it doesn't list.`,
      },
    ];
    assert.deepStrictEqual(yield* forge(titles.id, "find", []), refusal(titles.id, "find"));
    assert.deepStrictEqual(
      yield* forge(titles.id, "toString", [titles]),
      refusal(titles.id, "toString"),
    );
    assert.strictEqual(calls, 0);
  }),
);

it.effect("a repeated start is refused and leaves the run alone", () =>
  Effect.gen(function* () {
    let calls = 0;
    const isCalled = yield* Deferred.make<void>();
    const answer = yield* Deferred.make<readonly string[]>();
    const programs = yield* makePrograms({
      places: [workerdPlace],
      implementations: [
        findTitles(() =>
          Effect.sync(() => void calls++).pipe(
            Effect.andThen(Deferred.succeed(isCalled, undefined)),
            Effect.andThen(Deferred.await(answer)),
          ),
        ),
      ],
    });
    const request = requestOf({
      code: yield* bundle("find"),
      input: { prefix: "" },
      capabilities: [titles],
    });
    const { next } = yield* start(programs, request);
    yield* programs.sendToProgram({
      runId: request.runId,
      messageId: "look",
      tag: "LOOK",
      payload: { topic: "whales" },
    });
    yield* Deferred.await(isCalled);
    assert.deepStrictEqual(yield* Effect.flip(runToEnd(programs, request)), new AlreadyStarted());
    yield* Deferred.succeed(answer, ["Whales"]);
    assert.deepStrictEqual(yield* next, {
      _tag: "Message",
      tag: "FOUND",
      payload: { title: "Whales" },
      after: "look",
    });
    assert.deepStrictEqual(yield* next, { _tag: "Ended" });
    assert.deepStrictEqual(yield* Effect.flip(runToEnd(programs, request)), new AlreadyStarted());
    assert.strictEqual(calls, 1);
  }),
);

it.effect("a start that comes after its stop runs nothing", () =>
  Effect.gen(function* () {
    const { place, opened } = watch(workerdPlace);
    const programs = yield* makePrograms({ places: [place], implementations: [] });
    const request = requestOf({ code: yield* bundle("cancel") });
    yield* programs.stopProgram({ runId: request.runId });
    assert.deepStrictEqual(yield* Effect.flip(runToEnd(programs, request)), new AlreadyStarted());
    assert.deepStrictEqual(opened, []);
  }),
);

it.effect("messages arrive once and in order, also those sent before the place is ready", () =>
  Effect.gen(function* () {
    const isReady = yield* Deferred.make<void>();
    const programs = yield* makePrograms({
      places: [
        {
          ...workerdPlace,
          open: (run) => Effect.andThen(Deferred.await(isReady), workerdPlace.open(run)),
        },
      ],
      implementations: [twoTitles],
    });
    const request = requestOf({
      code: yield* bundle("repeat"),
      input: { canGiveUp: false },
      capabilities: [titles],
    });
    const { runId } = request;
    const { next } = yield* start(programs, request);
    yield* programs.sendToProgram(say(runId, "1", "one"));
    yield* programs.sendToProgram(say(runId, "2", "two"));
    yield* programs.sendToProgram(say(runId, "1", "one"));
    yield* Deferred.succeed(isReady, undefined);
    assert.deepStrictEqual(yield* next, said("one", "1"));
    assert.deepStrictEqual(yield* next, said("two", "2"));
    yield* programs.sendToProgram(say(runId, "3", "three"));
    assert.deepStrictEqual(yield* next, said("three", "3"));
    yield* programs.sendToProgram({ runId, messageId: "4", tag: "END", payload: null });
    assert.deepStrictEqual(yield* next, { _tag: "Ended" });
    assert.deepStrictEqual(
      yield* Effect.flip(programs.sendToProgram(say(runId, "5", "five"))),
      new NotRunning(),
    );
  }),
);

it.effect("stopping a program stuck in a loop kills its process before it returns", () =>
  Effect.gen(function* () {
    const isLooping = yield* Deferred.make<void>();
    const programs = yield* makePrograms({
      places: [workerdPlace],
      implementations: [findTitles(() => Effect.as(Deferred.succeed(isLooping, undefined), []))],
    });
    const request = requestOf({ code: yield* bundle("loop"), capabilities: [titles] });
    const { next } = yield* start(programs, request);
    yield* Deferred.await(isLooping);
    assert.lengthOf(workerdsOf(process.pid), 1);
    yield* programs.stopProgram({ runId: request.runId });
    assert.deepStrictEqual(workerdsOf(process.pid), []);
    assert.deepStrictEqual(yield* next, { _tag: "Cancelled" });
  }),
);

it.effect("a message that comes after the program gave up waiting is there for its next wait", () =>
  Effect.gen(function* () {
    const programs = yield* makePrograms({ places: [workerdPlace], implementations: [twoTitles] });
    const request = requestOf({
      code: yield* bundle("repeat"),
      input: { canGiveUp: true },
      capabilities: [titles],
    });
    const { next } = yield* start(programs, request);
    assert.deepStrictEqual(yield* next, said("gave up", null));
    yield* programs.sendToProgram(say(request.runId, "1", "one"));
    assert.deepStrictEqual(yield* next, said("one", "1"));
  }),
);

it.effect("a message that comes just as the program gives up waiting isn't lost", () =>
  Effect.gen(function* () {
    const isAnswered = yield* Deferred.make<string>();
    // Hands the program its tool's answer and the next message at once.
    const place: Place = {
      ...workerdPlace,
      open: (run) =>
        Effect.map(workerdPlace.open(run), (open) => ({
          ...open,
          write: (line) =>
            line.includes('"result"')
              ? Effect.asVoid(Deferred.succeed(isAnswered, line))
              : line.includes('"one"')
                ? Effect.flatMap(Deferred.await(isAnswered), (answer) =>
                    open.write(`${answer}\n${line}`),
                  )
                : open.write(line),
        })),
    };
    const programs = yield* makePrograms({ places: [place], implementations: [twoTitles] });
    const request = requestOf({
      code: yield* bundle("repeat"),
      input: { canGiveUp: true },
      capabilities: [titles],
    });
    const { next } = yield* start(programs, request);
    yield* Deferred.await(isAnswered);
    yield* programs.sendToProgram(say(request.runId, "1", "one"));
    yield* programs.sendToProgram(say(request.runId, "2", "two"));
    assert.deepStrictEqual(yield* next, said("gave up", null));
    assert.deepStrictEqual(yield* next, said("one", "1"));
    assert.deepStrictEqual(yield* next, said("two", "2"));
  }),
);

it.effect("a program that says too much at once fails, also if it never finishes", () =>
  Effect.gen(function* () {
    const tooMuch = [
      { _tag: "Failed" as const, error: "The program sent more than 4 MiB at once." },
    ];
    const inIsolate = yield* makePrograms({ places: [workerdPlace], implementations: [] });
    assert.deepStrictEqual(
      yield* runToEnd(
        inIsolate,
        requestOf({
          code: `export default async ({ emit }) => { await emit("SAID", "x".repeat(5 * 1024 * 1024)); return {}; };`,
        }),
      ),
      tooMuch,
    );

    const chunk = new Uint8Array(64 * 1024).fill(120);
    const endless = yield* makePrograms({
      places: [
        {
          name: "endless",
          offer: [],
          open: () =>
            Effect.succeed({
              lines: linesOf(
                Stream.concat(
                  Stream.fromIterable(Array.from({ length: 80 }, () => chunk)),
                  Stream.never,
                ),
              ),
              write: () => Effect.void,
            }),
        },
      ],
      implementations: [],
    });
    assert.deepStrictEqual(yield* runToEnd(endless, requestOf({ code: "" })), tooMuch);
  }),
);

/** Calls `find` so many times, tells it, and ends once `ending` allows. */
const manyCalls = (count: number, ending: string) =>
  `export default async ({ call, emit }) => {
    const calls = Array.from({ length: ${count} }, () => call("${titles.id}", "find", "whales"));
    await emit("ASKED", null);
    ${ending}
    return {};
  };`;

it.effect("a program's calls are worked on a few at a time, and all get their answer", () =>
  Effect.gen(function* () {
    let active = 0;
    let most = 0;
    let done = 0;
    const isOpen = yield* Deferred.make<void>();
    const areFull = yield* Deferred.make<void>();
    const programs = yield* makePrograms({
      places: [workerdPlace],
      implementations: [
        findTitles(() =>
          Effect.gen(function* () {
            most = Math.max(most, ++active);
            if (active === 16) yield* Deferred.succeed(areFull, undefined);
            yield* Deferred.await(isOpen);
            active--;
            done++;
            return [];
          }),
        ),
      ],
    });
    const { next } = yield* start(
      programs,
      requestOf({ code: manyCalls(40, "await Promise.all(calls);"), capabilities: [titles] }),
    );
    assert.deepInclude(yield* next, { tag: "ASKED" });
    yield* Deferred.await(areFull);
    yield* Deferred.succeed(isOpen, undefined);
    assert.deepStrictEqual(yield* next, { _tag: "Ended" });
    assert.deepStrictEqual({ most, done }, { most: 16, done: 40 });
  }),
);

it.effect("a program can end without its answers, and fails if it waits for too many", () =>
  Effect.gen(function* () {
    const programs = yield* makePrograms({
      places: [workerdPlace],
      implementations: [findTitles(() => Effect.never)],
    });
    const run = (count: number, ending: string) =>
      Effect.map(
        runToEnd(programs, requestOf({ code: manyCalls(count, ending), capabilities: [titles] })),
        (events) => events.at(-1),
      );
    assert.deepStrictEqual(yield* run(40, ""), { _tag: "Ended" });
    assert.deepStrictEqual(yield* run(1001, "await Promise.all(calls);"), {
      _tag: "Failed",
      error: "The program has more than 1000 calls without an answer.",
    });
  }),
);

it.effect("a run that can't start its process fails, and leaves the runner to the others", () =>
  Effect.gen(function* () {
    const runner = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeChildProcess.spawn(
          "/bin/sh",
          [
            "-c",
            'ulimit -n 64; exec "$0" "$1"',
            process.execPath,
            NodePath.join(import.meta.dirname, "crowded-runner.ts"),
          ],
          { stdio: ["ignore", "pipe", "inherit"] },
        ),
      ),
      // One that is stuck would count as a process of the next test.
      (runner) => Effect.sync(() => runner.kill("SIGKILL")),
    );
    let printed = "";
    runner.stdout.on("data", (chunk) => (printed += String(chunk)));
    yield* Effect.promise(() => NodeEvents.EventEmitter.once(runner, "close"));
    assert.strictEqual(printed, "Failed\nEnded\n");
  }),
);

it.effect("a run ends with the call that started it, and lets nothing work on", () =>
  Effect.gen(function* () {
    const isWorking = yield* Deferred.make<void>();
    const isInterrupted = yield* Deferred.make<void>();
    const programs = yield* makePrograms({
      places: [workerdPlace],
      implementations: [
        findTitles(() =>
          Deferred.succeed(isWorking, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(isInterrupted, undefined)),
          ),
        ),
      ],
    });
    const request = requestOf({ code: yield* bundle("loop"), capabilities: [titles] });
    const { call } = yield* start(programs, request);
    yield* Deferred.await(isWorking);
    assert.lengthOf(workerdsOf(process.pid), 1);
    yield* Fiber.interrupt(call);
    assert.deepStrictEqual(workerdsOf(process.pid), []);
    assert.isTrue(Deferred.isDoneUnsafe(isInterrupted));
  }),
);

it.effect("a run whose process dies is lost", () =>
  Effect.gen(function* () {
    const isWorking = yield* Deferred.make<void>();
    const programs = yield* makePrograms({
      places: [workerdPlace],
      implementations: [
        findTitles(() => Effect.andThen(Deferred.succeed(isWorking, undefined), Effect.never)),
      ],
    });
    const { next } = yield* start(
      programs,
      requestOf({ code: yield* bundle("loop"), capabilities: [titles] }),
    );
    yield* Deferred.await(isWorking);
    for (const pid of workerdsOf(process.pid)) process.kill(pid, "SIGKILL");
    assert.deepStrictEqual(yield* next, { _tag: "Lost" });
  }),
);

it.effect("killing the runner ends the processes of its runs, also a busy one", () =>
  Effect.promise(async () => {
    const runner = NodeChildProcess.spawn(
      process.execPath,
      [NodePath.join(import.meta.dirname, "stranded-runner.ts")],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await NodeEvents.EventEmitter.once(runner.stdout, "data");
    const workerds = workerdsOf(runner.pid!);
    assert.lengthOf(workerds, 1);
    runner.kill("SIGKILL");
    // Every process of the run holds the runner's output, so it closes with the last of them.
    await NodeEvents.EventEmitter.once(runner, "close");
    assert.throws(() => process.kill(workerds[0]!, 0), "ESRCH");
  }),
);

it.effect("tells that a quiet run is alive", () =>
  Effect.gen(function* () {
    const programs = yield* makePrograms({
      places: [workerdPlace],
      implementations: [findTitles(() => Effect.never)],
    });
    const { next } = yield* start(
      programs,
      requestOf({ code: yield* bundle("loop"), capabilities: [titles] }),
    );
    yield* TestClock.adjust("15 seconds");
    assert.deepStrictEqual(yield* next, { _tag: "Heartbeat" });
  }),
);

const rootId = Session.ID.make("ses_root");
const agentSettings = (canChangeKey: boolean) =>
  ({
    _tag: "OpenCode",
    canChangeKey,
    request: {
      agent: {
        instructions: "",
        model: "anthropic/claude",
        permissions: { network: "provider" },
        isContainerless: false,
        capabilities: [],
        files: {},
        skills: [],
      },
      serverUrl: "http://localhost",
      context: {},
      toolToken: Redacted.make("secret-tool-token"),
      providerKey: Redacted.make("secret-provider-key"),
      rootId,
      title: "",
      summarizerGoal: null,
      allowQuestions: false,
      disk: null,
      files: {},
      messages: [{ id: SessionMessage.ID.make("msg_input"), text: "Go on." }],
    },
  }) satisfies CapabilitySettings;

const time = { created: DateTime.makeUnsafe(0) };
const inputMessage = SessionMessage.User.make({
  id: SessionMessage.ID.make("msg_input"),
  time,
  text: "Go on.",
});
const refusedAnswer = (id: string) =>
  SessionMessage.Assistant.make({
    id: SessionMessage.ID.make(id),
    time,
    agent: "build" as SessionMessage.Assistant["agent"],
    model: { id: "claude", providerID: "anthropic" } as SessionMessage.Assistant["model"],
    content: [],
    error: { type: "provider.auth", message: "Invalid key.", status: 401 },
  });
const messages = (...messages: readonly SessionMessage.Info[]): ExecutionUpdate => ({
  _tag: "messages",
  sessionId: rootId,
  messages,
});
const failedTurn: ExecutionUpdate = {
  _tag: "finished",
  outcome: "failed",
  disk: new Uint8Array([1]),
};

/** Runs one turn of `agent`, which also sees what was written to the program's place. */
const runTurn = Effect.fnUntraced(function* (
  agent: (written: readonly string[]) => NonNullable<Machine["execute"]>,
  settings: CapabilitySettings,
) {
  const { place, written } = watch(workerdPlace);
  const programs = yield* makePrograms({
    places: [
      withMachine(place, {
        name: "machine",
        offer: ["shell", "browser"],
        machine: { runScript: () => Effect.die("No script here."), execute: agent(written) },
      }),
    ],
    implementations,
  });
  const events = yield* runToEnd(
    programs,
    requestOf({
      code: yield* bundle("turn"),
      capabilities: [{ id: OpenCode.key, settings }],
    }),
  );
  return { events, written };
});

it.effect(
  "a key refused in this turn keeps the old disk, and is told once the sandbox is gone",
  () =>
    Effect.gen(function* () {
      let linesWhenGone: readonly string[] = [];
      const updates = [messages(inputMessage, refusedAnswer("msg_new")), failedTurn];
      const { events } = yield* runTurn(
        (written) => () =>
          Stream.fromIterable(updates).pipe(
            Stream.ensuring(Effect.sync(() => void (linesWhenGone = [...written]))),
          ),
        agentSettings(true),
      );
      assert.deepStrictEqual(events, [
        { _tag: "Update", update: updates[0]! },
        { _tag: "Message", tag: "STOPPED", payload: "keyRefused", after: null },
        { _tag: "Ended" },
      ]);
      // Only the start: the tool hadn't answered yet.
      assert.lengthOf(linesWhenGone, 1);
    }),
);

it.effect("a key refused in an earlier turn, or one that can't change, is a failed turn", () =>
  Effect.gen(function* () {
    const failed = (updates: readonly ExecutionUpdate[]) => [
      ...updates.map((update) => ({ _tag: "Update" as const, update })),
      { _tag: "Message" as const, tag: "STOPPED", payload: "failed", after: null },
      { _tag: "Ended" as const },
    ];
    const earlier = [messages(refusedAnswer("msg_old"), inputMessage), failedTurn];
    const { events } = yield* runTurn(
      () => () => Stream.fromIterable(earlier),
      agentSettings(true),
    );
    assert.deepStrictEqual(events, failed(earlier));

    const now = [messages(inputMessage, refusedAnswer("msg_new")), failedTurn];
    const fixed = yield* runTurn(() => () => Stream.fromIterable(now), agentSettings(false));
    assert.deepStrictEqual(fixed.events, failed(now));
  }),
);

it.effect("a run is lost when its machine dies, and fails with any other reason", () =>
  Effect.gen(function* () {
    const failing = (failure: ExecutionFailed) =>
      runTurn(() => () => Stream.fail(failure), agentSettings(true));
    assert.deepStrictEqual(
      (yield* failing(new ExecutionFailed({ reason: "Gone.", isSandboxGone: true }))).events,
      [{ _tag: "Lost", reason: "Gone." }],
    );
    assert.deepStrictEqual(
      (yield* failing(new ExecutionFailed({ reason: "No key works." }))).events,
      [{ _tag: "Failed", error: "No key works." }],
    );
  }),
);

it.effect("a run has one script and one turn at a time", () =>
  Effect.gen(function* () {
    const steps: string[] = [];
    let isOpen = yield* Deferred.make<void>();
    const work = Effect.gen(function* () {
      steps.push("start");
      yield* Deferred.await(isOpen);
      steps.push("stop");
    });
    const programs = yield* makePrograms({
      places: [
        withMachine(workerdPlace, {
          name: "machine",
          offer: ["shell", "browser"],
          machine: {
            runScript: () => Effect.as(work, {}),
            execute: () => Stream.fromEffectDrain(work),
          },
        }),
      ],
      implementations,
    });
    const twice = Effect.fnUntraced(function* (
      id: string,
      tool: string,
      settings: CapabilitySettings,
    ) {
      isOpen = yield* Deferred.make<void>();
      const { next } = yield* start(
        programs,
        requestOf({
          code: `export default async ({ call, emit }) => {
            const calls = [call("${id}", "${tool}", null), call("${id}", "${tool}", null)];
            await emit("ASKED", null);
            await Promise.all(calls);
            return {};
          };`,
          capabilities: [{ id, settings }],
        }),
      );
      // By now the runner has both calls.
      assert.deepInclude(yield* next, { tag: "ASKED" });
      yield* Deferred.succeed(isOpen, undefined);
      assert.deepStrictEqual(yield* next, { _tag: "Ended" });
      return steps.splice(0);
    });
    const script = { entrypoint: "add.js", files: {}, inputs: {} };
    const oneByOne = ["start", "stop", "start", "stop"];
    assert.deepStrictEqual(
      yield* twice(Scripts.key, "run", { _tag: "Scripts", request: script }),
      oneByOne,
    );
    assert.deepStrictEqual(yield* twice(OpenCode.key, "runTurn", agentSettings(true)), oneByOne);
  }),
);

it.effect("a capability's settings never enter the program's place", () =>
  Effect.gen(function* () {
    const settings = agentSettings(true);
    let given: unknown;
    const { events, written } = yield* runTurn(
      () => (request) => {
        given = request;
        return Stream.make({ _tag: "finished", outcome: null, disk: new Uint8Array() });
      },
      settings,
    );
    assert.strictEqual(given, settings.request);
    assert.deepInclude(events, { _tag: "Ended" });
    assert.isNotEmpty(written);
    for (const secret of ["secret-tool-token", "secret-provider-key", rootId, "Go on."])
      assert.notInclude(written.join("\n"), secret);
  }),
);
