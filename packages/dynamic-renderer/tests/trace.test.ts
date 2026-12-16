import { assert, it } from "@effect/vitest";
import * as Adapter from "@t45/execution-engine/adapter";
import * as Effect from "effect/Effect";

import { Accepted, publication } from "../src/examples/publication.ts";
import { compileBlueprint } from "../src/model/compileBlueprint.ts";
import { makeBlueprint, updateTransition } from "../src/model/editBlueprint.ts";
import { startRun } from "../src/run/startRun.ts";
import { appendFrame, describeStart, type Frame, traceChart } from "../src/run/trace.ts";

it.effect("a trace follows an actor and the child chart its program runs", () =>
  Effect.gen(function* () {
    let frames: readonly Frame[] = appendFrame([], describeStart(publication, {}), 0);
    const traced = traceChart(publication, (event) => {
      frames = appendFrame(frames, event, 0);
    }) as typeof publication;
    const actor = yield* Adapter.createActor(traced);
    yield* actor.send.SUBMIT();
    yield* actor.send.COMMENT("Fix the title");
    yield* actor.send.RESUBMIT();
    yield* actor.send.APPROVE();
    yield* actor.waitFor(Accepted);

    const moves = frames.flatMap(({ event }) =>
      event.type === "moved" ? [`${event.actor}: ${event.tag} → ${event.to}`] : [],
    );
    assert.deepEqual(moves, [
      ": SUBMIT → InReview",
      "Review: COMMENT → AwaitingChanges",
      "Review: RESUBMIT → Reading",
      "Review: APPROVE → Approved",
      ": Review.onDone.Approved → Accepted",
    ]);
    const { "": parent, Review: child } = frames.at(-1)!.actors;
    assert.equal(parent?.state, "Accepted");
    assert.equal(child?.state, "Approved");
  }),
);

it("a run that crashes says why", async () => {
  const draft = makeBlueprint("Job");
  const [finish] = draft.transitions;
  const [branch] = finish!.branches;
  const crashing = updateTransition(draft, finish!.id, {
    branches: [{ ...branch!, when: "missing > 1" }, branch!],
  });
  const error = await new Promise((onEnd) => {
    const run = startRun(compileBlueprint(crashing), { initial: {}, onEvent: () => {}, onEnd });
    void run.send("FINISH", undefined);
  });
  assert.equal(error, "missing is not defined");
});
