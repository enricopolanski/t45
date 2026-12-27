import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";
import type { SavedChange } from "../src/host.ts";
import { makeMemoryStorage } from "../src/memory.ts";
import type { ActorStorage } from "../src/saved.ts";
import { Undecided } from "../src/settle.ts";
import {
  Checked,
  Checking,
  document,
  documentWithChart,
  Draft,
  makeBreakableStorage,
  makeSlowStorage,
  only,
  startServer,
} from "./host.testkit.ts";

const resolve = only(document, "A");
const start = { id: "d", chart: "Document", version: "A" };
const command = (id: string, tag: string) => ({
  actor: "d",
  id,
  version: "A",
  tag,
  payload: null,
});
const messageOf = (exit: Exit.Exit<unknown>) =>
  Exit.isFailure(exit) ? (Cause.squash(exit.cause) as Error).message : undefined;

it.effect("a command is saved with its state and its programs, or not at all", () =>
  Effect.gen(function* () {
    const { storage, breakFor } = makeBreakableStorage(makeMemoryStorage());
    const { host, work } = yield* startServer({ storage, resolve });
    yield* host.start(start);
    const before = yield* host.saved("d");

    breakFor(() => true);
    assert.equal(messageOf(yield* Effect.exit(host.send(command("1", "CHECK")))), "disk full");
    assert.deepEqual(yield* host.saved("d"), before);
    assert.deepEqual(yield* host.history("d"), []);
    assert.deepEqual(work, []);

    // It was never handled, so its sender can send it again.
    breakFor(() => false);
    assert.equal((yield* host.send(command("1", "CHECK")))._tag, "Accepted");
    assert.lengthOf(work, 1);
  }),
);

it.effect("nothing is saved if the rows that belong to the change can't be", () =>
  Effect.gen(function* () {
    const changes: SavedChange[] = [];
    const { host, work } = yield* startServer({
      storage: makeMemoryStorage(),
      resolve,
      save: (change) =>
        change.tag === "CANCEL"
          ? Effect.die(new Error("no such ticket"))
          : Effect.sync(() => void changes.push(change)),
    });
    yield* host.start(start);
    yield* host.send(command("1", "CHECK"));
    // Refused, so nothing changed.
    yield* host.send(command("2", "CHECK"));
    assert.equal(
      messageOf(yield* Effect.exit(host.send(command("3", "CANCEL")))),
      "no such ticket",
    );
    assert.deepEqual(yield* host.state("d"), new Checking({ dead: [] }));
    assert.lengthOf(work, 1);
    assert.deepEqual(changes, [
      {
        actor: "d",
        chart: "Document",
        version: "A",
        before: new Draft(),
        after: new Checking({ dead: [] }),
        tag: "CHECK",
        payload: undefined,
      },
    ]);
  }),
);

it.effect("how a program stopped is told until it's saved", () =>
  Effect.gen(function* () {
    const { storage, breakFor } = makeBreakableStorage(makeMemoryStorage());
    const { host, work, say, stop } = yield* startServer({ storage, resolve });
    yield* host.start(start);
    yield* host.send(command("1", "CHECK"));
    const { run } = work[0]!;

    breakFor(() => true);
    // A message isn't: its program hears that it failed.
    assert.equal(messageOf(yield* Effect.exit(say(run, "DEAD_LINK", "/a"))), "disk full");
    const told = yield* Effect.forkChild(stop(run, "CheckLinks.Ended"), {
      startImmediately: true,
    });
    yield* TestClock.adjust("10 minutes");
    assert.deepEqual(yield* host.state("d"), new Checking({ dead: [] }));

    breakFor(() => false);
    yield* TestClock.adjust("30 seconds");
    assert.equal((yield* Fiber.join(told))._tag, "Accepted");
    assert.deepEqual(yield* host.state("d"), new Checked({ dead: [], why: "Ended" }));
    assert.lengthOf(yield* host.history("d"), 2);
  }),
);

it.effect("work is done in the order it was saved, and none waits for the work before it", () =>
  Effect.gen(function* () {
    const { storage, held, hold } = makeSlowStorage(makeMemoryStorage());
    const { host, work } = yield* startServer({ storage, resolve });
    yield* host.start(start);
    hold();
    yield* host.send(command("1", "CHECK"));
    yield* host.send(command("2", "CANCEL"));
    yield* host.send(command("3", "CHECK"));
    const [first, second, third] = held;

    // Each returns at once, though the work before it hasn't come yet.
    yield* third!;
    yield* second!;
    assert.deepEqual(work, []);
    yield* first!;
    assert.deepEqual(
      work.map(({ type }) => type),
      ["start", "stop", "start"],
    );
    assert.equal(work[0]!.run, work[1]!.run);
  }),
);

