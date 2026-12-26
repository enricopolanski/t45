import { assert, it } from "@effect/vitest";
import * as Result from "effect/Result";

import type { Blueprint } from "../src/model/blueprint.ts";
import { makeBlueprint } from "../src/model/editBlueprint.ts";
import { type BlueprintPatch, patchBlueprint } from "../src/model/patchBlueprint.ts";

const change = (blueprint: Blueprint, patch: BlueprintPatch) =>
  Result.getOrThrowWith(patchBlueprint(blueprint, patch), (problems) => Error(problems.join(" ")));
const problemsOf = (blueprint: Blueprint, patch: BlueprintPatch) => {
  const result = patchBlueprint(blueprint, patch);
  assert.isTrue(Result.isFailure(result));
  return Result.isFailure(result) ? result.failure : [];
};

const review = change(makeBlueprint("Invoice"), {
  states: [
    { id: "checking", name: "Checking", parent: null, fields: [] },
    { id: "paid", name: "Paid", parent: null, fields: [] },
    { id: "rejected", name: "Rejected", parent: null, fields: [] },
  ],
  initial: "checking",
  messages: [
    { name: "SUBMIT", payload: [] },
    { name: "PASSED", payload: [] },
  ],
  programs: [{ name: "CheckInvoice", input: [], accepts: [], emits: ["PASSED"] }],
  transitions: [
    {
      id: "again",
      from: "checking",
      on: { type: "message", message: "SUBMIT" },
      branches: [{ to: "checking", values: {}, starts: "CheckInvoice" }],
    },
    {
      id: "decide",
      from: "checking",
      on: { type: "message", message: "PASSED" },
      branches: [
        { to: "paid", values: {}, path: [{ question: "is it due?", answer: "yes" }] },
        { to: "rejected", values: {}, path: [{ question: "is it due?", answer: "no" }] },
      ],
    },
    {
      id: "broken",
      from: "checking",
      on: { type: "stop", program: "CheckInvoice", stop: "Stopped" },
      branches: [{ to: "rejected", values: {} }],
    },
  ],
});

it("a patch changes what it names and leaves the rest of the drawing as it was", () => {
  const next = change(review, {
    states: [{ id: "paid", name: "Settled", parent: null, fields: [] }],
  });
  assert.deepEqual(
    next.states.map(({ name }) => name),
    review.states.map(({ name }) => (name === "Paid" ? "Settled" : name)),
  );
  assert.deepEqual(next.transitions, review.transitions);
});

it("what is removed takes along what only made sense with it", () => {
  const next = change(review, { remove: { states: ["rejected"], programs: ["CheckInvoice"] } });
  const decide = next.transitions.find(({ id }) => id === "decide");
  assert.deepEqual(
    decide?.branches.map(({ to }) => to),
    ["paid"],
  );
  assert.isFalse(next.transitions.some(({ branches }) => branches.some(({ starts }) => starts)));
});

it("a renamed message or program is renamed wherever it is used", () => {
  const next = change(review, {
    rename: {
      messages: [{ from: "PASSED", to: "CHECKED" }],
      programs: [{ from: "CheckInvoice", to: "ReadInvoice" }],
    },
  });
  assert.deepEqual(next.programs, [
    { name: "ReadInvoice", input: [], accepts: [], emits: ["CHECKED"] },
  ]);
  assert.deepEqual(next.transitions.find(({ id }) => id === "decide")?.on, {
    type: "message",
    message: "CHECKED",
  });
});

it("a state can move into one that comes after it", () => {
  const next = change(review, {
    states: [
      { id: "paid", name: "Paid", parent: "closed", fields: [] },
      { id: "closed", name: "Closed", parent: null, fields: [], initial: "paid" },
    ],
  });
  const ids = next.states.map(({ id }) => id);
  assert.isBelow(ids.indexOf("closed"), ids.indexOf("paid"));
});

it("a patch with a mistake is refused with what is wrong", () => {
  const stopped = (program: string) => ({
    id: "stopped",
    from: "paid",
    on: { type: "stop" as const, program, stop: "Failed" as const },
    branches: [{ to: "rejected", values: {} }],
  });
  assert.match(problemsOf(review, { remove: { states: ["gone"] } }).join(), /no "gone"/u);
  assert.match(problemsOf(review, { transitions: [stopped("Unknown")] }).join(), /"Unknown"/u);
  // It would vanish from the drawing without a word.
  assert.match(
    problemsOf(review, { transitions: [stopped("CheckInvoice")] }).join(),
    /doesn't run in the state it leaves/u,
  );
  assert.match(
    problemsOf(review, {
      states: [{ id: "other", name: "Paid", parent: null, fields: [] }],
    }).join(),
    /used more than once/u,
  );
});

it("a patch passes only data that is there, and never writes it on a state alone", () => {
  const amount = { name: "amount", type: "number" } as const;
  const paid = { id: "paid", name: "Paid", parent: null, fields: [amount] };
  assert.match(problemsOf(review, { states: [paid] }).join(), /nothing passes to it/u);

  const passes = ["amount"];
  const decide = review.transitions.find(({ id }) => id === "decide")!;
  const passing = {
    transitions: [
      { ...decide, branches: decide.branches.map((branch) => ({ ...branch, passes })) },
    ],
  };
  assert.match(problemsOf(review, passing).join(), /passes "amount", which neither/u);
  const messages = [{ name: "PASSED", payload: [amount] }];
  // The other way into the state for rejected ones has no amount to pass.
  assert.match(problemsOf(review, { ...passing, messages }).join(), /gets amount from elsewhere/u);
  const broken = review.transitions.find(({ id }) => id === "broken")!;
  const next = change(review, {
    messages,
    states: [{ id: "unclear", name: "Unclear", parent: null, fields: [] }],
    transitions: [
      ...passing.transitions,
      { ...broken, branches: [{ to: "unclear", passes: [], values: {} }] },
    ],
  });
  assert.deepEqual(next.states.find(({ id }) => id === "paid")?.fields, [amount]);

  // What a state needs can be drawn before anything passes it.
  const needing = change(review, { states: [{ ...paid, fields: [], needs: [amount] }] });
  assert.deepEqual(needing.states.find(({ id }) => id === "paid")?.fields, [amount]);
});

it("a changed state keeps its needs and its description until the patch says otherwise", () => {
  const amount = { name: "amount", type: "number" } as const;
  const paid = { id: "paid", name: "Paid", parent: null, fields: [] };
  const paidOf = (blueprint: Blueprint) => blueprint.states.find(({ id }) => id === "paid");
  const needing = change(review, { states: [{ ...paid, needs: [amount] }] });

  const described = change(needing, { states: [{ ...paid, description: "It is paid." }] });
  assert.deepEqual(paidOf(described)?.needs, [amount]);
  assert.deepEqual(paidOf(described)?.fields, [amount]);

  const freed = change(described, { states: [{ ...paid, needs: [] }] });
  assert.deepEqual(paidOf(freed)?.fields, []);
  assert.strictEqual(paidOf(freed)?.description, "It is paid.");
});
