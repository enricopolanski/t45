import { assert, it } from "@effect/vitest";
import { Calculated, calculation, NotCalculated } from "@t45/charts/calculation";
import { Scripts } from "@t45/charts/capabilities/Scripts";
import { code } from "@t45/charts/programs";
import { programs } from "@t45/charts/programs/index";
import { Field } from "@t45/contracts/models/Field";
import { StepCalculator } from "@t45/contracts/models/StepCalculator";
import * as Core from "@t45/execution-engine/core";
import {
  agent,
  Browser,
  documentWithAgent,
  NotReviewed,
  Reviewed,
} from "@t45/execution-engine/examples/link-check";
import { makeMemoryStorage } from "@t45/execution-engine/memory";
import { NotRunning } from "@t45/execution-engine/protocol";
import type { CapabilitySettings, ExecutionUpdate } from "@t45/contracts/resources/Runner";
import { Deferred, Effect, Exit, Queue, Schema, Scope, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";

import { implementationOf, implementations } from "../src/programs/Capabilities.ts";
import { withMachine } from "../src/programs/Place.ts";
import { makePrograms } from "../src/programs/Runner.ts";
import { workerdPlace } from "../src/programs/WorkerdPlace.ts";
import { CheckLinks, Pages, program as checkLinks } from "./programs/check-links.ts";
import { Stopwatch, program as stopwatch } from "./programs/stopwatch.ts";
import { bundle, workerdsOf } from "./runs.testkit.ts";
import { connectLoosely, onlyFirst, startServer, watchClosing } from "./servers.testkit.ts";

// The document check of the design. Each way its program can stop leads to a state of its own.
const dead = { dead: Schema.Array(Schema.String) };
class Draft extends Core.State<Draft>()("Draft", {}) {}
class Checking extends Core.State<Checking>()("Checking", {
  ...dead,
  links: Schema.Array(Schema.String),
}) {}
class Checked extends Core.State<Checked>()("Checked", dead) {}
class CheckFailed extends Core.State<CheckFailed>()("CheckFailed", {
  ...dead,
  error: Schema.String,
}) {}
class CheckCancelled extends Core.State<CheckCancelled>()("CheckCancelled", dead) {}
class CheckLost extends Core.State<CheckLost>()("CheckLost", dead) {}
class DocumentState extends Core.State<DocumentState>()(
  "DocumentState",
  {},
  {
    states: [Draft, Checking, Checked, CheckFailed, CheckCancelled, CheckLost],
    initial: Draft,
  },
) {}
class Document extends Core.Actor<Document>()("Document", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("CHECK", { payload: { links: Schema.Array(Schema.String) } }),
    Core.Message.make("CANCEL"),
  ),
}) {}
const document = Document.statechart({
  state: DocumentState,
  transitions: [
    Core.transition({ from: Draft, tag: "CHECK", to: Checking, triggers: CheckLinks }),
    Core.transition({ from: Checking, tag: "DEAD_LINK", to: Checking }),
    Core.transition({ from: Checking, tag: "CANCEL", to: Draft }),
    Core.transition({ from: Checking, when: CheckLinks.Ended, to: Checked }),
    Core.transition({ from: Checking, when: CheckLinks.Failed, to: CheckFailed }),
    Core.transition({ from: Checking, when: CheckLinks.Cancelled, to: CheckCancelled }),
    Core.transition({ from: Checking, when: CheckLinks.Lost, to: CheckLost }),
  ],
}).implement({
  reducers: {
    CHECK: ({ payload: { links } }) => new Checking({ links, dead: [] }),
    DEAD_LINK: ({ state: { links, dead }, payload }) =>
      new Checking({ links, dead: [...dead, payload] }),
    CANCEL: () => new Draft(),
    CheckLinks: {
      Ended: ({ state: { dead } }) => new Checked({ dead }),
      Failed: ({ state: { dead }, payload: { error } }) => new CheckFailed({ dead, error }),
      Cancelled: ({ state: { dead } }) => new CheckCancelled({ dead }),
      Lost: ({ state: { dead } }) => new CheckLost({ dead }),
    },
  },
  programs: { CheckLinks: checkLinks },
});

const isChecking = Schema.is(Checking);
/** Waits until a document that is being checked has heard of a dead link. */
const awaitDeadLink = (states: Stream.Stream<unknown>) =>
  states.pipe(
    Stream.filter((state) => isChecking(state) && state.dead.length > 0),
    Stream.runHead,
  );