it.effect("work is done, in order, even if nobody hears that its commit was saved", () =>
  Effect.gen(function* () {
    const { storage, held, hold, letGo } = makeSlowStorage(makeMemoryStorage());
    const { host, work } = yield* startServer({ storage, resolve });
    yield* host.start(start);
    // These are saved, but nobody says so, as when a caller's transaction ends without an answer.
    hold();
    yield* host.send(command("1", "CHECK"));
    yield* host.send(command("2", "CANCEL"));
    yield* host.send(command("3", "CHECK"));
    yield* host.send(command("4", "CANCEL"));
    yield* held[2]!;
    letGo();
    yield* host.send(command("5", "CHECK"));
    assert.deepEqual(work, []);
    yield* TestClock.adjust("3 seconds");
    assert.deepEqual(
      work.map(({ type }) => type),
      ["start", "stop", "start", "stop", "start"],
    );
    // The answers that come after all start nothing twice.
    yield* Effect.all(held.slice(0, 4), { discard: true });
    assert.lengthOf(work, 5);
    yield* host.send(command("6", "CANCEL"));
    assert.deepEqual(work.at(-1), { type: "stop", run: work[4]!.run });
  }),
);

it.effect("a commit whose answer gets lost counts if it was saved, and only then", () =>
  Effect.gen(function* () {
    const memory = makeMemoryStorage();
    let isSaved: boolean | undefined;
    const lose = (when: boolean) =>
      Effect.suspend(() => {
        if (isSaved !== when) return Effect.void;
        isSaved = undefined;
        return Effect.die(new Error("connection lost"));
      });
    const storage: ActorStorage = {
      ...memory,
      commit: (root, command, change, save, after) =>
        memory.commit(
          root,
          command,
          change,
          (result) => Effect.andThen(save(result), lose(false)),
          (result) => Effect.andThen(lose(true), after(result)),
        ),
    };
    const { host, work, stop } = yield* startServer({ storage, resolve });
    yield* host.start(start);

    isSaved = false;
    assert.equal(
      messageOf(yield* Effect.exit(host.send(command("1", "CHECK")))),
      "connection lost",
    );
    assert.deepEqual(work, []);

    isSaved = true;
    assert.equal((yield* host.send(command("1", "CHECK")))._tag, "Accepted");
    const { run } = work[0]!;
    isSaved = true;
    yield* host.send(command("2", "CANCEL"));
    assert.deepEqual(work.slice(1), [{ type: "stop", run }]);

    // A stop that's reported is what starts the next program, so its work matters as well.
    yield* host.send(command("3", "CHECK"));
    isSaved = true;
    assert.equal((yield* stop(work[2]!.run, "CheckLinks.Ended"))._tag, "Accepted");
    assert.deepEqual(yield* host.state("d"), new Checked({ dead: [], why: "Ended" }));
    assert.lengthOf(yield* host.history("d"), 4);
  }),
);

it.effect("a commit that nobody can ask about yet is looked up until it's known", () =>
  Effect.gen(function* () {
    const { storage, breakFor } = makeBreakableStorage(makeMemoryStorage());
    let isLost = false;
    const { host, work } = yield* startServer({
      storage: {
        ...storage,
        commit: (root, command, change, save, after) =>
          storage.commit(root, command, change, save, (result) =>
            Effect.suspend(() => {
              if (!isLost) return after(result);
              isLost = false;
              breakFor(() => true);
              return Effect.die(new Error("connection lost"));
            }),
          ),
      },
      resolve,
    });
    yield* host.start(start);
    isLost = true;
    assert.equal(
      messageOf(yield* Effect.exit(host.send(command("1", "CHECK")))),
      "connection lost",
    );
    yield* TestClock.adjust("10 minutes");
    assert.deepEqual(work, []);
    breakFor(() => false);
    yield* TestClock.adjust("30 seconds");
    assert.deepEqual(
      work.map(({ type }) => type),
      ["start"],
    );
    // Its sender asks again, and hears that it was handled.
    assert.equal((yield* host.send(command("1", "CHECK")))._tag, "Accepted");
    assert.lengthOf(work, 1);
  }),
);

