import { assert, it } from "@effect/vitest";
import { Data, Deferred, Effect, Schema } from "effect";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";

// ── One program ────────────────────────────────────────────────────────────────────────────────
class Draft extends Core.State<Draft>()("Draft", {}) {}
class Checking extends Core.State<Checking>()("Checking", { notes: Schema.Number }) {}
class Checked extends Core.State<Checked>()("Checked", { dead: Schema.Number }) {}
class NotChecked extends Core.State<NotChecked>()("NotChecked", { why: Schema.String }) {}
class DocumentState extends Core.State<DocumentState>()(
  "DocumentState",
  {},
  { states: [Draft, Checking, Checked, NotChecked], initial: Draft },
) {}

class CheckLinks extends Core.Program<CheckLinks>()("CheckLinks", {
  outgoing: Core.MessageGroup.make(
    Core.Message.make("CHECKED", { payload: { dead: Schema.Number } }),
  ),
}) {}
class Document extends Core.Actor<Document>()("Document", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("CHECK"),
    Core.Message.make("NOTE"),
    Core.Message.make("CANCEL"),
  ),
}) {}

const chart = Document.statechart({
  state: DocumentState,
  transitions: [
    Core.transition({ from: Draft, tag: "CHECK", to: Checking, triggers: CheckLinks }),
    Core.transition({ from: Checking, tag: "CHECK", to: Checking, triggers: CheckLinks }),
    Core.transition({ from: Checking, tag: "NOTE", to: Checking }),
    Core.transition({ from: Checking, tag: "CANCEL", to: Draft }),
    Core.transition({ from: Checking, tag: "CHECKED", to: Checked }),
    Core.transition({ from: Checking, when: CheckLinks.Failed, to: NotChecked }),
    Core.transition({ from: Checking, when: CheckLinks.Stopped, to: NotChecked }),
  ],
});
const reducers = chart.reducers({
  CHECK: () => new Checking({ notes: 0 }),
  NOTE: ({ state }) => new Checking({ notes: state.notes + 1 }),
  CANCEL: () => new Draft(),
  CHECKED: ({ payload }) => new Checked(payload),
  CheckLinks: {
    Failed: ({ payload }) => new NotChecked({ why: payload.error }),
    Stopped: ({ payload }) => new NotChecked({ why: payload._tag }),
  },
});
const started = (run: Core.Code<typeof CheckLinks.definition, never>["run"]) =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(
      chart.implement({ reducers, programs: { CheckLinks: CheckLinks.implement({ run }) } }),
    );
    yield* actor.send.CHECK();
    return actor;
  });

it.effect("a program that answers and then ends leaves the answer in place", () =>
  Effect.gen(function* () {
    const actor = yield* started(({ emit }) => emit.CHECKED({ dead: 1 }));
    yield* actor.states.pipe(Core.waitFor(Checked));
    yield* TestClock.adjust(1000);
    assert.deepEqual(yield* actor.state, new Checked({ dead: 1 }));
  }),
);

it.effect("a program that fails after its answer changes nothing", () =>
  Effect.gen(function* () {
    const actor = yield* started(({ emit }) =>
      Effect.andThen(emit.CHECKED({ dead: 1 }), Effect.fail("too late")),
    );
    yield* actor.states.pipe(Core.waitFor(Checked));
    yield* TestClock.adjust(1000);
    assert.deepEqual(yield* actor.state, new Checked({ dead: 1 }));
  }),
);

it.effect("Stopped covers a program that ends without an answer", () =>
  Effect.gen(function* () {
    const actor = yield* started(() => Effect.void);
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(NotChecked)),
      new NotChecked({ why: "Ended" }),
    );
  }),
);

it.effect("Stopped covers a program that interrupts itself", () =>
  Effect.gen(function* () {
    const actor = yield* started(() => Effect.interrupt);
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(NotChecked)),
      new NotChecked({ why: "Cancelled" }),
    );
  }),
);

