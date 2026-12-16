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

it("joins all three checks at one transition to approval", () => {
  const diagram = toMermaid(ParallelChecks.machine);
  assert.equal(diagram.match(/^\s*--\s*$/gm)?.length, 2);
  assert.equal(diagram.match(/state "done" as/g)?.length, 3);
  assert.match(
    diagram,
    /state "checking" as (\w+)[\s\S]+state "approved" as (\w+)[\s\S]+\1 --> \2 : checkout\.onDone\.checking/,
  );
});

it("shows both payment outcomes even though the reducer chooses one at runtime", () => {
  const diagram = toMermaid(ModelCheckout.machine);
  assert.include(diagram, 'state "payment" as s3');
  assert.include(diagram, 'state "declined" as s4');
  assert.include(diagram, 'state "confirmed" as s5');
  assert.include(diagram, "s3 --> s4 : pay");
  assert.include(diagram, "s3 --> s5 : pay");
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

it("labels the invocation, outcomes and retry delay on the fetch chart", () => {
  const diagram = toMermaid(Fetch.machine);
  assert.include(diagram, "FETCH / FetchGreeting");
  assert.include(diagram, "FetchGreeting.onDone.success");
  assert.include(diagram, "FetchGreeting.onError");
  assert.include(diagram, "retryDelay after 1000 ms / FetchGreeting");
});