it.effect("a chart that another one started isn't read anymore once it stopped", () =>
  Effect.gen(function* () {
    const memory = makeMemoryStorage();
    const read: number[] = [];
    const { host } = yield* startServer({
      storage: {
        ...memory,
        commit: (root, command, change, save, after) =>
          memory.commit(
            root,
            command,
            (saved) => {
              read.push(saved.actors.length);
              return change(saved);
            },
            save,
            after,
          ),
      },
      resolve: only(documentWithChart, "A"),
    });
    yield* host.start(start);
    for (const round of [1, 2, 3]) {
      yield* host.send(command(`${round}a`, "CHECK"));
      yield* host.send(command(`${round}b`, "CANCEL"));
    }
    assert.deepEqual(read, [0, 1, 2, 1, 2, 1, 2]);
  }),
);

it.effect("a field of any type that was given nothing is saved as null", () =>
  Effect.gen(function* () {
    class Open extends Core.State<Open>()("Open", {}) {}
    class Answered extends Core.State<Answered>()("Answered", { answer: Schema.Unknown }) {}
    class Region extends Core.State<Region>()(
      "region",
      {},
      { states: [Open, Answered], initial: Open },
    ) {}
    class Ticket extends Core.State<Ticket>()("Ticket", {}, { parallel: [Region] }) {}
    const ticket = Core.Actor()("Ticket", {
      incoming: Core.MessageGroup.make(Core.Message.make("ANSWER")),
    })
      .statechart({
        state: Ticket,
        transitions: [Core.transition({ from: Open, tag: "ANSWER", to: Answered })],
      })
      .implement({ reducers: { ANSWER: () => new Answered({ answer: undefined }) } });
    const actor = yield* Adapter.createActor(ticket);
    assert.equal((yield* actor.send.ANSWER())._tag, "Accepted");
    assert.deepEqual(yield* actor.state, new Ticket({ region: new Answered({ answer: null }) }));
  }),
);

it.effect("work that takes its time isn't overtaken", () =>
  Effect.gen(function* () {
    const { host, work } = yield* startServer({
      storage: makeMemoryStorage(),
      resolve,
      onStart: () => Effect.sleep("3 seconds"),
    });
    yield* host.start(start);
    const starting = yield* Effect.forkChild(host.send(command("1", "CHECK")), {
      startImmediately: true,
    });
    yield* host.send(command("2", "CANCEL"));
    yield* TestClock.adjust("2 seconds");
    assert.lengthOf(work, 1);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(starting);
    assert.deepEqual(work.at(-1), { type: "stop", run: work[0]!.run });
  }),
);

it.effect("work that dies doesn't hold up the work after it", () =>
  Effect.gen(function* () {
    const { host, work } = yield* startServer({
      storage: makeMemoryStorage(),
      resolve,
      onStart: () => Effect.die(new Error("no runner")),
    });
    yield* host.start(start);
    assert.equal((yield* host.send(command("1", "CHECK")))._tag, "Accepted");
    yield* host.send(command("2", "CANCEL"));
    assert.deepEqual(
      work.map(({ type }) => type),
      ["start", "stop"],
    );
  }),
);

it.effect("a program that stops while it's being started can report it", () =>
  Effect.gen(function* () {
    const own: { stop?: (run: string, tag: string) => Effect.Effect<Core.Reply> } = {};
    const { host, stop } = yield* startServer({
      storage: makeMemoryStorage(),
      resolve,
      onStart: ({ id }) => Effect.asVoid(own.stop!(id, "CheckLinks.Ended")),
    });
    own.stop = stop;
    yield* host.start(start);
    yield* host.send(command("1", "CHECK"));
    assert.deepEqual(yield* host.state("d"), new Checked({ dead: [], why: "Ended" }));
  }),
);

it.effect("two starts of one id at once start one actor", () =>
  Effect.gen(function* () {
    const { host, work } = yield* startServer({
      storage: makeMemoryStorage(),
      resolve: only(documentWithChart, "A"),
    });
    yield* Effect.all([host.start(start), host.start(start)], { concurrency: "unbounded" });
    const replies = yield* Effect.all(
      [host.send(command("1", "CHECK")), host.send(command("1", "CHECK"))],
      { concurrency: "unbounded" },
    );
    assert.deepEqual(replies[0], replies[1]);
    assert.equal(replies[0]._tag, "Accepted");
    assert.lengthOf(yield* host.history("d"), 1);
    assert.lengthOf(work, 1);
  }),
);

