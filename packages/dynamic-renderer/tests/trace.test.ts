import { assert, it } from "@effect/vitest";
import * as Adapter from "@t45/execution-engine/adapter";
import { initialActorState, waitFor } from "@t45/execution-engine/core";
import * as ParallelChecks from "@t45/execution-engine/examples/xstate-examples/parallel-checks";
import * as Effect from "effect/Effect";

import { Accepted, publication } from "../src/examples/publication.ts";
import { compileBlueprint } from "../src/model/compileBlueprint.ts";
import { makeBlueprint, updateState, updateTransition } from "../src/model/editBlueprint.ts";
import { readBlueprint } from "../src/model/readBlueprint.ts";
import { compileDraft, type ProgramControls, startRun } from "../src/run/startRun.ts";
import {
  appendFrame,
  describeStart,
  type Frame,
  traceChart,
  type TraceEvent,
} from "../src/run/trace.ts";

it.effect("a trace follows an actor and the child chart its program runs", () =>
  Effect.gen(function* () {
    let frames: readonly Frame[] = appendFrame(
      [],
      describeStart(publication, initialActorState(publication.definition)),
      0,
    );
    const traced = traceChart(publication, (event) => {
      frames = appendFrame(frames, event, 0);
    }) as typeof publication;
    const actor = yield* Adapter.createActor(traced);
    yield* actor.send.SUBMIT();
    yield* actor.send.COMMENT("Fix the title");
    yield* actor.send.RESUBMIT();
    yield* actor.send.APPROVE();
    yield* actor.states.pipe(waitFor(Accepted));

    const moves = frames.flatMap(({ event }) =>
      event.type === "moved" ? [`${event.actor}: ${event.tag} → ${event.to}`] : [],
    );
    assert.deepEqual(moves, [
      ": SUBMIT → InReview",
      "Review: COMMENT → AwaitingChanges",
      "Review: RESUBMIT → Reading",
      "Review: APPROVE → Approved",
      ": APPROVED → Accepted",
    ]);
    const { "": parent, Review: child } = frames.at(-1)!.actors;
    assert.deepEqual(Object.keys(parent!.states), ["Accepted"]);
    assert.deepEqual(Object.keys(child!.states), ["Approved"]);
  }),
);

it("a run follows every parallel state until the chart can't move anymore", async () => {
  let frames: readonly Frame[] = [];
  await new Promise((onEnd) => {
    startRun(ParallelChecks.machine, {
      initial: {},
      onEvent: (event) => {
        frames = appendFrame(frames, event, 0);
      },
      onEnd,
    });
  });
  const steps = frames.map(({ actors }) => Object.keys(actors[""]!.states).join(" "));
  assert.include(
    steps,
    "checking checking/inventory/done checking/payment/running checking/fraud/done",
  );
  assert.equal(steps.at(-1), "approved");
  for (const { actors } of frames)
    for (const [path, { program }] of Object.entries(actors[""]!.states))
      assert.equal(program !== undefined, path.endsWith("/running"));
});

it("every region's run of the same program can be played", async () => {
  const blueprint = readBlueprint(ParallelChecks.machine.definition);
  const emits = blueprint.programs.flatMap(({ emits }) => emits);
  const draft = {
    ...blueprint,
    programs: [{ name: "Check", input: [], accepts: [], emits }],
    transitions: blueprint.transitions.map((transition) => ({
      ...transition,
      on: transition.on.type === "stop" ? { ...transition.on, program: "Check" } : transition.on,
      branches: transition.branches.map((branch) =>
        branch.starts === undefined ? branch : { ...branch, starts: "Check" },
      ),
    })),
  };
  const controls = new Map<number, ProgramControls>();
  const hasStarted = Promise.withResolvers<void>();
  const chart = compileDraft(
    draft,
    (run, playing) => {
      if (playing) controls.set(run, playing);
      else controls.delete(run);
      if (controls.size === 3) hasStarted.resolve();
    },
    () => undefined,
  );
  let end: unknown;
  const hasEnded = new Promise((onEnd) => {
    const onEvent = (event: TraceEvent) => {
      if (event.type === "moved") end = event.to;
    };
    startRun(chart, { initial: {}, onEvent, onEnd });
  });
  await hasStarted.promise;
  const players = [...controls.values()];
  emits.forEach((tag, index) => players[index]!.emit(tag, { result: "fine" }));
  assert.equal(await hasEnded, undefined);
  assert.equal(end, "approved");
});

it("a run that crashes says why", async () => {
  const draft = makeBlueprint("Job");
  const [finish] = draft.transitions;
  const [branch] = finish!.branches;
  const withField = updateState(draft, branch!.to, {
    fields: [{ name: "count", type: "number" }],
  });
  const crashing = updateTransition(withField, finish!.id, {
    branches: [{ ...branch!, values: { count: "missing + 1" } }],
  });
  const error = await new Promise((onEnd) => {
    const run = startRun(compileBlueprint(crashing), { initial: {}, onEvent: () => {}, onEnd });
    void run.send("SOMETHING_HAPPENS", undefined);
  });
  assert.equal(error, "missing is not defined");
});
