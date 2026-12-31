import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";
import { makeMemoryStorage } from "../src/memory.ts";
import { only, startServer } from "./host.testkit.ts";

// One counter, and everything that can send it a message.
class Counting extends Core.State<Counting>()("Counting", { count: Schema.Number }) {}
class Count extends Core.State<Count>()("count", {}, { states: [Counting], initial: Counting }) {}
class CodeIdle extends Core.State<CodeIdle>()("CodeIdle", {}) {}
class CodeRunning extends Core.State<CodeRunning>()("CodeRunning", {}) {}
class ByCode extends Core.State<ByCode>()(
  "code",
  {},
  { states: [CodeIdle, CodeRunning], initial: CodeIdle },
) {}
class ChartIdle extends Core.State<ChartIdle>()("ChartIdle", {}) {}
class ChartRunning extends Core.State<ChartRunning>()("ChartRunning", {}) {}
class ByChart extends Core.State<ByChart>()(
  "chart",
  {},
  { states: [ChartIdle, ChartRunning], initial: ChartIdle },
) {}
class Shared extends Core.State<Shared>()("Shared", {}, { parallel: [Count, ByCode, ByChart] }) {}

const added = Core.MessageGroup.make(Core.Message.make("ADDED"));
class AddByCode extends Core.Program<AddByCode>()("AddByCode", { outgoing: added }) {}
class AddByChart extends Core.Program<AddByChart>()("AddByChart", { outgoing: added }) {}

const chart = Core.Actor()("Counter", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("INCREMENT"),
    Core.Message.make("RESET"),
    Core.Message.make("TIME_IS_UP"),
    Core.Message.make("RUN"),
  ),
}).statechart({
  state: Shared,
  transitions: [
    Core.transition({ from: Counting, tag: "INCREMENT", to: Counting }),
    Core.transition({ from: Counting, tag: "RESET", to: Counting }),
    Core.transition({ from: Counting, tag: "TIME_IS_UP", after: 3000, to: Counting }),
    Core.transition({ from: Counting, tag: "ADDED", to: Counting }),
    Core.transition({ from: CodeIdle, tag: "RUN", to: CodeRunning, triggers: AddByCode }),
    Core.transition({ from: ChartIdle, tag: "RUN", to: ChartRunning, triggers: AddByChart }),
    Core.transition({ from: CodeRunning, when: AddByCode.Stopped, to: CodeIdle }),
    Core.transition({ from: ChartRunning, when: AddByChart.Stopped, to: ChartIdle }),
  ],
});
const increment = ({ state }: { readonly state: Counting }) =>
  new Counting({ count: state.count + 1 });

class Waiting extends Core.State<Waiting>()("Waiting", {}) {}
class Done extends Core.State<Done>()("Done", {}) {}
class WaitState extends Core.State<WaitState>()(
  "WaitState",
  {},
  { states: [Waiting, Done], initial: Waiting },
) {}
class Wait extends Core.Program<Wait>()("Wait", {}) {}
const addByChart = AddByChart.statechart({
  state: WaitState,
  start: "BEGIN",
  transitions: [
    Core.transition({ from: Waiting, tag: "BEGIN", to: Waiting, triggers: Wait }),
    Core.transition({ from: Waiting, when: Wait.Stopped, to: Done }),
  ],
}).implement({
  reducers: { BEGIN: () => new Waiting(), Wait: { Stopped: () => new Done() } },
  emit: (state) => (state._tag === "Done" ? { tag: "ADDED", payload: undefined } : undefined),
  programs: { Wait: () => Effect.sleep(2000) },
});
const counter = chart.implement({
  reducers: {
    INCREMENT: increment,
    ADDED: increment,
    RESET: () => new Counting({ count: 0 }),
    TIME_IS_UP: () => new Counting({ count: -1 }),
    RUN: ({ state }) => (state._tag === "CodeIdle" ? new CodeRunning() : new ChartRunning()),
    AddByCode: { Stopped: () => new CodeIdle() },
    AddByChart: { Stopped: () => new ChartIdle() },
  },
  programs: {
    AddByCode: AddByCode.implement({
      run: ({ emit }) => Effect.andThen(Effect.sleep(1000), emit.ADDED()),
    }),
    AddByChart: addByChart,
  },
});
const initial = new Shared({ count: new Counting({ count: 5 }) });

it.effect("each message changes the state, whoever sends it", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(counter, { initial });
    const count = Effect.map(actor.state, ({ count }) => (count as Counting).count);
    const waitForCount = (expected: number) =>
      actor.states.pipe(
        Stream.filter(({ count }) => (count as Counting).count === expected),
        Stream.runHead,
      );
    yield* actor.send.RUN();
    assert.equal(yield* count, 5);
    // A person, and then a webhook.
    yield* actor.send.INCREMENT();
    assert.equal(yield* count, 6);
    yield* actor.send.RESET();
    assert.equal(yield* count, 0);
    // The program.
    yield* TestClock.adjust(1000);
    yield* waitForCount(1);
    // The other chart.
    yield* TestClock.adjust(1000);
    yield* waitForCount(2);
    // The timer.
    yield* TestClock.adjust(1000);
    yield* waitForCount(-1);
  }),
);

it.effect("a message the counter doesn't take, or not from this sender, changes nothing", () =>
  Effect.gen(function* () {
    const { host, work, say } = yield* startServer({
      storage: makeMemoryStorage(),
      resolve: only(counter, "A"),
    });
    const send = (id: string, tag: string) =>
      host.send({ actor: "counter", id, version: "A", tag, payload: null });
    yield* host.start({
      id: "counter",
      chart: "Counter",
      version: "A",
      state: { version: "A", value: initial },
    });
    yield* send("1", "RUN");
    const run = work.find(({ type }) => type === "start")!.run;
    const before = yield* host.state("counter");

    const refused = [
      yield* send("2", "PASS"),
      // The program's message, from outside.
      yield* send("3", "ADDED"),
      // A message for people, from the program.
      yield* say(run, "RESET"),
      // How the program stopped, said by the program and not by the engine.
      yield* say(run, "AddByCode.Ended", { _tag: "Ended" }),
    ];
    assert.deepEqual(refused, [
      new Core.Refused({ reason: '"Counter" doesn\'t take "PASS" from outside.' }),
      new Core.Refused({ reason: '"Counter" doesn\'t take "ADDED" from outside.' }),
      new Core.Refused({ reason: '"AddByCode" doesn\'t declare "RESET".' }),
      new Core.Refused({ reason: '"AddByCode" doesn\'t declare "AddByCode.Ended".' }),
    ]);
    assert.deepEqual(yield* host.state("counter"), before);

    assert.equal((yield* send("4", "INCREMENT"))._tag, "Accepted");
    assert.equal((yield* say(run, "ADDED"))._tag, "Accepted");
    assert.notDeepEqual(yield* host.state("counter"), before);
  }),
);

it("a reducer is a plain function: the same state and message give the same state", () => {
  const add = () => counter.reduce(new Counting({ count: 1 }), "INCREMENT", undefined)?.next;
  assert.deepEqual([add(), add()], [new Counting({ count: 2 }), new Counting({ count: 2 })]);
});