it.effect("nobody outside can use the engine's own ids", () =>
  Effect.gen(function* () {
    const { host } = yield* startServer({
      storage: makeMemoryStorage(),
      resolve: only(documentWithChart, "A"),
    });
    yield* host.start(start);
    yield* host.send(command("1", "CHECK"));
    const [child] = (yield* host.saved("d"))!.runs;
    const refused = new Core.Refused({
      reason: `The id of a command or an actor can't contain "/".`,
    });
    assert.deepEqual(yield* host.send(command("timer/3", "CANCEL")), refused);
    assert.deepEqual(yield* host.send({ ...command("2", "BEGIN"), actor: child!.id }), refused);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(host.start({ ...start, id: "d/1.0" }))));
    assert.lengthOf(yield* host.history("d"), 1);
  }),
);

it.effect(
  "a chart that crashes has failed: that's saved, its programs stop, its sender hears",
  () =>
    Effect.gen(function* () {
      class On extends Core.State<On>()("On", {}) {}
      class Jammed extends Core.State<Jammed>()("Jammed", { why: Schema.String }) {}
      class Root extends Core.State<Root>()(
        "Root",
        {},
        { states: [Draft, On, Jammed], initial: Draft },
      ) {}
      class Motor extends Core.Program<Motor>()("Motor", {
        incoming: Core.MessageGroup.make(Core.Message.make("TURN")),
      }) {}
      class Belt extends Core.Program<Belt>()("Belt", {}) {}
      const turnMessage = Core.MessageGroup.make(
        Core.Message.make("GO"),
        Core.Message.make("TURN"),
      );
      const motor = Motor.statechart({
        state: Root,
        start: "BEGIN",
        transitions: [
          Core.transition({ from: Draft, tag: "BEGIN", to: On, triggers: Belt }),
          Core.transition({ from: On, tag: "TURN", to: On }),
          Core.transition({ from: On, when: Belt.Stopped, to: On }),
        ],
      }).implement({
        reducers: {
          BEGIN: () => new On(),
          TURN: () => {
            throw new Error("jammed");
          },
          Belt: { Stopped: ({ state }) => state },
        },
        programs: { Belt: Belt.implement({ run: () => Effect.never }) },
      });
      const machine = Core.Actor()("Machine", { incoming: turnMessage })
        .statechart({
          state: Root,
          transitions: [
            Core.transition({
              from: Draft,
              tag: "GO",
              to: On,
              triggers: Core.invoke(Motor, { forward: ["TURN"] }),
            }),
            Core.transition({ from: On, tag: "GO", to: Draft }),
            Core.transition({ from: On, when: Motor.Stopped, to: Jammed }),
          ],
        })
        .implement({
          reducers: {
            GO: ({ state }) => {
              if (state._tag === "On") throw new Error("already on");
              return new On();
            },
            Motor: {
              Stopped: ({ payload }) =>
                new Jammed({ why: payload._tag === "Failed" ? payload.error : payload._tag }),
            },
          },
          programs: { Motor: motor },
        });
      const changes: SavedChange[] = [];
      const { host, work } = yield* startServer({
        storage: makeMemoryStorage(),
        resolve: only(machine, "A"),
        save: (change) => Effect.sync(() => void changes.push(change)),
      });

      // The chart under it crashes, and it hears so like of any program.
      yield* host.start({ ...start, id: "child" });
      yield* host.send({ ...command("1", "GO"), actor: "child" });
      yield* host.send({ ...command("2", "TURN"), actor: "child" });
      assert.deepEqual(yield* host.state("child"), new Jammed({ why: "jammed" }));
      assert.deepEqual(work[1], { type: "stop", run: work[0]!.run });

      // It crashes itself.
      yield* host.start(start);
      yield* host.send(command("1", "GO"));
      changes.length = 0;
      assert.equal(messageOf(yield* Effect.exit(host.send(command("2", "GO")))), "already on");
      const saved = yield* host.saved("d");
      assert.deepEqual(saved?.stop, { _tag: "Failed", error: "already on" });
      // Sending it again gets the same answer.
      assert.equal(messageOf(yield* Effect.exit(host.send(command("2", "GO")))), "already on");
      assert.deepEqual([saved?.state, saved?.runs], [{ _tag: "On" }, []]);
      assert.deepEqual(work[3], { type: "stop", run: work[2]!.run });
      assert.deepEqual(
        changes.map(({ actor, tag, before, after, crash }) => [actor, tag, before, after, crash]),
        [
          ["d", "GO", new On(), new On(), "already on"],
          // The chart that worked for it stopped with it.
          ["d/1.0", "Motor.Cancelled", new On(), new On(), undefined],
        ],
      );
      assert.deepEqual(
        (yield* host.history("d")).map(({ tag, refusal }) => [tag, refusal]),
        [
          ["GO", null],
          ["GO", "already on"],
        ],
      );
      assert.deepEqual(
        yield* host.send(command("3", "GO")),
        new Core.Refused({ reason: '"Document" has stopped.' }),
      );
    }),
);

