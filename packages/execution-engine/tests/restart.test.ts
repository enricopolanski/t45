import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Core from "../src/core.ts";
import { makeMemoryStorage } from "../src/memory.ts";
import {
  Checked,
  Checking,
  document,
  documentWithChart,
  Draft,
  Late,
  makeBreakableStorage,
  only,
  startServer,
} from "./host.testkit.ts";

const check = (actor: string) => ({ actor, id: "c1", version: "A", tag: "CHECK", payload: null });

/** A server with a document whose links are being checked. */
const startChecking = Effect.gen(function* () {
  const storage = makeMemoryStorage();
  const server = yield* startServer({ storage, resolve: only(document, "A") });
  yield* server.host.start({ id: "d", chart: "Document", version: "A" });
  const accepted = yield* server.host.send(check("d"));
  return { ...server, storage, accepted, run: server.work[0]!.run };
});

it.effect(
  "after a restart a chart goes on from its last state, and hears its program is lost",
  () =>
    Effect.gen(function* () {
      const { storage, say, run } = yield* startChecking;
      yield* say(run, "DEAD_LINK", "/gone");

      const { host, work } = yield* startServer({ storage, resolve: only(document, "A") });
      yield* host.resume("A");
      assert.deepEqual(yield* host.state("d"), new Checked({ dead: ["/gone"], why: "Lost" }));
      // Its place is freed, and nothing starts again.
      assert.deepEqual(work, [{ type: "stop", run }]);
    }),
);

it.effect(
  "a timer that ran out meanwhile goes off at the restart, others keep their deadline",
  () =>
    Effect.gen(function* () {
      const { storage, stop, run, host } = yield* startChecking;
      yield* stop(run, "CheckLinks.Ended");
      yield* host.start({ id: "later", chart: "Document", version: "A" });
      yield* host.start({ id: "waiting", chart: "Document", version: "A" });
      yield* TestClock.adjust("12 hours");
      yield* host.send(check("waiting"));
      yield* stop((yield* host.saved("waiting"))!.runs[0]!.id, "CheckLinks.Ended");
      yield* TestClock.adjust("11 hours");
      yield* host.send(check("later"));
      yield* TestClock.adjust("1 hour");

      const next = yield* startServer({ storage, resolve: only(document, "A") });
      // The hour of `later` has passed too, but it hears first that its program is lost.
      yield* next.host.resume("A");
      assert.deepEqual(yield* next.host.state("d"), new Late());
      assert.deepEqual(yield* next.host.state("later"), new Checked({ dead: [], why: "Lost" }));

      // Half of its day was over at the restart.
      yield* Effect.forkScoped(next.host.watchTimers);
      yield* TestClock.adjust("12 hours");
      yield* next.host.states("waiting").pipe(Core.waitFor(Late));
      assert.equal((yield* next.host.history("waiting")).at(-1)!.at, 36 * 60 * 60 * 1000);

      yield* TestClock.adjust("12 hours");
      yield* next.host.states("later").pipe(Core.waitFor(Late));
      const [, , timer] = yield* next.host.history("later");
      assert.equal(timer!.at, 2 * 24 * 60 * 60 * 1000);
    }),
);

it.effect("a repeated command gets the same reply and isn't handled again", () =>
  Effect.gen(function* () {
    const { storage, host, accepted } = yield* startChecking;
    const refusedCommand = { ...check("d"), id: "c2" };
    const refused = yield* host.send(refusedCommand);
    assert.deepEqual(accepted, new Core.Accepted({ state: new Checking({ dead: [] }) }));
    assert.equal(refused._tag, "Refused");
    yield* host.send({ ...check("d"), id: "c3", tag: "CANCEL" });

    const restarted = yield* startServer({ storage, resolve: only(document, "A") });
    yield* restarted.host.resume("A");
    for (const server of [host, restarted.host]) {
      const before = yield* server.history("d");
      assert.deepEqual(yield* server.send(check("d")), accepted);
      assert.deepEqual(yield* server.send(refusedCommand), refused);
      assert.deepEqual(yield* server.history("d"), before);
      assert.deepEqual(yield* server.state("d"), new Draft());
    }
    assert.deepEqual(restarted.work, []);

    // After a deploy nobody knows the chart anymore, so the state in the reply is as it was saved.
    const deployed = yield* startServer({ storage, resolve: only(document, "B") });
    yield* deployed.host.resume("B");
    const json = { _tag: "Checking", dead: [] };
    assert.deepEqual(yield* deployed.host.send(check("d")), new Core.Accepted({ state: json }));
    assert.deepEqual(yield* deployed.host.send(refusedCommand), refused);
  }),
);

