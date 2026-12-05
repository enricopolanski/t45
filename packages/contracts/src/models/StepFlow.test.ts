import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  getCoveringPaths,
  getFlowPathCase,
  getFlowPaths,
  getFlowProblems,
  StepFlow,
} from "./StepFlow.ts";

// An expense-claims step: read receipts, look merchants up, match the statement, record budgets.
const NODES = `
start A Receipts uploaded
box B Read the receipts
decision C What went wrong?
box C1 Not a receipt
box C2 Unreadable receipt
stop S1 STOP: wait for new receipts
decision D Statement present?
box DB1 Look up the merchant in our list
decision DB2 Found in our list?
decision DB3 Entry complete?
decision I Approval present?
box E Search for the merchant online
decision F Confident match?
box G Fill the merchant from what we found
box H Some merchants too vague
stop S2 STOP: wait for merchant details
box J Proceed without approval
box K Match receipts ↔ statement
decision L Any items in both?
box M No match
decision N Amounts conflict?
box O Amount conflict
stop S3 STOP: wait for corrected receipts
decision T Receipt names the cost centre?
box T1 Cost centre unknown
decision U Cost centre on file?
box U1 Fill the budget from its record
box V Create a cost centre record
decision W Budget on the receipts?
box W1 Record the stated budget
box W2 Record no budget
box P Record data
box Q Write report
end R END: step closed
`;
const ARROWS = `
A -> B
B -> C any receipt fails
C -> C1 not a receipt
C -> C2 unreadable
C1 -> S1
C2 -> S1
S1 ~> A
B -> D
D -> DB1 No
DB1 -> DB2
DB2 -> DB3 Yes
DB3 -> I Yes: take from list
DB2 -> E No
DB3 -> E No: incomplete
E -> F
F -> G Yes
F -> H No
H -> S2
S2 ~> B
D -> I Yes
G -> I
I -> J No
I -> K Yes
K -> L
L -> M No
L -> N Yes
N -> O Yes
M -> S3
O -> S3
S3 ~> A
N -> T No
T -> T1 No
T -> U Yes
U -> U1 Yes
U -> V No
V -> W
W -> W1 Yes
W -> W2 No
T1 -> P
U1 -> P
W1 -> P
W2 -> P
J -> P
P -> Q
Q -> R
`;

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

const flow = makeFlow(NODES, ARROWS);

describe("a step's flow", () => {
  it("has a path from its start to each ending for every way through, resume arrows aside", () => {
    assert.deepStrictEqual(getFlowProblems(flow), []);
    const paths = getFlowPaths(flow);
    const countEndingAt = (key: string) =>
      paths.filter(({ nodeIds }) => nodeIds.at(-1) === id(key)).length;
    assert.deepStrictEqual(["S1", "S2", "S3", "R"].map(countEndingAt), [2, 2, 8, 20]);
    for (const { nodeIds } of paths) assert.strictEqual(nodeIds[0], id("A"));
  });

  it("covers every arrow but resume arrows with far fewer paths", () => {
    const covering = getCoveringPaths(getFlowPaths(flow));
    const taken = new Set(covering.flatMap(({ edgeIds }) => edgeIds));
    assert.deepStrictEqual(
      flow.edges.filter(({ id }) => !taken.has(id)).map(({ isResume }) => isResume),
      [true, true, true],
    );
    assert.strictEqual(covering.length, 10);
  });

  it("names each path's case by its arrows and expects the step to end as the path does", () => {
    const cases = getFlowPaths(flow).map((path) => getFlowPathCase(flow, path));
    assert.strictEqual(new Set(cases.map(({ title }) => title)).size, cases.length);
    assert.isTrue(cases.every(({ title }) => title.length <= 200));
    assert.strictEqual(
      cases[0]!.title,
      "any receipt fails · What went wrong? not a receipt → STOP: wait for new receipts",
    );
    assert.deepStrictEqual(cases[0]!.ending, { _tag: "stop", nodeId: id("S1") });
    assert.deepStrictEqual(cases.at(-1)!.ending, { _tag: "end", nodeId: id("R") });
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