it.effect("a transition for one stop goes before the one for Stopped", () =>
  Effect.gen(function* () {
    const actor = yield* started(() => Effect.fail("offline"));
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(NotChecked)),
      new NotChecked({ why: "offline" }),
    );
  }),
);

it.effect("leaving the state stops the program, and the parent isn't told it was cancelled", () =>
  Effect.gen(function* () {
    const interrupted = yield* Deferred.make<void>();
    const actor = yield* started(() =>
      Effect.onInterrupt(Effect.never, () => Deferred.succeed(interrupted, undefined)),
    );
    yield* actor.send.CANCEL();
    yield* Deferred.await(interrupted);
    assert.deepEqual(yield* actor.state, new Draft());
  }),
);

it.effect("starting the program again ignores how the old one stopped", () =>
  Effect.gen(function* () {
    let runs = 0;
    const interrupted = yield* Deferred.make<void>();
    const actor = yield* started(({ emit }) =>
      ++runs === 1
        ? Effect.onInterrupt(Effect.never, () => Deferred.succeed(interrupted, undefined))
        : Effect.andThen(Effect.sleep(100), emit.CHECKED({ dead: runs })),
    );
    yield* actor.send.CHECK();
    yield* Deferred.await(interrupted);
    assert.deepEqual(yield* actor.state, new Checking({ notes: 0 }));
    yield* TestClock.adjust(100);
    assert.deepEqual(yield* actor.states.pipe(Core.waitFor(Checked)), new Checked({ dead: 2 }));
  }),
);

it.effect("updating the state's data keeps the program running", () =>
  Effect.gen(function* () {
    const actor = yield* started(({ emit }) =>
      Effect.andThen(Effect.sleep(100), emit.CHECKED({ dead: 1 })),
    );
    assert.deepEqual(
      yield* actor.send.NOTE(),
      new Core.Accepted({ state: new Checking({ notes: 1 }) }),
    );
    yield* TestClock.adjust(100);
    assert.deepEqual(yield* actor.states.pipe(Core.waitFor(Checked)), new Checked({ dead: 1 }));
  }),
);

// ── A program without messages ─────────────────────────────────────────────────────────────────
class Queued extends Core.State<Queued>()("Queued", {}) {}
class Working extends Core.State<Working>()("Working", {}) {}
class Over extends Core.State<Over>()("Over", {}) {}
class JobState extends Core.State<JobState>()(
  "JobState",
  {},
  { states: [Draft, Queued, Working, Over], initial: Draft },
) {}
class Job extends Core.Program<Job>()("Job", {}) {}
class Owner extends Core.Actor<Owner>()("Owner", {
  incoming: Core.MessageGroup.make(Core.Message.make("GO")),
}) {}

// ── The same program in two regions ────────────────────────────────────────────────────────────
function copy(name: "left" | "right") {
  class Idle extends Core.State<Idle>()(`${name}Idle`, {}) {}
  class Busy extends Core.State<Busy>()(`${name}Busy`, {}) {}
  class Broken extends Core.State<Broken>()(`${name}Broken`, {}) {}
  return { Idle, Busy, Broken };
}
const left = copy("left");
const right = copy("right");
class Left extends Core.State<Left>()(
  "left",
  {},
  { states: [left.Idle, left.Busy, left.Broken], initial: left.Idle },
) {}
class Right extends Core.State<Right>()(
  "right",
  {},
  { states: [right.Idle, right.Busy, right.Broken], initial: right.Idle },
) {}
class Both extends Core.State<Both>()("Both", {}, { parallel: [Left, Right] }) {}