const update: ExecutionUpdate = { _tag: "finished", outcome: null, disk: new Uint8Array([1]) };

/**
 * A runner whose program finds "/gone" dead, tells an update at "/told", and waits for ever at
 * "/slow", which the test hears of.
 */
const startRunner = Effect.gen(function* () {
  const { place, closed } = yield* watchClosing(workerdPlace);
  const waiting = yield* Queue.unbounded<void>();
  const pages = implementationOf(Pages, ({ update: tell }) =>
    Effect.succeed({
      exists: (link) => {
        if (link === "/slow") return Effect.andThen(Queue.offer(waiting, undefined), Effect.never);
        return Effect.as(link === "/told" ? tell(update) : Effect.void, link !== "/gone");
      },
    }),
  );
  const runner = yield* makePrograms({ places: [place], implementations: [pages] });
  const codes = new Map([[checkLinks, yield* bundle("check-links")]]);
  return {
    runner,
    codes,
    closed: Queue.take(closed),
    closings: closed,
    waiting: Queue.take(waiting),
  };
});

it.effect("a chart hears in which of the four ways its program stopped on the runner", () =>
  Effect.gen(function* () {
    const { runner, codes, waiting } = yield* startRunner;
    const { host, start, send, heard } = yield* startServer({ chart: document, runner, codes });
    const check = (id: string, links: readonly string[]) =>
      Effect.andThen(start(id), send(id, "CHECK", { links }));
    const stopOf = (id: string) =>
      host.states(id).pipe(Core.waitFor(Checked, CheckFailed, CheckCancelled, CheckLost));

    yield* check("ended", ["/", "/gone"]);
    assert.deepEqual(yield* stopOf("ended"), new Checked({ dead: ["/gone"] }));

    yield* check("threw", ["/gone", "nonsense"]);
    assert.deepEqual(
      yield* stopOf("threw"),
      new CheckFailed({ dead: ["/gone"], error: `"nonsense" isn't a path.` }),
    );

    yield* check("stopped", ["/gone", "/slow"]);
    yield* waiting;
    yield* runner.stopProgram({ runId: (yield* host.saved("stopped"))!.runs[0]!.id });
    assert.deepEqual(yield* stopOf("stopped"), new CheckCancelled({ dead: ["/gone"] }));

    yield* check("killed", ["/gone", "/slow"]);
    yield* waiting;
    const workerds = workerdsOf(process.pid);
    assert.lengthOf(workerds, 1);
    process.kill(workerds[0]!, "SIGKILL");
    assert.deepEqual(yield* stopOf("killed"), new CheckLost({ dead: ["/gone"] }));

    const run = (yield* host.history("killed"))[1]!.sender;
    assert.deepEqual(yield* heard("killed"), [
      "CHECK",
      `DEAD_LINK ${run}/1`,
      `CheckLinks.Lost ${run}/stopped`,
    ]);
  }),
);

const connections = [
  { isReachable: true, what: "stops its run" },
  { isReachable: false, what: "stops its run even if the runner can't be asked to" },
];
it.effect.each(connections)(
  "a chart that leaves its program $what, and hears no more of it",
  ({ isReachable }) =>
    Effect.gen(function* () {
      const { runner, codes, waiting, closed } = yield* startRunner;
      const { host, start, send, heard } = yield* startServer({
        chart: document,
        runner: isReachable
          ? runner
          : { ...runner, stopProgram: () => Effect.fail("The runner can't be reached.") },
        codes,
      });
      yield* start("d");
      yield* send("d", "CHECK", { links: ["/slow"] });
      yield* waiting;
      const first = (yield* host.saved("d"))!.runs[0]!.id;
      yield* send("d", "CANCEL");
      assert.equal(yield* closed, first);

      // It can start the program again, which is another run.
      yield* send("d", "CHECK", { links: ["/"] });
      yield* host.states("d").pipe(Core.waitFor(Checked));
      const second = yield* closed;
      assert.notEqual(second, first);
      assert.deepEqual(yield* heard("d"), [
        "CHECK",
        "CANCEL",
        "CHECK",
        `CheckLinks.Ended ${second}/stopped`,
      ]);
    }),
);