it.effect("a deploy stops the actor and its program, and keeps its last state", () =>
  Effect.gen(function* () {
    const { storage, run } = yield* startChecking;
    const { host, work, say, stop } = yield* startServer({
      storage,
      resolve: only(document, "B"),
    });
    yield* host.resume("B");
    assert.deepEqual(work, [{ type: "stop", run }]);

    const json = { _tag: "Checking", dead: [] };
    const gone = new Core.Refused({
      reason: '"Document" is on version "A", which no longer runs.',
    });
    assert.deepEqual(yield* say(run, "DEAD_LINK", "/gone"), gone);
    assert.deepEqual(yield* stop(run, "CheckLinks.Ended"), gone);
    assert.deepEqual(yield* host.send({ ...check("d"), id: "c2", tag: "CANCEL" }), gone);
    yield* TestClock.adjust("2 hours");
    yield* host.runDue;

    assert.deepEqual(yield* host.state("d"), json);
    const saved = yield* host.saved("d");
    assert.deepEqual([saved?.state, saved?.runs.length, saved?.timers.length], [json, 1, 1]);
    assert.deepEqual(saved?.stop, { _tag: "Cancelled" });
    // All three are in the history, with the state they didn't change.
    assert.deepEqual(
      (yield* host.history("d")).map(({ seq, tag, refusal, state }) => [seq, tag, refusal, state]),
      [
        [1, "CHECK", null, json],
        [2, "DEAD_LINK", gone.reason, json],
        [3, "CheckLinks.Ended", gone.reason, json],
        [4, "CANCEL", gone.reason, json],
      ],
    );
  }),
);

it.effect("a chart that another chart started goes on after a restart", () =>
  Effect.gen(function* () {
    const storage = makeMemoryStorage();
    const resolve = only(documentWithChart, "A");
    const before = yield* startServer({ storage, resolve });
    yield* before.host.start({ id: "d", chart: "Document", version: "A" });
    yield* before.host.send(check("d"));
    const { run } = before.work[0]!;
    const [child] = (yield* before.host.saved("d"))!.runs;

    const { host, work } = yield* startServer({ storage, resolve });
    yield* host.resume("A");
    // Only the code under it ran on the runner. The child heard it, answered its parent and ended.
    assert.deepEqual(work, [{ type: "stop", run }]);
    assert.deepEqual(yield* host.state("d"), new Checked({ dead: ["/Lost"], why: "Ended" }));
    assert.deepEqual((yield* host.saved(child!.id))?.stop, { _tag: "Ended" });
  }),
);

it.effect("the history has every command in order, refused ones too, and isn't replayed", () =>
  Effect.gen(function* () {
    const { storage, host, say, run } = yield* startChecking;
    yield* say(run, "DEAD_LINK", "/a");
    yield* host.send({ ...check("d"), id: "c2" });
    yield* host.send({ ...check("d"), id: "c3", tag: "NONSENSE" });
    yield* host.send({ ...check("d"), id: "c4", version: "0", tag: "CANCEL" });
    yield* say(run, "DEAD_LINK", 404);
    yield* TestClock.adjust("1 hour");
    yield* host.runDue;
    const checking = { _tag: "Checking", dead: ["/a"] };
    assert.deepEqual(
      (yield* host.history("d")).map(({ seq, sender, tag, refusal, state }) => [
        seq,
        sender,
        tag,
        refusal === null,
        state,
      ]),
      [
        [1, "outside", "CHECK", true, { _tag: "Checking", dead: [] }],
        [2, run, "DEAD_LINK", true, checking],
        [3, "outside", "CHECK", false, checking],
        [4, "outside", "NONSENSE", false, checking],
        [5, "outside", "CANCEL", false, checking],
        [6, run, "DEAD_LINK", false, checking],
        [7, "timer", "GIVE_UP", true, { _tag: "Late" }],
      ],
    );

    const withoutHistory = { ...storage, history: () => Effect.succeed([]) };
    const next = yield* startServer({ storage: withoutHistory, resolve: only(document, "A") });
    yield* next.host.resume("A");
    assert.deepEqual(yield* next.host.state("d"), new Late());
  }),
);