it.effect("only the region whose program failed hears about it", () =>
  Effect.gen(function* () {
    let runs = 0;
    const actor = yield* Adapter.createActor(
      Owner.statechart({
        state: Both,
        transitions: [
          Core.transition({ from: left.Idle, tag: "GO", to: left.Busy, triggers: Job }),
          Core.transition({ from: right.Idle, tag: "GO", to: right.Busy, triggers: Job }),
          Core.transition({ from: left.Busy, when: Job.Stopped, to: left.Broken }),
          Core.transition({ from: right.Busy, when: Job.Stopped, to: right.Broken }),
        ],
      }).implement({
        reducers: {
          GO: ({ state }) => (state._tag === "leftIdle" ? new left.Busy() : new right.Busy()),
          Job: {
            Stopped: ({ state }) =>
              state._tag === "leftBusy" ? new left.Broken() : new right.Broken(),
          },
        },
        programs: { Job: () => (++runs === 1 ? Effect.fail("first") : Effect.never) },
      }),
    );
    yield* actor.send.GO();
    yield* actor.states.pipe(Core.waitFor(left.Broken));
    const both = yield* actor.state;
    assert.equal(both._tag, "Both");
    assert.equal(both._tag === "Both" && both.right._tag, "rightBusy");
  }),
);

it.effect("a parallel state can react for all its regions", () =>
  Effect.gen(function* () {
    class GaveUp extends Core.State<GaveUp>()("GaveUp", {}) {}
    class Root extends Core.State<Root>()("Root", {}, { states: [Both, GaveUp], initial: Both }) {}
    let runs = 0;
    const interrupted = yield* Deferred.make<void>();
    const actor = yield* Adapter.createActor(
      Owner.statechart({
        state: Root,
        transitions: [
          Core.transition({ from: left.Idle, tag: "GO", to: left.Busy, triggers: Job }),
          Core.transition({ from: right.Idle, tag: "GO", to: right.Busy, triggers: Job }),
          Core.transition({ from: Both, when: Job.Stopped, to: GaveUp }),
        ],
      }).implement({
        reducers: {
          GO: ({ state }) => (state._tag === "leftIdle" ? new left.Busy() : new right.Busy()),
          Job: { Stopped: () => new GaveUp() },
        },
        programs: {
          Job: () =>
            ++runs === 1
              ? Effect.andThen(Effect.sleep(10), Effect.fail("first"))
              : Effect.onInterrupt(Effect.never, () => Deferred.succeed(interrupted, undefined)),
        },
      }),
    );
    yield* actor.send.GO();
    yield* TestClock.adjust(10);
    yield* actor.states.pipe(Core.waitFor(GaveUp));
    yield* Deferred.await(interrupted);
  }),
);

it("a parallel state's transition for one stop goes before its regions' ones for Stopped", () => {
  class GaveUp extends Core.State<GaveUp>()("GaveUp", {}) {}
  class Root extends Core.State<Root>()("Root", {}, { states: [Both, GaveUp], initial: Both }) {}
  const { reduce } = Owner.statechart({
    state: Root,
    transitions: [
      Core.transition({ from: left.Idle, tag: "GO", to: left.Busy, triggers: Job }),
      Core.transition({ from: left.Busy, when: Job.Stopped, to: left.Broken }),
      Core.transition({ from: Both, when: Job.Failed, to: GaveUp }),
    ],
  }).implement({
    reducers: {
      GO: () => new left.Busy(),
      Job: { Stopped: () => new left.Broken(), Failed: () => new GaveUp() },
    },
    programs: { Job: () => Effect.void },
  });
  const stop = (name: string) =>
    reduce(new Both({ left: new left.Busy() }), `Job.${name}`, undefined, left.Busy)?.next;
  assert.deepEqual(stop("Failed"), new GaveUp());
  assert.deepEqual(stop("Ended"), new Both({ left: new left.Broken() }));
});

