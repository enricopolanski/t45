import { assert, it } from "@effect/vitest";
import { Field } from "@t45/contracts/models/Field";
import { StepCalculator } from "@t45/contracts/models/StepCalculator";
import * as Adapter from "@t45/execution-engine/adapter";
import * as Core from "@t45/execution-engine/core";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import { Calculated, Calculating, calculation, Idle, NotCalculated } from "../src/calculation.ts";
import { Scripts } from "../src/capabilities/Scripts.ts";
import { RunScript } from "../src/programs/run-script.ts";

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

/** A step whose scripts each wait for the test to answer. */
const openStep = (calculated: string | null = null) =>
  Effect.gen(function* () {
    type Answer = { readonly [name: string]: Schema.Json };
    const scripts = yield* Queue.unbounded<{
      readonly answer: Deferred.Deferred<Answer, string>;
      readonly interrupted: Deferred.Deferred<void>;
    }>();
    const actor = yield* Adapter.createActor(calculation, {
      input: { expected, calculated },
    }).pipe(
      Effect.provideService(Scripts, {
        run: () =>
          Effect.gen(function* () {
            const answer = yield* Deferred.make<Answer, string>();
            const interrupted = yield* Deferred.make<void>();
            yield* Queue.offer(scripts, { answer, interrupted });
            return yield* Deferred.await(answer).pipe(
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            );
          }),
      }),
    );
    return { actor, scripts };
  });

it.effect("a script that answers gives the step its result", () =>
  Effect.gen(function* () {
    const { actor, scripts } = yield* openStep();
    assert.deepEqual(yield* actor.state, new Idle({ expected }));
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    const { answer } = yield* Queue.take(scripts);
    assert.deepEqual(yield* actor.state, new Calculating({ expected, revision: "a", next: null }));
    yield* Deferred.succeed(answer, { total: 3 });
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(Calculated, NotCalculated)),
      new Calculated({ expected, revision: "a" }),
    );
  }),
);

it.effect("a step that has its result runs again only once its inputs change", () =>
  Effect.gen(function* () {
    const { actor, scripts } = yield* openStep("a");
    const calculated = new Calculated({ expected, revision: "a" });
    assert.deepEqual(yield* actor.state, calculated);
    assert.deepEqual(
      yield* actor.send.INPUTS_CHANGED({ revision: "a" }),
      new Core.Accepted({ state: calculated }),
    );
    yield* actor.send.INPUTS_CHANGED({ revision: "b" });
    yield* Queue.take(scripts);
    assert.deepEqual(yield* actor.state, new Calculating({ expected, revision: "b", next: null }));
    assert.equal(yield* Queue.size(scripts), 0);
  }),
);

it.effect("changes during a script lead to one more run, on the newest inputs", () =>
  Effect.gen(function* () {
    const { actor, scripts } = yield* openStep();
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    const first = yield* Queue.take(scripts);
    yield* actor.send.INPUTS_CHANGED({ revision: "b" });
    yield* actor.send.INPUTS_CHANGED({ revision: "c" });
    assert.deepEqual(yield* actor.state, new Calculating({ expected, revision: "a", next: "c" }));
    yield* Deferred.succeed(first.answer, { total: 1 });
    // The first script gave its answer, so nothing had interrupted it.
    const second = yield* Queue.take(scripts);
    assert.deepEqual(yield* actor.state, new Calculating({ expected, revision: "c", next: null }));
    yield* Deferred.succeed(second.answer, { total: 3 });
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(Calculated)),
      new Calculated({ expected, revision: "c" }),
    );
    assert.equal(yield* Queue.size(scripts), 0);
  }),
);

it.effect("inputs that change back during a script need no other run", () =>
  Effect.gen(function* () {
    const { actor, scripts } = yield* openStep();
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    const { answer } = yield* Queue.take(scripts);
    yield* actor.send.INPUTS_CHANGED({ revision: "b" });
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    yield* Deferred.succeed(answer, { total: 1 });
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(Calculated)),
      new Calculated({ expected, revision: "a" }),
    );
  }),
);

