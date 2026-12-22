import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";
import { makeMemoryStorage } from "../src/memory.ts";
import { only, startServer } from "./host.testkit.ts";

// A chart that stays where it is, whatever its remote program and its instruction say.
const LOOK = Core.Message.make("LOOK");
const SEEN = Core.Message.make("SEEN");
class Remote extends Core.Program<Remote>()("Remote", {
  incoming: Core.MessageGroup.make(LOOK),
  outgoing: Core.MessageGroup.make(Core.Message.make("READY"), Core.Message.make("NOTE"), SEEN),
}) {}
class Ask extends Core.Program<Ask>()("Ask", { outgoing: Core.MessageGroup.make(SEEN) }) {}
class Other extends Core.Program<Other>()("Other", { outgoing: Core.MessageGroup.make(SEEN) }) {}

class Idle extends Core.State<Idle>()("Idle", {}) {}
class Opening extends Core.State<Opening>()("Opening", {}) {}
class Asking extends Core.State<Asking>()("Asking", { heard: Schema.Array(Schema.String) }) {}
class Step extends Core.State<Step>()(
  "step",
  {},
  { states: [Opening, Asking], initial: Opening },
) {}
class SideIdle extends Core.State<SideIdle>()("SideIdle", {}) {}
class SideBusy extends Core.State<SideBusy>()("SideBusy", {}) {}
class Side extends Core.State<Side>()(
  "side",
  {},
  { states: [SideIdle, SideBusy], initial: SideIdle },
) {}
class Working extends Core.State<Working>()(
  "Working",
  { remote: Schema.String },
  { parallel: [Step, Side] },
) {}
class Unremote extends Core.State<Unremote>()("Unremote", {}) {}
class Root extends Core.State<Root>()(
  "Root",
  {},
  { states: [Idle, Working, Unremote], initial: Idle },
) {}

const hear =
  (heard: string) =>
  ({ state }: { readonly state: Asking }) =>
    new Asking({ heard: [...state.heard, heard] });
const makeChart = (
  remote: Core.Code<typeof Remote.definition, never> | Core.Statechart<typeof Remote.definition>,
  other: Core.Code<typeof Other.definition, never> | Core.Instruction = Other.implement({
    run: () => Effect.never,
  }),
) =>
  Core.Actor()("Owner", {
    incoming: Core.MessageGroup.make(Core.Message.make("GO"), Core.Message.make("ASK_NOBODY")),
  })
    .statechart({
      state: Root,
      transitions: [
        Core.transition({ from: Idle, tag: "GO", to: Working, triggers: Remote }),
        Core.transition({ from: Opening, tag: "READY", to: Asking, triggers: Ask }),
        Core.transition({ from: SideIdle, tag: "READY", to: SideBusy, triggers: Other }),
        Core.transition({ from: Asking, tag: "SEEN", to: Asking }),
        Core.transition({ from: Asking, tag: "NOTE", to: Asking }),
        Core.transition({ from: Asking, when: Ask.Stopped, to: Asking }),
        Core.transition({ from: SideBusy, when: Other.Stopped, to: SideIdle }),
        Core.transition({ from: Working, when: Remote.Stopped, to: Working }),
        Core.transition({ from: Idle, tag: "ASK_NOBODY", to: Idle, triggers: Ask }),
        Core.transition({ from: Idle, when: Ask.Stopped, to: Unremote }),
      ],
    })
    .implement({
      reducers: {
        GO: () => new Working({ remote: "running" }),
        ASK_NOBODY: () => new Idle(),
        READY: ({ state }) =>
          state._tag === "Opening" ? new Asking({ heard: [] }) : new SideBusy(),
        SEEN: hear("SEEN"),
        NOTE: hear("NOTE"),
        Ask: {
          Stopped: ({ state, payload }) =>
            state._tag === "Idle" ? new Unremote() : hear(`Ask.${payload._tag}`)({ state }),
        },
        Other: { Stopped: () => new SideIdle() },
        Remote: {
          Stopped: ({ state, payload }) =>
            new Working({ step: state.step, side: state.side, remote: payload._tag }),
        },
      },
      programs: {
        Remote: remote,
        Ask: Core.instruct(Remote, "LOOK"),
        Other: other,
      },
    });
const owner = makeChart(Remote.implement({ run: () => Effect.never }));