// ── A parallel state that moves one of its regions ─────────────────────────────────────────────
class Waiting extends Core.State<Waiting>()("Waiting", {}) {}
class Ringing extends Core.State<Ringing>()("Ringing", {}) {}
class Missed extends Core.State<Missed>()("Missed", {}) {}
class Phone extends Core.State<Phone>()(
  "phone",
  {},
  { states: [Waiting, Ringing, Missed], initial: Waiting },
) {}
class Desk extends Core.State<Desk>()("Desk", {}, { parallel: [Phone, Left] }) {}

it.effect("a region moved by its parallel state gets the timers of its new state", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(
      Core.Actor()("Desk", {
        incoming: Core.MessageGroup.make(Core.Message.make("CALL"), Core.Message.make("TIMEOUT")),
      })
        .statechart({
          state: Desk,
          transitions: [
            Core.transition({ from: Desk, tag: "CALL", to: Desk }),
            Core.transition({ from: Ringing, tag: "TIMEOUT", after: 100, to: Missed }),
          ],
        })
        .implement({
          reducers: {
            CALL: ({ state }) => new Desk({ ...state, phone: new Ringing() }),
            TIMEOUT: () => new Missed(),
          },
        }),
    );
    assert.deepEqual(
      yield* actor.send.CALL(),
      new Core.Accepted({ state: new Desk({ phone: new Ringing() }) }),
    );
    yield* TestClock.adjust(100);
    yield* actor.states.pipe(Core.waitFor(Missed));
  }),
);

// ── How a program written as a chart fails ─────────────────────────────────────────────────────
it.effect("a chart that goes to Failed fails its program, as code does by failing", () =>
  Effect.gen(function* () {
    class Root extends Core.State<Root>()(
      "Root",
      {},
      { states: [Draft, Core.Failed], initial: Draft },
    ) {}
    const CheckLinksByChart = CheckLinks.statechart({
      state: Root,
      start: "BEGIN",
      transitions: [Core.transition({ from: Draft, tag: "BEGIN", to: Core.Failed })],
    }).implement({ reducers: { BEGIN: () => new Core.Failed({ error: "offline" }) } });
    for (const program of [
      CheckLinksByChart,
      CheckLinks.implement({ run: () => Effect.fail("offline") }),
    ]) {
      const actor = yield* Adapter.createActor(
        chart.implement({ reducers, programs: { CheckLinks: program } }),
      );
      yield* actor.send.CHECK();
      assert.deepEqual(
        yield* actor.states.pipe(Core.waitFor(NotChecked)),
        new NotChecked({ why: "offline" }),
      );
    }
  }),
);

it("each way to stop leads to its own transition, or to the one for Stopped", () => {
  const { reduce } = chart.implement({ reducers, programs: { CheckLinks: () => Effect.void } });
  const checking = new Checking({ notes: 0 });
  const stops = {
    Ended: new Core.Ended(),
    Failed: new Core.Failed({ error: "offline" }),
    Cancelled: new Core.Cancelled(),
    // Only a runner can lose a program, so this is the one stop the other tests can't produce.
    Lost: new Core.Lost(),
  };
  for (const [name, stop] of Object.entries(stops)) {
    const why = name === "Failed" ? "offline" : name;
    const result = reduce(checking, `CheckLinks.${name}`, stop, Checking);
    assert.deepEqual(result?.next, new NotChecked({ why }));
  }
});

it.effect("a chart ends once the program in its last state has stopped", () =>
  Effect.gen(function* () {
    let audited = false;
    const CheckLinksByChart = CheckLinks.statechart({
      state: JobState,
      start: "BEGIN",
      transitions: [
        Core.transition({ from: Draft, tag: "BEGIN", to: Over, triggers: Job }),
        Core.transition({ from: Over, when: Job.Stopped, to: Over }),
      ],
    }).implement({
      reducers: { BEGIN: () => new Over(), Job: { Stopped: ({ state }) => state } },
      programs: {
        Job: () =>
          Effect.andThen(
            Effect.sleep(100),
            Effect.sync(() => void (audited = true)),
          ),
      },
    });
    const actor = yield* Adapter.createActor(
      chart.implement({ reducers, programs: { CheckLinks: CheckLinksByChart } }),
    );
    yield* actor.send.CHECK();
    yield* TestClock.adjust(99);
    assert.deepEqual(yield* actor.state, new Checking({ notes: 0 }));
    yield* TestClock.adjust(1);
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(NotChecked)),
      new NotChecked({ why: "Ended" }),
    );
    assert.isTrue(audited);
  }),
);