it.effect("a server that sleeps is asked to wake up for its next timer", () =>
  Effect.gen(function* () {
    const storage = makeMemoryStorage();
    const wakeUps: number[] = [];
    const wakeBy = (at: number) => Effect.sync(() => void wakeUps.push(at));
    const { host } = yield* startServer({ storage, resolve, wakeBy });
    yield* host.start(start);
    assert.deepEqual(wakeUps, []);
    yield* host.send(command("1", "CHECK"));
    const hour = 60 * 60 * 1000;
    assert.deepEqual(wakeUps, [hour]);
    // It woke up for something else, and forgot what it had asked for.
    yield* host.runDue;
    assert.deepEqual(wakeUps, [hour, hour]);
  }),
);

it.effect("a reducer whose code runs elsewhere is waited for, and nothing is saved before", () =>
  Effect.gen(function* () {
    let answer: string | undefined;
    const reduce = document.reduce;
    const { host, work } = yield* startServer({
      storage: makeMemoryStorage(),
      resolve: only(
        {
          ...document,
          reduce: (...args) => {
            if (args[1] !== "CHECK" || answer === "check") return reduce(...args);
            throw new Undecided(
              Effect.gen(function* () {
                assert.deepEqual(yield* host.history("d"), []);
                // It isn't alone with the actor while it waits.
                assert.equal((yield* host.send(command("2", "GIVE_UP")))._tag, "Refused");
                answer = "check";
              }),
            );
          },
        },
        "A",
      ),
    });
    yield* host.start(start);
    const reply = yield* host.send(command("1", "CHECK"));
    assert.deepEqual(reply, new Core.Accepted({ state: new Checking({ dead: [] }) }));
    assert.deepEqual(
      (yield* host.history("d")).map(({ id }) => id),
      ["2", "1"],
    );
    assert.lengthOf(work, 1);
  }),
);

it.effect(
  "an actor that is stopped takes along all that works for it, and says so when saved",
  () =>
    Effect.gen(function* () {
      const changes: SavedChange[] = [];
      const { host, work } = yield* startServer({
        storage: makeMemoryStorage(),
        resolve: only(documentWithChart, "A"),
        save: (change) => Effect.sync(() => void changes.push(change)),
      });
      yield* host.start(start);
      yield* host.send(command("1", "CHECK"));
      const [child] = (yield* host.saved("d"))!.runs;
      changes.length = 0;
      assert.isTrue(yield* host.cancel("d"));
      assert.isFalse(yield* host.cancel("d"));
      assert.deepEqual(work.at(-1), { type: "stop", run: work[0]!.run });
      for (const id of [child!.id, "d"])
        assert.deepEqual((yield* host.saved(id))?.stop, { _tag: "Cancelled" });
      assert.deepEqual(
        changes.map(({ actor, isCancelled }) => [actor, isCancelled]),
        [
          [child!.id, true],
          ["d", true],
        ],
      );
    }),
);

it.effect("whoever does the work of a chart that another one started can answer it", () =>
  Effect.gen(function* () {
    const { host } = yield* startServer({
      storage: makeMemoryStorage(),
      resolve: only(documentWithChart, "A"),
    });
    yield* host.start(start);
    yield* host.send(command("1", "CHECK"));
    const child = (yield* host.saved("d"))!.runs[0]!.id;
    const answer = { ...command("2", "BEGIN"), actor: child };
    assert.deepEqual(
      yield* host.send(answer),
      new Core.Refused({ reason: `The id of a command or an actor can't contain "/".` }),
    );
    // It reaches the chart, which only takes what it declares.
    assert.deepEqual(
      yield* host.sendToProgram(answer),
      new Core.Refused({ reason: `"CheckLinks" doesn't take "BEGIN" from outside.` }),
    );
  }),
);