it.effect("a server that shuts down ends its runs, and changes no state", () =>
  Effect.gen(function* () {
    const { runner, codes, waiting, closed } = yield* startRunner;
    const storage = makeMemoryStorage();
    const scope = yield* Scope.make();
    const { host, start, send } = yield* startServer({
      chart: document,
      runner,
      codes,
      storage,
    }).pipe(Scope.provide(scope));
    yield* start("d");
    yield* send("d", "CHECK", { links: ["/gone", "/slow"] });
    yield* awaitDeadLink(host.states("d"));
    yield* waiting;
    const saved = yield* storage.get("d");
    yield* Scope.close(scope, Exit.void);
    assert.equal(yield* closed, saved!.runs[0]!.id);
    assert.deepEqual(yield* storage.get("d"), saved);
    assert.deepEqual(saved!.state, {
      _tag: "Checking",
      links: ["/gone", "/slow"],
      dead: ["/gone"],
    });
  }),
);

it.effect("a deploy stops a run that goes on at the runner, and keeps the last state", () =>
  Effect.gen(function* () {
    const { runner, codes, waiting, closed, closings } = yield* startRunner;
    const { connection } = yield* connectLoosely(runner);
    const storage = makeMemoryStorage();
    const scope = yield* Scope.make();
    const before = yield* startServer({
      chart: document,
      runner: connection,
      codes,
      storage,
    }).pipe(Scope.provide(scope));
    yield* before.start("d");
    yield* before.send("d", "CHECK", { links: ["/slow", "/gone"] });
    yield* waiting;
    yield* Scope.close(scope, Exit.void);
    // The runner hasn't noticed that this server is gone.
    assert.equal(yield* Queue.size(closings), 0);

    const { host, send } = yield* startServer({
      chart: document,
      runner,
      codes,
      storage,
      version: "B",
    });
    yield* host.resume("B");
    assert.equal(yield* closed, (yield* host.saved("d"))!.runs[0]!.id);
    assert.deepEqual(
      yield* send("d", "CANCEL"),
      new Core.Refused({ reason: '"Document" is on version "A", which no longer runs.' }),
    );
    assert.deepEqual(yield* host.state("d"), {
      _tag: "Checking",
      links: ["/slow", "/gone"],
      dead: [],
    });
    assert.deepEqual(
      (yield* host.history("d")).map(({ tag }) => tag),
      ["CHECK", "CANCEL"],
    );
  }),
);

const breaks = [
  { what: "breaks", rest: Stream.fail("The connection broke.") },
  { what: "ends without saying how the program stopped", rest: Stream.empty },
];
it.effect.each(breaks)(
  "a program is lost if its connection $what, and its run is stopped, never repeated",
  ({ rest }) =>
    Effect.gen(function* () {
      const { runner, codes, waiting, closed } = yield* startRunner;
      const { connection, started } = yield* connectLoosely(runner, (events) =>
        Stream.concat(onlyFirst(events), Stream.unwrap(Effect.as(waiting, rest))),
      );
      const { host, start, send } = yield* startServer({
        chart: document,
        runner: connection,
        codes,
      });
      yield* start("d");
      yield* send("d", "CHECK", { links: ["/slow"] });
      yield* host.states("d").pipe(Core.waitFor(CheckLost));
      assert.deepEqual(started, [yield* closed]);
    }),
);

it.effect("a program is lost after 45 seconds without a word from the runner", () =>
  Effect.gen(function* () {
    const { runner, codes, waiting, closed } = yield* startRunner;
    const { connection, started } = yield* connectLoosely(runner, (events) =>
      Stream.concat(onlyFirst(events), Stream.never),
    );
    const { host, start, send } = yield* startServer({
      chart: document,
      runner: connection,
      codes,
    });
    yield* start("d");
    yield* send("d", "CHECK", { links: ["/slow"] });
    yield* waiting;
    yield* TestClock.adjust("44 seconds");
    assert.deepEqual(yield* host.state("d"), new Checking({ links: ["/slow"], dead: [] }));
    yield* TestClock.adjust("1 second");
    yield* host.states("d").pipe(Core.waitFor(CheckLost));
    assert.deepEqual(started, [yield* closed]);
  }),
);