it.effect("an actor that can't be saved doesn't hold up the others at a restart", () =>
  Effect.gen(function* () {
    const memory = makeMemoryStorage();
    const { storage, breakFor } = makeBreakableStorage(memory);
    const resolve = only(document, "A");
    const before = yield* startServer({ storage, resolve });
    for (const id of ["broken", "fine", "overdue", "brokenTimer"]) {
      yield* before.host.start({ id, chart: "Document", version: "A" });
      yield* before.host.send(check(id));
    }
    for (const { run } of before.work.slice(2)) yield* before.stop(run, "CheckLinks.Ended");
    yield* TestClock.adjust("1 day");

    breakFor((root) => root.startsWith("broken"));
    const wakeUps: number[] = [];
    const { host } = yield* startServer({
      storage,
      resolve,
      wakeBy: (at) => Effect.sync(() => void wakeUps.push(at)),
    });
    yield* host.resume("A");
    // Asking for the overdue one again at once would keep the server busy for ever.
    const day = 24 * 60 * 60 * 1000;
    assert.equal(wakeUps.at(-1), day + 1000);
    assert.deepEqual(yield* host.state("broken"), new Checking({ dead: [] }));
    assert.deepEqual(yield* host.state("fine"), new Checked({ dead: [], why: "Lost" }));
    assert.deepEqual(yield* host.state("overdue"), new Late());

    // The timers of the others go on. That of the broken one is tried less and less often.
    yield* Effect.forkScoped(host.watchTimers);
    yield* TestClock.adjust("1 day");
    yield* host.states("fine").pipe(Core.waitFor(Late));
    assert.deepEqual(yield* host.state("brokenTimer"), new Checked({ dead: [], why: "Ended" }));
    assert.isBelow(wakeUps.length, 50);

    // It still hears that its program is lost, once it can be saved.
    breakFor(() => false);
    yield* TestClock.adjust("30 seconds");
    yield* host.states("broken").pipe(Core.waitFor(Checked));
    yield* TestClock.adjust("1 hour");
    yield* host.states("brokenTimer").pipe(Core.waitFor(Late));
  }),
);

it.effect("one failed save when a timer is due delays it, and none of the actor's later ones", () =>
  Effect.gen(function* () {
    const { storage, breakFor } = makeBreakableStorage(makeMemoryStorage());
    const { host } = yield* startServer({ storage, resolve: only(document, "A") });
    yield* Effect.forkScoped(host.watchTimers);
    for (const id of ["silent", "busy"]) {
      yield* host.start({ id, chart: "Document", version: "A" });
      yield* host.send(check(id));
    }
    breakFor(() => true);
    yield* TestClock.adjust("90 minutes");
    breakFor(() => false);
    // This one gets a new timer, which doesn't wait for the pause the old one had reached.
    yield* host.send({ ...check("busy"), id: "c2", tag: "CANCEL" });
    yield* host.send({ ...check("busy"), id: "c3" });
    const startedAt = 90 * 60 * 1000;
    yield* TestClock.adjust("1 hour");
    for (const id of ["silent", "busy"]) yield* host.states(id).pipe(Core.waitFor(Late));
    const [last] = (yield* host.history("busy")).slice(-1);
    assert.equal(last!.at, startedAt + 60 * 60 * 1000);
  }),
);