const startOwner = Effect.gen(function* () {
  const server = yield* startServer({
    storage: makeMemoryStorage(),
    resolve: only(owner, "A"),
  });
  const { host, work, say } = server;
  yield* host.start({ id: "owner", chart: "Owner", version: "A" });
  yield* host.send({ actor: "owner", id: "1", version: "A", tag: "GO", payload: null });
  const remote = work[0]!.run;
  yield* say(remote, "READY");
  const [instruction] = work.flatMap((one) => (one.type === "send" ? [one.id] : []));
  const other = work.flatMap((one) => (one.type === "start" ? [one.run] : []))[1]!;
  const heard = Effect.map(host.state("owner"), (state) => {
    const { step } = state as Working;
    return step._tag === "Asking" ? step.heard : undefined;
  });
  const senders = Effect.map(host.history("owner"), (all) =>
    all.slice(2).map(({ tag, sender }) => [tag, sender]),
  );
  return { ...server, remote, instruction: instruction!, other, heard, senders };
});

it.effect("an instruction ends with its first answer, and its remote program goes on", () =>
  Effect.gen(function* () {
    const { host, work, say, remote, instruction, heard } = yield* startOwner;
    yield* say(remote, "SEEN", null, { after: instruction });
    assert.deepEqual(yield* heard, ["SEEN", "Ask.Ended"]);
    assert.equal((yield* say(remote, "SEEN", null, { after: instruction }))._tag, "Refused");
    assert.deepEqual(yield* heard, ["SEEN", "Ask.Ended"]);
    assert.isFalse(work.some(({ type }) => type === "stop"));
    assert.equal(((yield* host.state("owner")) as Working).remote, "running");
  }),
);

it.effect("what an instruction doesn't declare is the remote program's own", () =>
  Effect.gen(function* () {
    const { say, remote, instruction, other, heard, senders } = yield* startOwner;
    yield* say(remote, "NOTE", null, { after: instruction });
    // Naming the run of another program doesn't make it that program's message.
    yield* say(remote, "SEEN", null, { after: other });
    assert.deepEqual(yield* heard, ["NOTE", "SEEN"]);
    assert.deepEqual(yield* senders, [
      ["NOTE", remote],
      ["SEEN", remote],
    ]);
  }),
);

it.effect("when the remote program stops, its instruction stops the same way, after it", () =>
  Effect.gen(function* () {
    const { host, stop, remote, instruction, heard, senders } = yield* startOwner;
    yield* stop(remote, "Remote.Cancelled");
    assert.equal(((yield* host.state("owner")) as Working).remote, "Cancelled");
    assert.deepEqual(yield* heard, ["Ask.Cancelled"]);
    assert.deepEqual(yield* senders, [
      ["Remote.Cancelled", remote],
      ["Ask.Cancelled", instruction],
    ]);
  }),
);

it.effect("an instruction without a program to give it to has failed", () =>
  Effect.gen(function* () {
    const { host } = yield* startServer({
      storage: makeMemoryStorage(),
      resolve: only(owner, "A"),
    });
    yield* host.start({ id: "owner", chart: "Owner", version: "A" });
    yield* host.send({ actor: "owner", id: "1", version: "A", tag: "ASK_NOBODY", payload: null });
    assert.deepEqual(yield* host.state("owner"), new Unremote());
    assert.deepEqual((yield* host.history("owner")).at(-1)?.payload, {
      _tag: "Failed",
      error: '"Ask" has no program around it to instruct.',
    });
  }),
);

class Closed extends Core.State<Closed>()("Closed", {}) {}
class Ready extends Core.State<Ready>()("Ready", {}) {}
class Looking extends Core.State<Looking>()("Looking", {}) {}
class Looked extends Core.State<Looked>()("Looked", {}) {}
class RemoteState extends Core.State<RemoteState>()(
  "RemoteState",
  {},
  { states: [Closed, Ready, Looking, Looked], initial: Closed },
) {}
const answer = (state: Core.ActorState<typeof RemoteState>) => {
  if (state._tag === "Ready") return { tag: "READY" as const, payload: undefined };
  return state._tag === "Looked" ? { tag: "SEEN" as const, payload: undefined } : undefined;
};

it.effect("the remote program can be a chart too, and each instruction gets its own answer", () =>
  Effect.gen(function* () {
    const byChart = Remote.statechart({
      state: RemoteState,
      start: "OPEN",
      transitions: [
        Core.transition({ from: Closed, tag: "OPEN", to: Ready }),
        Core.transition({ from: Ready, tag: "LOOK", to: Looked }),
        Core.transition({ from: Looked, tag: "LOOK", to: Looked }),
      ],
    }).implement({
      reducers: { OPEN: () => new Ready(), LOOK: () => new Looked() },
      emit: answer,
    });
    const actor = yield* Adapter.createActor(makeChart(byChart));
    yield* actor.send.GO();
    const state = (yield* actor.state) as Working;
    assert.deepEqual(state.step, new Asking({ heard: ["SEEN", "Ask.Ended"] }));
    assert.equal(state.remote, "running");

    // Both regions instruct it at once, and it answers both.
    const both = yield* Adapter.createActor(makeChart(byChart, Core.instruct(Remote, "LOOK")));
    yield* both.send.GO();
    const { step, side } = (yield* both.state) as Working;
    assert.deepEqual(step, new Asking({ heard: ["SEEN", "SEEN", "Ask.Ended"] }));
    assert.deepEqual(side, new SideIdle());
  }),
);

