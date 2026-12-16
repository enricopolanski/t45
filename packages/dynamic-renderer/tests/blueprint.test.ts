import { assert, it } from "@effect/vitest";
import { onboarding } from "@t45/execution-engine/examples/onboarding";
import { approval } from "@t45/execution-engine/examples/pure-reducers";
import { trafficLight } from "@t45/execution-engine/examples/traffic-light";
import { toMermaid } from "@t45/execution-engine/visualizer/sketch";

import { publication } from "../src/examples/publication.ts";
import { type Blueprint, findState, getPins } from "../src/model/blueprint.ts";
import { compileBlueprint } from "../src/model/compileBlueprint.ts";
import {
  addProgram,
  addState,
  connect,
  findTrigger,
  makeBlueprint,
  makeBranch,
  setProgramOf,
  updateMessage,
  updateProgram,
  updateState,
  updateTransition,
} from "../src/model/editBlueprint.ts";
import { findProblems } from "../src/model/findProblems.ts";
import { readBlueprint } from "../src/model/readBlueprint.ts";

it.each([
  { chart: approval },
  { chart: trafficLight },
  { chart: onboarding },
  { chart: publication },
])("a chart read from code compiles back to the same graph", ({ chart }) => {
  const blueprint = readBlueprint(chart.definition);
  assert.deepEqual(findProblems(blueprint), []);
  const compiled = compileBlueprint(blueprint);
  assert.equal(toMermaid(compiled), toMermaid(chart));
  assert.deepEqual(readBlueprint(compiled.definition), blueprint);
});

it("renaming a state, a message or a program keeps everything that uses it", () => {
  const blueprint = readBlueprint(approval.definition);
  const deployed = updateState(blueprint, "Deployed", { name: "Live" });
  const renamed = updateProgram(updateMessage(deployed, "RETRY", { name: "AGAIN" }), "Deploy", {
    name: "Ship",
  });
  assert.deepEqual(findProblems(renamed), []);
  assert.equal(
    toMermaid(compileBlueprint(renamed)),
    toMermaid(approval)
      .replaceAll("RETRY", "AGAIN")
      .replaceAll("Deployed", "Live")
      .replaceAll(/\bDeploy\b/g, "Ship"),
  );
});

/** Idle sends NEXT to Working, whose program leads to Done or back to Idle. */
function makeWorkingDraft() {
  const draft = makeBlueprint("Job");
  const [idle, done] = draft.states.map(({ id }) => id) as [string, string];
  const { blueprint, id: working } = addState(draft, null);
  const added = addProgram(connect(blueprint, idle, undefined, working).blueprint);
  const started = setProgramOf(added.blueprint, working, added.name);
  const [succeeds, fails] = getPins(started, findState(started, working)).programs[0]!.pins;
  const succeeding = connect(started, working, succeeds!.on, done).blueprint;
  return {
    idle,
    done,
    working,
    blueprint: connect(succeeding, working, fails!.on, idle).blueprint,
  };
}

/** The states a message leads to, each with the program the engine starts there. */
const readTargets = (blueprint: Blueprint, message: string) =>
  compileBlueprint(blueprint).definition.transitions.flatMap(({ tag, to, triggers }) =>
    tag === message ? [`${to.definition.id} ${triggers?.definition.id ?? "-"}`] : [],
  );

it("a wire starts the program of the state it leads to, unless it comes from that state", () => {
  const { idle, done, working, blueprint } = makeWorkingDraft();
  const looped = connect(blueprint, working, undefined, working).blueprint;
  assert.deepEqual(readTargets(looped, "NEXT2"), ["NewState -"]);

  const next = blueprint.transitions.find(
    ({ from, on }) => from === idle && on.type === "message" && on.message === "NEXT",
  )!;
  const branched = updateTransition(blueprint, next.id, {
    branches: [{ ...makeBranch(blueprint, next, done), when: "false" }, ...next.branches],
  });
  assert.deepEqual(findProblems(branched), []);
  assert.deepEqual(readTargets(branched, "NEXT"), ["Done -", "NewState Program"]);

  const finish = findTrigger(blueprint, idle, "FINISH");
  const retargeted = connect(blueprint, idle, finish, working).blueprint;
  assert.deepEqual(readTargets(retargeted, "FINISH"), ["NewState Program"]);
});

it("the first state inside another one takes over its wires", () => {
  const { working, blueprint } = makeWorkingDraft();
  const nested = addState(blueprint, working).blueprint;
  assert.deepEqual(findProblems(nested), []);
  assert.deepEqual(readTargets(nested, "NEXT"), ["NewState2 Program"]);
  assert.isFalse(nested.transitions.some(({ from }) => from === working));
});

it("a message that gets another one's name becomes that message", () => {
  const { blueprint } = makeWorkingDraft();
  const { blueprint: wired } = connect(
    blueprint,
    blueprint.states[2]!.id,
    undefined,
    blueprint.states[1]!.id,
  );
  const merged = updateMessage(wired, "NEXT2", { name: "FINISH" });
  assert.deepEqual(findProblems(merged), []);
  assert.deepEqual(readTargets(merged, "FINISH"), ["Done -", "Done -"]);
});
