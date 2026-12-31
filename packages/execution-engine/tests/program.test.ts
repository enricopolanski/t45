import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Schema, Stream } from "effect";
import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";

class Idle extends Core.State<Idle>()("Idle", {}) {}
class Running extends Core.State<Running>()("Running", {
  topic: Schema.String,
  count: Schema.Number,
}) {}
class Workflow extends Core.State<Workflow>()(
  "Workflow",
  {},
  { states: [Idle, Running], initial: Idle },
) {}

const finding = Core.Message.make("FINDING", { payload: Schema.Number });
class Search extends Core.Capability<Search>()("@t45/execution-engine/tests/program.test/Search", {
  needs: [],
  tools: { count: { input: Schema.String, output: Schema.Number, error: Schema.Never } },
}) {}

class Research extends Core.Program<Research>()("Research", {
  input: Schema.Struct({ topic: Schema.String }),
  outgoing: Core.MessageGroup.make(finding),
}) {}

const WorkflowActor = Core.Actor()("WorkflowActor", {
  incoming: Core.MessageGroup.make(Core.Message.make("START"), finding, Core.Message.make("STOP")),
}).statechart({
  state: Workflow,
  transitions: [
    Core.transition({ from: Idle, to: Running, tag: "START", triggers: Research }),
    Core.transition({ from: Running, to: Running, tag: "FINDING" }),
    Core.transition({ from: Running, to: Idle, tag: "STOP" }),
    Core.transition({ from: Running, to: Idle, when: Research.Stopped }),
  ],
});

const reducers = WorkflowActor.reducers({
  START: () => new Running({ topic: "energy", count: 0 }),
  FINDING: ({ state, payload }) =>
    new Running({ topic: state.topic, count: state.count + payload }),
  STOP: () => new Idle(),
  Research: { Stopped: () => new Idle() },
});

it.effect("streams the current state and progress updates, skipping ignored messages", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(
      WorkflowActor.implement({ reducers, programs: { Research: () => Effect.never } }),
    );
    yield* actor.send.START();
    const subscribed = yield* Deferred.make<void>();
    const history = yield* actor.states.pipe(
      Stream.tap(() => Deferred.succeed(subscribed, undefined)),
      Stream.take(3),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(subscribed);
    assert.deepEqual(
      yield* actor.send.START(),
      new Core.Refused({ reason: '"Running" has no transition for "START".' }),
    );
    yield* actor.send.FINDING(3);
    yield* actor.send.STOP();
    assert.deepEqual(yield* Fiber.join(history), [
      new Running({ topic: "energy", count: 0 }),
      new Running({ topic: "energy", count: 3 }),
      new Idle(),
    ]);
  }),
);

it.effect("keeps the program running through progress updates and interrupts it on exit", () =>
  Effect.gen(function* () {
    const emitted = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    let starts = 0;
    const programs = WorkflowActor.programs({
      Research: Research.implement({
        capabilities: [Search],
        run: ({ input, emit }) =>
          Effect.gen(function* () {
            starts++;
            const search = yield* Search;
            yield* emit.FINDING(yield* search.count(input.topic));
            yield* Deferred.succeed(emitted, undefined);
            return yield* Effect.never;
          }).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
      }),
    });
    const actor = yield* Adapter.createActor(
      WorkflowActor.implement({ reducers, programs: programs }),
    ).pipe(Effect.provideService(Search, { count: (topic) => Effect.succeed(topic.length) }));
    yield* actor.send.START();
    yield* Deferred.await(emitted);
    assert.deepEqual(
      yield* actor.send.FINDING(1),
      new Core.Accepted({ state: new Running({ topic: "energy", count: 7 }) }),
    );
    assert.equal(starts, 1);
    assert.isFalse(yield* Deferred.isDone(interrupted));
    yield* actor.send.STOP();
    yield* Deferred.await(interrupted);
    assert.deepEqual(yield* actor.state, new Idle());
  }),
);

it.effect("interrupts a running program when its actor scope closes", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const programs = WorkflowActor.programs({
      Research: () =>
        Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const actor = yield* Adapter.createActor(
          WorkflowActor.implement({ reducers, programs: programs }),
        );
        yield* actor.send.START();
        yield* Deferred.await(started);
      }),
    );
    assert.isTrue(yield* Deferred.isDone(interrupted));
  }),
);

it.effect("gives a program the input it declares, not the whole state", () =>
  Effect.gen(function* () {
    const received = yield* Deferred.make<unknown>();
    const actor = yield* Adapter.createActor(
      WorkflowActor.implement({
        reducers,
        programs: {
          Research: ({ input }) => Deferred.succeed(received, input).pipe(Effect.asVoid),
        },
      }),
    );
    yield* actor.send.START();
    assert.deepEqual(yield* Deferred.await(received), { topic: "energy" });
  }),
);