it.effect("a remote chart's late answer isn't the next step's, which hears it was refused", () =>
  Effect.gen(function* () {
    class First extends Core.Program<First>()("First", {
      outgoing: Core.MessageGroup.make(SEEN),
    }) {}
    class Second extends Core.Program<Second>()("Second", {
      outgoing: Core.MessageGroup.make(SEEN),
    }) {}
    class OnFirst extends Core.State<OnFirst>()("OnFirst", {}) {}
    class OnSecond extends Core.State<OnSecond>()("OnSecond", {}) {}
    class Seen extends Core.State<Seen>()("Seen", {}) {}
    class Steps extends Core.State<Steps>()(
      "steps",
      {},
      { states: [Opening, OnFirst, OnSecond, Seen], initial: Opening },
    ) {}
    class Around extends Core.State<Around>()("Around", {}, { parallel: [Steps] }) {}
    class Whole extends Core.State<Whole>()(
      "Whole",
      {},
      { states: [Idle, Around], initial: Idle },
    ) {}
    class ReadPage extends Core.Program<ReadPage>()("ReadPage", {}) {}
    const slowly = Remote.statechart({
      state: RemoteState,
      start: "OPEN",
      transitions: [
        Core.transition({ from: Closed, tag: "OPEN", to: Ready }),
        Core.transition({ from: Ready, tag: "LOOK", to: Looking, triggers: ReadPage }),
        Core.transition({ from: Looking, when: ReadPage.Stopped, to: Looked }),
      ],
    }).implement({
      reducers: {
        OPEN: () => new Ready(),
        LOOK: () => new Looking(),
        ReadPage: { Stopped: () => new Looked() },
      },
      emit: answer,
      programs: { ReadPage: ReadPage.implement({ run: () => Effect.never }) },
    });
    const steps = Core.Actor()("Steps", {
      incoming: Core.MessageGroup.make(Core.Message.make("GO"), Core.Message.make("SKIP")),
    })
      .statechart({
        state: Whole,
        transitions: [
          Core.transition({ from: Idle, tag: "GO", to: Around, triggers: Remote }),
          Core.transition({ from: Opening, tag: "READY", to: OnFirst, triggers: First }),
          Core.transition({ from: OnFirst, tag: "SKIP", to: OnSecond, triggers: Second }),
          Core.transition({ from: OnSecond, tag: "SEEN", to: Seen }),
          Core.transition({ from: OnFirst, when: First.Stopped, to: OnFirst }),
          Core.transition({ from: OnSecond, when: Second.Stopped, to: OnSecond }),
          Core.transition({ from: Around, when: Remote.Stopped, to: Around }),
        ],
      })
      .implement({
        reducers: {
          GO: () => new Around(),
          READY: () => new OnFirst(),
          SKIP: () => new OnSecond(),
          SEEN: () => new Seen(),
          First: { Stopped: ({ state }) => state },
          Second: { Stopped: ({ state }) => state },
          Remote: { Stopped: ({ state }) => state },
        },
        programs: {
          Remote: slowly,
          First: Core.instruct(Remote, "LOOK"),
          Second: Core.instruct(Remote, "LOOK"),
        },
      });
    const { host, work, stop } = yield* startServer({
      storage: makeMemoryStorage(),
      resolve: only(steps, "A"),
    });
    yield* host.start({ id: "o", chart: "Steps", version: "A" });
    for (const tag of ["GO", "SKIP"])
      yield* host.send({ actor: "o", id: tag, version: "A", tag, payload: null });
    // It was still looking for the first step.
    const last = (yield* host.history("o")).at(-1)!;
    assert.deepEqual(
      [last.tag, last.payload],
      ["Second.Failed", { _tag: "Failed", error: '"Looking" has no transition for "LOOK".' }],
    );
    yield* stop(work[0]!.run, "ReadPage.Ended");
    assert.deepEqual(((yield* host.state("o")) as Around).steps, new OnSecond());
    const late = (yield* host.history("o")).filter(({ tag }) => tag === "SEEN");
    assert.deepEqual(
      late.map(({ refusal }) => refusal !== null),
      [true],
    );
  }),
);
