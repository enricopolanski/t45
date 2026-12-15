import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { getFlowProblems, StepFlow } from "./StepFlow.ts";

const decodeFlow = Schema.decodeUnknownSync(StepFlow);
const id = (key: string) => `node-${key}`;

/** A flow from lines of `kind key title` and `from -> to label`, `~>` for a resume arrow. */
const makeFlow = (nodes: string, arrows: string) =>
  decodeFlow({
    nodes: nodes
      .trim()
      .split("\n")
      .map((line) => {
        const [kind, key, ...title] = line.split(" ");
        const text = title.join(" ");
        return kind === "decision"
          ? { _tag: kind, id: id(key!), question: text }
          : { _tag: kind, id: id(key!), title: text };
      }),
    edges: arrows
      .trim()
      .split("\n")
      .map((line, index) => {
        const [from, arrow, to, ...label] = line.split(" ");
        return {
          id: `arrow-${index}`,
          from: id(from!),
          to: id(to!),
          ...(label.length === 0 ? {} : { label: label.join(" ") }),
          ...(arrow === "~>" ? { isResume: true } : {}),
        };
      }),
  });

describe("a step's flow", () => {
  it("takes a resume arrow out of a stop as a later attempt, not a way back", () => {
    const resumed = makeFlow(
      "start A Start\nbox B Work\nstop S Wait\nend E End",
      "A -> B\nB -> S\nS ~> B\nB -> E",
    );
    assert.deepStrictEqual(getFlowProblems(resumed), []);
  });

  it("names what keeps it from describing every way through", () => {
    const broken = makeFlow(
      "start A Start\ndecision B Ready?\nbox C Work\nbox D Orphan\nend E End",
      "A -> B\nB -> E Yes\nB -> C No",
    );
    assert.deepStrictEqual(getFlowProblems(broken), [
      { _tag: "deadEnd", nodeId: id("C") },
      { _tag: "deadEnd", nodeId: id("D") },
    ]);
    const unsure = makeFlow("start A Start\ndecision B Ready?\nend E End", "A -> B\nB -> E Yes");
    assert.deepStrictEqual(getFlowProblems(unsure), [
      { _tag: "decisionWithoutChoice", nodeId: id("B") },
    ]);
  });

  it("names arrows no path can take: out of an ending, into the start, or round a loop", () => {
    const leaky = makeFlow(
      "start A Start\nbox B Work\ndecision C Done?\nstop S Wait\nend E End",
      "A -> B\nB -> C\nC -> B retry\nC -> S No\nS -> E\nE ~> A",
    );
    assert.deepStrictEqual(getFlowProblems(leaky), [
      { _tag: "loop", nodeId: id("B") },
      { _tag: "leavesEnding", nodeId: id("S") },
      { _tag: "resumeWithoutStop", nodeId: id("E") },
    ]);
    const restart = makeFlow("start A Start\nbox B Work\nend E End", "A -> B\nB -> A\nB -> E");
    assert.deepStrictEqual(getFlowProblems(restart), [{ _tag: "entersStart", nodeId: id("A") }]);
  });

  it("refuses arrows to nodes it doesn't have", () => {
    assert.throws(() => makeFlow("start A Start\nend E End", "A -> F"));
  });
});