// ── Answers, timers and names ──────────────────────────────────────────────────────────────────
class Waits extends Core.State<Waits>()("Waits", {}) {}
class Answered extends Core.State<Answered>()("Answered", { by: Schema.Number }) {}
class WaitsToo extends Core.State<WaitsToo>()("WaitsToo", {}) {}
class AnsweredToo extends Core.State<AnsweredToo>()("AnsweredToo", { by: Schema.Number }) {}
class First extends Core.State<First>()(
  "first",
  {},
  { states: [left.Idle, Waits, Answered], initial: left.Idle },
) {}
class Second extends Core.State<Second>()(
  "second",
  {},
  { states: [right.Idle, WaitsToo, AnsweredToo], initial: right.Idle },
) {}
class Pair extends Core.State<Pair>()("Pair", {}, { parallel: [First, Second] }) {}

it.effect("what a program says reaches every active state with a transition for it", () =>
  Effect.gen(function* () {
    let runs = 0;
    const actor = yield* Adapter.createActor(
      Owner.statechart({
        state: Pair,
        transitions: [
          Core.transition({ from: left.Idle, tag: "GO", to: Waits, triggers: CheckLinks }),
          Core.transition({ from: right.Idle, tag: "GO", to: WaitsToo, triggers: CheckLinks }),
          Core.transition({ from: Waits, tag: "CHECKED", to: Answered }),
          Core.transition({ from: WaitsToo, tag: "CHECKED", to: AnsweredToo }),
          Core.transition({ from: Waits, when: CheckLinks.Stopped, to: left.Idle }),
          Core.transition({ from: WaitsToo, when: CheckLinks.Stopped, to: right.Idle }),
        ],
      }).implement({
        reducers: {
          GO: ({ state }) => (state._tag === "leftIdle" ? new Waits() : new WaitsToo()),
          CHECKED: ({ state, payload: { dead } }) =>
            state._tag === "Waits" ? new Answered({ by: dead }) : new AnsweredToo({ by: dead }),
          CheckLinks: {
            Stopped: ({ state }) => (state._tag === "Waits" ? new left.Idle() : new right.Idle()),
          },
        },
        programs: {
          CheckLinks: ({ emit }) =>
            Effect.suspend(() => {
              const run = ++runs;
              return Effect.andThen(Effect.sleep(run * 10), emit.CHECKED({ dead: run }));
            }),
        },
      }),
    );
    yield* actor.send.GO();
    yield* TestClock.adjust(20);
    assert.deepEqual(
      yield* actor.state,
      new Pair({ first: new Answered({ by: 1 }), second: new AnsweredToo({ by: 1 }) }),
    );
  }),
);

it.effect("a timer of a state already left does nothing", () =>
  Effect.gen(function* () {
    class Gone extends Core.State<Gone>()("Gone", {}) {}
    class Root extends Core.State<Root>()("Root", {}, { states: [Desk, Gone], initial: Desk }) {}
    const actor = yield* Adapter.createActor(
      Core.Actor()("Desk", {
        incoming: Core.MessageGroup.make(Core.Message.make("RING"), Core.Message.make("LEAVE")),
      })
        .statechart({
          state: Root,
          transitions: [
            Core.transition({ from: Waiting, tag: "RING", after: 10, to: Ringing }),
            Core.transition({ from: Waiting, tag: "LEAVE", after: 10, to: Missed }),
            Core.transition({ from: Desk, tag: "LEAVE", to: Gone }),
          ],
        })
        .implement({
          reducers: {
            RING: () => new Ringing(),
            LEAVE: ({ state }) => (state._tag === "Waiting" ? new Missed() : new Gone()),
          },
        }),
    );
    yield* TestClock.adjust(10);
    assert.deepEqual(yield* actor.state, new Desk({ phone: new Ringing() }));
  }),
);

