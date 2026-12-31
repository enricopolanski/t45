import { assert, it } from "@effect/vitest";

import * as Counter from "../../src/examples/xstate-examples/counter.ts";
import * as Fetch from "../../src/examples/xstate-examples/fetch.ts";
import * as ModelCheckout from "../../src/examples/xstate-examples/model-checkout.ts";
import * as ParallelChecks from "../../src/examples/xstate-examples/parallel-checks.ts";
import * as ReviewDeadline from "../../src/examples/xstate-examples/review-deadline.ts";
import * as TrafficLight from "../../src/examples/xstate-examples/traffic-light.ts";
import { toMermaid } from "../../src/visualizer/sketch.ts";

it("keeps both counter events on the single self-loop Mermaid can display", () => {
  const diagram = toMermaid(Counter.machine);
  assert.match(diagram, /(\w+) --> \1 : increment, decrement/);
});

it("shows each fault clock in a separate region with its own initial arrow", () => {
  const [lamp, buzzer] = toMermaid(TrafficLight.machine).split(/^\s*--\s*$/m);
  assert.include(lamp, 'state "lamp"');
  assert.match(lamp!, /\[\*\] --> (\w+)\s+state "on" as \1/);
  assert.equal(lamp!.match(/flash after 500 ms/g)?.length, 2);
  assert.include(buzzer, 'state "buzzer"');
  assert.match(buzzer!, /\[\*\] --> (\w+)\s+state "silent" as \1/);
  assert.equal(buzzer!.match(/beep after 800 ms/g)?.length, 2);
});

it("lets each of the three checks lead to approval", () => {
  const diagram = toMermaid(ParallelChecks.machine);
  assert.equal(diagram.match(/^\s*--\s*$/gm)?.length, 2);
  assert.equal(diagram.match(/state "done" as/g)?.length, 3);
  // Only approved and unavailable are ends: a check that is done still waits for the others.
  assert.equal(diagram.match(/--> \[\*\]/g)?.length, 2);
  // Each check goes from running to done, and the diagram says what approval waits for.
  for (const check of ["inventory", "payment", "fraud"])
    assert.match(
      diagram,
      new RegExp(`state "running" as (\\w+)\\s+state "done" as (\\w+)[^}]+\\1 --> \\2 : ${check}`),
    );
  assert.match(
    diagram,
    /state "checking" as (\w+)[\s\S]+state "approved" as (\w+)[\s\S]+\1 --> \2 : approve after 0 ms \[inventory done, payment done, fraud done\]/,
  );
});

it("shows both payment outcomes even though the reducer chooses one at runtime", () => {
  const diagram = toMermaid(ModelCheckout.machine);
  assert.include(diagram, 'state "payment" as s3');
  assert.include(diagram, 'state "declined" as s4');
  assert.include(diagram, 'state "confirmed" as s5');
  const [, choice] = diagram.match(/s3 --> (c\d+) : pay/) ?? [];
  assert.include(diagram, `state ${choice} <<choice>>`);
  assert.include(diagram, `${choice} --> s4`);
  assert.include(diagram, `${choice} --> s5`);
  assert.include(diagram, "s5 --> [*]");
});

it("shows the review deadline and both terminal states", () => {
  assert.equal(
    toMermaid(ReviewDeadline.machine),
    `stateDiagram-v2
  [*] --> s0
  state "ReviewDeadlineState" as s0
  state s0 {
    [*] --> s1
    state "pending" as s1
    state "approved" as s2
    s2 --> [*]
    state "expired" as s3
    s3 --> [*]
    s1 --> s2 : APPROVE
    s1 --> s3 : expire after 30000 ms
  }`,
  );
});

it("labels the program, how it stopped and the retry delay on the fetch chart", () => {
  const diagram = toMermaid(Fetch.machine);
  assert.include(diagram, "FETCH / FetchGreeting");
  assert.include(diagram, "FETCHED");
  assert.include(diagram, "FetchGreeting.Stopped");
  assert.include(diagram, "retryDelay after 1000 ms / FetchGreeting");
});