it.effect("a run the runner was already given is lost, and stopped there", () =>
  Effect.gen(function* () {
    const { runner, codes, waiting, closed } = yield* startRunner;
    const servers = yield* Effect.forEach(["/slow", "/gone"], (link) =>
      Effect.gen(function* () {
        // Without the other's storage, it gives its actor's run the same id.
        const { host, start, send } = yield* startServer({ chart: document, runner, codes });
        yield* start("d");
        yield* send("d", "CHECK", { links: [link] });
        if (link === "/slow") yield* waiting;
        return host;
      }),
    );
    yield* servers[1]!.states("d").pipe(Core.waitFor(CheckLost));
    assert.equal(yield* closed, (yield* servers[1]!.history("d"))[1]!.sender);
    yield* servers[0]!.states("d").pipe(Core.waitFor(CheckCancelled));
  }),
);

it.effect(
  "a program without code or settings fails with the reason, before it reaches the runner",
  () =>
    Effect.gen(function* () {
      const { runner, codes } = yield* startRunner;
      const { connection, started } = yield* connectLoosely(runner);
      const fail = Effect.fnUntraced(function* (
        options: Pick<Parameters<typeof startServer>[0], "codes" | "settingsOf">,
      ) {
        const { host, start, send } = yield* startServer({
          chart: document,
          runner: connection,
          ...options,
        });
        yield* start("d");
        yield* send("d", "CHECK", { links: [] });
        const { error } = yield* host.states("d").pipe(Core.waitFor(CheckFailed));
        return error;
      });
      assert.equal(yield* fail({ codes: new Map() }), "This program has no code to send.");
      assert.equal(
        yield* fail({ codes, settingsOf: () => Effect.fail("No key works.") }),
        "No key works.",
      );
      assert.deepEqual(started, []);
    }),
);

it.effect(
  "a program whose message or update the server can't keep is stopped, and has failed without quoting it",
  () =>
    Effect.gen(function* () {
      const { runner, codes, closed } = yield* startRunner;
      // The runner stops the run only if it's asked to.
      const { connection } = yield* connectLoosely(runner);
      const { host, start, send, heard } = yield* startServer({
        chart: document,
        runner: connection,
        codes,
        onUpdate: () => Effect.die(new Error("The transcript is full.")),
        save: ({ tag }) =>
          tag === "DEAD_LINK" ? Effect.die(new Error("Disk full.")) : Effect.void,
      });
      const error = "the run stopped unexpectedly. The server log has the details.";
      for (const [id, link] of [
        ["message", "/gone"],
        ["update", "/told"],
      ] as const) {
        yield* start(id);
        yield* send(id, "CHECK", { links: [link, "/slow"] });
        assert.deepEqual(
          yield* host.states(id).pipe(Core.waitFor(CheckFailed)),
          new CheckFailed({ dead: [], error }),
        );
        const run = yield* closed;
        assert.deepEqual(yield* heard(id), ["CHECK", `CheckLinks.Failed ${run}/stopped`]);
      }
    }),
);

it.effect("what a program tells is handled in order, one after the other", () =>
  Effect.gen(function* () {
    const { runner, codes, waiting } = yield* startRunner;
    const isHandled = yield* Deferred.make<void>();
    const updates: unknown[] = [];
    const { host, start, send } = yield* startServer({
      chart: document,
      runner,
      codes,
      onUpdate: ({ actor }, { update }) =>
        Effect.andThen(
          Effect.sync(() => void updates.push([actor, update])),
          Deferred.await(isHandled),
        ),
    });
    yield* start("d");
    yield* send("d", "CHECK", { links: ["/told", "/gone", "/slow"] });
    // The program is past its dead link, but the update before it isn't handled yet.
    yield* waiting;
    assert.deepEqual(updates, [["d", update]]);
    const checking = { links: ["/told", "/gone", "/slow"] };
    assert.deepEqual(yield* host.state("d"), new Checking({ ...checking, dead: [] }));
    yield* Deferred.succeed(isHandled, undefined);
    yield* awaitDeadLink(host.states("d"));
  }),
);