it.effect("a program with an invalid message is Failed, written as code or as a chart", () =>
  Effect.gen(function* () {
    class Count extends Core.Program<Count>()("Count", {
      outgoing: Core.MessageGroup.make(Core.Message.make("COUNTED", { payload: Schema.Int })),
    }) {}
    class Root extends Core.State<Root>()("Root", {}, { states: [Draft, Over], initial: Draft }) {}
    const byChart = Count.statechart({
      state: Root,
      start: "BEGIN",
      transitions: [Core.transition({ from: Draft, tag: "BEGIN", to: Over })],
    }).implement({
      reducers: { BEGIN: () => new Over() },
      emit: () => ({ tag: "COUNTED", payload: 1.5 }),
    });
    const byCode = Count.implement({ run: ({ emit }) => emit.COUNTED(1.5) });
    class Counting extends Core.State<Counting>()("Counting", {}) {}
    class CounterState extends Core.State<CounterState>()(
      "CounterState",
      {},
      { states: [Draft, Counting, NotChecked], initial: Draft },
    ) {}
    for (const program of [byChart, byCode]) {
      const actor = yield* Adapter.createActor(
        Owner.statechart({
          state: CounterState,
          transitions: [
            Core.transition({ from: Draft, tag: "GO", to: Counting, triggers: Count }),
            Core.transition({ from: Counting, when: Count.Stopped, to: NotChecked }),
          ],
        }).implement({
          reducers: {
            GO: () => new Counting(),
            Count: {
              Stopped: ({ payload }) =>
                new NotChecked({ why: payload._tag === "Failed" ? payload.error : payload._tag }),
            },
          },
          programs: { Count: program },
        }),
      );
      yield* actor.send.GO();
      assert.deepEqual(
        yield* actor.states.pipe(Core.waitFor(NotChecked)),
        new NotChecked({ why: 'Invalid program message "COUNTED".' }),
      );
    }
  }),
);

it.effect("a failure without a text still says what it was", () =>
  Effect.gen(function* () {
    class Offline extends Data.TaggedError("Offline")<{ readonly host: string }> {}
    const tagged = yield* started(() => Effect.fail(new Offline({ host: "a" })));
    assert.deepEqual(
      yield* tagged.states.pipe(Core.waitFor(NotChecked)),
      new NotChecked({ why: "Offline" }),
    );
    const plain = yield* started(() => Effect.fail({ code: 503 }));
    assert.include((yield* plain.states.pipe(Core.waitFor(NotChecked))).why, "503");
    const thrown = yield* started(() =>
      Effect.asVoid(Effect.tryPromise(() => Promise.reject(new Error("Not found")))),
    );
    assert.deepEqual(
      yield* thrown.states.pipe(Core.waitFor(NotChecked)),
      new NotChecked({ why: "Not found" }),
    );
  }),
);

const go = Core.transition({ from: Draft, tag: "GO", to: Working, triggers: Job });
const stopped = Core.transition({ from: Working, when: Job.Stopped, to: Over });

it("a chart must handle the stops in every state that runs the program", () => {
  // The types only see that some state handles them.
  assert.throws(
    () =>
      Owner.statechart({
        state: JobState,
        transitions: [
          go,
          stopped,
          Core.transition({ from: Over, tag: "GO", to: Queued, triggers: Job }),
        ],
      }),
    '"Queued" must say what happens on "Job.Ended".',
  );
  assert.throws(
    () =>
      Owner.statechart({
        state: JobState,
        transitions: [go, stopped, Core.transition({ from: Queued, when: Job.Failed, to: Over })],
      }),
    '"Queued" never runs "Job".',
  );
});