it.effect("a script that fails says why, and runs again when the step is opened", () =>
  Effect.gen(function* () {
    const { actor, scripts } = yield* openStep();
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    yield* Deferred.fail((yield* Queue.take(scripts)).answer, "No row has a price.");
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(Calculated, NotCalculated)),
      new NotCalculated({ expected, revision: "a", reason: "No row has a price." }),
    );
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    yield* Queue.take(scripts);
    assert.deepEqual(yield* actor.state, new Calculating({ expected, revision: "a", next: null }));
  }),
);

it.effect("a script that fails on inputs that changed runs again on the new ones", () =>
  Effect.gen(function* () {
    const { actor, scripts } = yield* openStep();
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    const first = yield* Queue.take(scripts);
    yield* actor.send.INPUTS_CHANGED({ revision: "b" });
    yield* Deferred.fail(first.answer, "The inputs changed.");
    yield* Queue.take(scripts);
    assert.deepEqual(yield* actor.state, new Calculating({ expected, revision: "b", next: null }));
  }),
);

it.effect("an answer that doesn't fit the step's fields isn't a result", () =>
  Effect.gen(function* () {
    const { actor, scripts } = yield* openStep();
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    yield* Deferred.succeed((yield* Queue.take(scripts)).answer, { total: "three" });
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(Calculated, NotCalculated)),
      new NotCalculated({
        expected,
        revision: "a",
        reason: "The calculation output total does not fit its field.",
      }),
    );
  }),
);

const stoppedWithoutAnswer = new NotCalculated({
  expected,
  revision: "a",
  reason: "The script stopped before it answered.",
});

it.effect("a cancelled script leaves the step without a result", () =>
  Effect.gen(function* () {
    const { actor, scripts } = yield* openStep();
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    yield* Deferred.interrupt((yield* Queue.take(scripts)).answer);
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(Calculated, NotCalculated)),
      stoppedWithoutAnswer,
    );
  }),
);

it.effect("a script that ends without an answer leaves the step without a result", () =>
  Effect.gen(function* () {
    const silent = RunScript.implement({ run: () => Effect.void });
    const actor = yield* Adapter.createActor(
      { ...calculation, programs: { RunScript: silent } },
      { input: { expected, calculated: null } },
    );
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(Calculated, NotCalculated)),
      stoppedWithoutAnswer,
    );
  }),
);

// Programs in this process can't get lost, so the chart is told without one.
const lose = (state: Calculating) => calculation.reduce(state, "RunScript.Lost", new Core.Lost());

it("a lost script leaves the step without a result, and isn't started again", () => {
  const lost = lose(new Calculating({ expected, revision: "a", next: null }));
  assert.deepEqual(lost?.next, stoppedWithoutAnswer);
  assert.isUndefined(lost?.rule.triggers);
});

it("a lost script runs again on inputs that changed in the meantime", () => {
  const lost = lose(new Calculating({ expected, revision: "a", next: "b" }));
  assert.deepEqual(lost?.next, new Calculating({ expected, revision: "b", next: null }));
  assert.equal(lost?.rule.triggers?.definition.id, "RunScript");
});

it.effect("leaving the step stops its script, and the step can become current again", () =>
  Effect.gen(function* () {
    const { actor, scripts } = yield* openStep();
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    const { interrupted } = yield* Queue.take(scripts);
    yield* actor.send.LEAVE_STEP();
    yield* Deferred.await(interrupted);
    assert.deepEqual(yield* actor.state, new Idle({ expected }));
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    yield* Deferred.succeed((yield* Queue.take(scripts)).answer, { total: 1 });
    yield* actor.states.pipe(Core.waitFor(Calculated));
    yield* actor.send.LEAVE_STEP();
    assert.deepEqual(yield* actor.state, new Idle({ expected }));
  }),
);

it.effect("a step without a result can be left", () =>
  Effect.gen(function* () {
    const { actor, scripts } = yield* openStep();
    yield* actor.send.INPUTS_CHANGED({ revision: "a" });
    yield* Deferred.fail((yield* Queue.take(scripts)).answer, "No row has a price.");
    yield* actor.states.pipe(Core.waitFor(NotCalculated));
    yield* actor.send.LEAVE_STEP();
    assert.deepEqual(yield* actor.state, new Idle({ expected }));
  }),
);