class Ready extends Core.State<Ready>()("Ready", {}) {}
class Racing extends Core.State<Racing>()("Racing", {
  startedAt: Schema.Date,
  laps: Schema.Array(Schema.Number),
}) {}
class Finished extends Core.State<Finished>()("Finished", { laps: Schema.Array(Schema.Number) }) {}
class Abandoned extends Core.State<Abandoned>()("Abandoned", {}) {}
class RaceState extends Core.State<RaceState>()(
  "RaceState",
  {},
  { states: [Ready, Racing, Finished, Abandoned], initial: Ready },
) {}
class Race extends Core.Actor<Race>()("Race", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("START", { payload: { startedAt: Schema.Date } }),
    Core.Message.make("LAP", { payload: Schema.Date }),
    Core.Message.make("END"),
  ),
}) {}
const race = Race.statechart({
  state: RaceState,
  transitions: [
    Core.transition({
      from: Ready,
      tag: "START",
      to: Racing,
      triggers: Core.invoke(Stopwatch, { forward: ["LAP", "END"] }),
    }),
    Core.transition({ from: Racing, tag: "MEASURED", to: Racing }),
    Core.transition({ from: Racing, when: Stopwatch.Ended, to: Finished }),
    Core.transition({ from: Racing, when: Stopwatch.Stopped, to: Abandoned }),
  ],
}).implement({
  reducers: {
    START: ({ payload: { startedAt } }) => new Racing({ startedAt, laps: [] }),
    MEASURED: ({ state: { startedAt, laps }, payload }) =>
      new Racing({ startedAt, laps: [...laps, payload] }),
    Stopwatch: {
      Ended: ({ state: { laps } }) => new Finished({ laps }),
      Stopped: () => new Abandoned(),
    },
  },
  programs: { Stopwatch: stopwatch },
});

const startedAt = "2026-01-01T00:00:00.000Z";

it.effect("messages sent before the runner knows the run wait for it", () =>
  Effect.gen(function* () {
    const runner = yield* makePrograms({ places: [workerdPlace], implementations: [] });
    const areReady = yield* Deferred.make<void>();
    const { host, start, send } = yield* startServer({
      chart: race,
      runner,
      codes: new Map([[stopwatch, yield* bundle("stopwatch")]]),
      settingsOf: () => Effect.as(Deferred.await(areReady), new Map()),
    });
    yield* start("r");
    yield* send("r", "START", { startedAt });
    yield* send("r", "LAP", "2026-01-01T00:00:01.000Z");
    yield* send("r", "LAP", "2026-01-01T00:00:02.000Z");
    yield* send("r", "END");
    yield* Deferred.succeed(areReady, undefined);
    assert.deepEqual(
      yield* host.states("r").pipe(Core.waitFor(Finished, Abandoned)),
      new Finished({ laps: [1000, 2000] }),
    );
  }),
);

const failures = [
  { what: "bad connection", failure: Effect.fail("No answer.") },
  { what: "connection the runner itself lost", failure: Effect.die(new Error("Connection lost.")) },
];
it.effect.each(failures)(
  "a program gets each message once and in order over a $what",
  ({ failure }) =>
    Effect.gen(function* () {
      const runner = yield* makePrograms({ places: [workerdPlace], implementations: [] });
      const failed = yield* Queue.unbounded<void>();
      let attempts = 0;
      const { host, start, send } = yield* startServer({
        chart: race,
        runner: {
          ...runner,
          // The first message gets lost, then arrives without the server hearing that it did.
          sendToProgram: (message) =>
            Effect.suspend(() => {
              if (++attempts > 2) return runner.sendToProgram(message);
              return (attempts === 1 ? Effect.void : runner.sendToProgram(message)).pipe(
                Effect.andThen(Queue.offer(failed, undefined)),
                Effect.andThen(failure),
              );
            }),
        },
        codes: new Map([[stopwatch, yield* bundle("stopwatch")]]),
      });
      yield* start("r");
      yield* send("r", "START", { startedAt });
      yield* send("r", "LAP", "2026-01-01T00:00:01.000Z");
      yield* send("r", "LAP", "2026-01-01T00:00:02.000Z");
      yield* send("r", "END");
      yield* Queue.take(failed);
      yield* TestClock.adjust("100 millis");
      yield* Queue.take(failed);
      yield* TestClock.adjust("200 millis");
      assert.deepEqual(
        yield* host.states("r").pipe(Core.waitFor(Finished, Abandoned)),
        new Finished({ laps: [1000, 2000] }),
      );
    }),
);