it("the state a transition goes to says which program starts", () => {
  class Other extends Core.Program<Other>()("Other", {}) {}
  assert.throws(
    () =>
      Owner.statechart({
        state: JobState,
        transitions: [
          go,
          stopped,
          Core.transition({ from: Draft, tag: "GO", to: Working, triggers: Other }),
          Core.transition({ from: Working, when: Other.Stopped, to: Over }),
        ],
      }),
    '"Draft" goes to "Working" on "GO" with different programs.',
  );
});

it("a message can't be mistaken for a program or for the start", () => {
  for (const name of ["Job", "Job.Stopped"])
    assert.throws(
      () =>
        Core.Actor()("Owner", {
          incoming: Core.MessageGroup.make(Core.Message.make("GO"), Core.Message.make(name)),
        }).statechart({ state: JobState, transitions: [go, stopped] }),
      'A message has the name of the program "Job".',
    );
  class Starter extends Core.Program<Starter>()("Starter", {
    outgoing: Core.MessageGroup.make(Core.Message.make("BEGIN")),
  }) {}
  assert.throws(
    () =>
      Owner.statechart({
        state: JobState,
        start: "BEGIN",
        transitions: [
          Core.transition({ from: Draft, tag: "BEGIN", to: Working, triggers: Starter }),
          Core.transition({ from: Working, when: Starter.Stopped, to: Over }),
        ],
      }),
    "The start event must be private to the statechart.",
  );
});

it("a chart goes to Failed only as a whole program", () => {
  class Root extends Core.State<Root>()(
    "Root",
    {},
    { states: [Draft, Core.Failed], initial: Draft },
  ) {}
  class Lost extends Core.State<Lost>()(
    "Root",
    {},
    { states: [Draft, Core.Lost], initial: Draft },
  ) {}
  class Region extends Core.State<Region>()(
    "region",
    {},
    { states: [Draft, Core.Failed], initial: Draft },
  ) {}
  class Regions extends Core.State<Regions>()("Regions", {}, { parallel: [Region, Left] }) {}
  Job.statechart({ state: Root, transitions: [] });
  for (const create of [
    () => Owner.statechart({ state: Root, transitions: [] }),
    () => Job.statechart({ state: Lost, transitions: [] }),
    () => Job.statechart({ state: Regions, transitions: [] }),
  ])
    assert.throws(create, `Only a program can go to "Failed", and the other stops aren't states.`);
});

it.effect("entering a state again without starting its program stops the program", () =>
  Effect.gen(function* () {
    let runs = 0;
    const interrupted = yield* Deferred.make<void>();
    class Root extends Core.State<Root>()("Root", {}, { states: [Draft, Both], initial: Draft }) {}
    const actor = yield* Adapter.createActor(
      Core.Actor()("Owner", {
        incoming: Core.MessageGroup.make(Core.Message.make("GO"), Core.Message.make("RESET")),
      })
        .statechart({
          state: Root,
          transitions: [
            Core.transition({ from: Draft, tag: "GO", to: Both, triggers: Job }),
            Core.transition({ from: left.Idle, tag: "RESET", to: Both }),
            Core.transition({ from: Both, when: Job.Stopped, to: Draft }),
          ],
        })
        .implement({
          reducers: {
            GO: () => new Both(),
            RESET: () => new Both(),
            Job: { Stopped: () => new Draft() },
          },
          programs: {
            Job: ({ receive }) =>
              Effect.suspend(() => (runs++, receive)).pipe(
                Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                Effect.asVoid,
              ),
          },
        }),
    );
    yield* actor.send.GO();
    yield* actor.send.RESET();
    yield* Deferred.await(interrupted);
    yield* TestClock.adjust(10);
    assert.deepEqual(yield* actor.state, new Both());
    assert.equal(runs, 1);
  }),
);