it.effect("a message that comes too late for its program is dropped, and the chart goes on", () =>
  Effect.gen(function* () {
    const runner = yield* makePrograms({ places: [workerdPlace], implementations: [] });
    const refusals: string[] = [];
    const { host, start, send } = yield* startServer({
      chart: race,
      runner: {
        ...runner,
        // This one overtakes the program's end, which the server hasn't heard of yet.
        sendToProgram: (message) =>
          message.tag === "LAP"
            ? Effect.andThen(
                Effect.sync(() => void refusals.push(message.tag)),
                Effect.fail(new NotRunning()),
              )
            : runner.sendToProgram(message),
      },
      codes: new Map([[stopwatch, yield* bundle("stopwatch")]]),
    });
    yield* start("r");
    yield* send("r", "START", { startedAt });
    yield* send("r", "LAP", "2026-01-01T00:00:01.000Z");
    yield* send("r", "END");
    assert.deepEqual(
      yield* host.states("r").pipe(Core.waitFor(Finished, Abandoned)),
      new Finished({ laps: [] }),
    );
    assert.deepEqual(refusals, ["LAP"]);
  }),
);

it.effect(
  "an actor instructs one agent, which stays open from step to step and stops with it",
  () =>
    Effect.gen(function* () {
      const { place, closed } = yield* watchClosing({ ...workerdPlace, offer: ["browser"] });
      const asked: string[] = [];
      const browser = implementationOf(Browser, () =>
        Effect.succeed({
          hasPage: (url) => Effect.sync(() => asked.push(`hasPage ${url}`)).pipe(Effect.as(false)),
          findPage: (url) =>
            Effect.sync(() => asked.push(`findPage ${url}`)).pipe(Effect.as("/plans")),
        }),
      );
      const runner = yield* makePrograms({ places: [place], implementations: [browser] });
      const instructions: string[] = [];
      const { host, start, send } = yield* startServer({
        chart: documentWithAgent,
        runner: {
          ...runner,
          sendToProgram: (message) =>
            Effect.andThen(
              Effect.sync(() => void instructions.push(message.messageId)),
              runner.sendToProgram(message),
            ),
        },
        codes: new Map([[agent, yield* bundle("link-agent")]]),
      });
      yield* start("d");
      yield* send("d", "REVIEW", { url: "/pricing" });
      const check = (yield* host.saved("d"))!.runs[0]!.id;
      assert.deepEqual(
        yield* host.states("d").pipe(Core.waitFor(Reviewed, NotReviewed)),
        new Reviewed({ url: "/pricing", page: "/plans" }),
      );
      const run = yield* Queue.take(closed);
      assert.deepEqual(asked, ["hasPage /pricing", "findPage /pricing"]);

      // All of it came from one run, and each answer counts as that of the instruction before it.
      const [first, second] = instructions;
      assert.deepEqual(
        (yield* host.history(check))
          .filter(({ id }) => id.startsWith(`${run}/`))
          .map(({ tag, sender }) => [tag, sender]),
        [
          ["READY", run],
          ["PAGE_GONE", first],
          ["SEARCHED", second],
        ],
      );
      assert.lengthOf(instructions, 2);
    }),
);

const expected = {
  calculator: Schema.decodeSync(StepCalculator)({
    id: "sum",
    version: 1,
    kind: "script",
    inputs: {},
    outputs: { total: "total0" },
  }),
  fields: [Schema.decodeSync(Field)({ id: "total0", label: "Total", type: "number" })],
};

it.effect("a calculation runs the code T45 was built with, on settings only the runner reads", () =>
  Effect.gen(function* () {
    const runner = yield* makePrograms({
      places: [
        withMachine(workerdPlace, {
          name: "machine",
          offer: ["shell"],
          machine: { runScript: ({ inputs }) => Effect.succeed({ total: inputs.price! }) },
        }),
      ],
      implementations,
    });
    const settings: CapabilitySettings = {
      _tag: "Scripts",
      request: { entrypoint: "sum.ts", files: {}, inputs: { price: 3 } },
    };
    const { host, start, send } = yield* startServer({
      chart: calculation,
      runner,
      codes: new Map(Object.entries(programs).map(([name, program]) => [program, code[name]!])),
      settingsOf: () => Effect.succeed(new Map([[Scripts.key, settings]])),
    });
    yield* start("c", { expected, calculated: null });
    yield* send("c", "INPUTS_CHANGED", { revision: "a" });
    assert.deepEqual(
      yield* host.states("c").pipe(Core.waitFor(Calculated, NotCalculated)),
      new Calculated({ expected, revision: "a" }),
    );
    assert.deepEqual(
      (yield* host.history("c")).flatMap(({ tag, payload }) =>
        tag === "CALCULATED" ? [payload] : [],
      ),
      [{ output: { total: 3 } }],
    );
  }),
);
