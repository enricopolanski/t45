// @effect-diagnostics nodeBuiltinImport:off - The compiler reads its files from the disk.
import { assert, it } from "@effect/vitest";
import * as Core from "@t45/execution-engine/core";
import { onboarding } from "@t45/execution-engine/examples/onboarding";
import { approval } from "@t45/execution-engine/examples/pure-reducers";
import { trafficLight } from "@t45/execution-engine/examples/traffic-light";
import * as ParallelChecks from "@t45/execution-engine/examples/xstate-examples/parallel-checks";
import * as TrafficLight from "@t45/execution-engine/examples/xstate-examples/traffic-light";
import { toMermaid } from "@t45/execution-engine/visualizer/sketch";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

import { publication } from "../src/examples/publication.ts";
import { type Blueprint, findState, getFields } from "../src/model/blueprint.ts";
import { compileBlueprint } from "../src/model/compileBlueprint.ts";
import {
  addProgram,
  addState,
  addStateBefore,
  connect,
  describeState,
  findTrigger,
  makeBlueprint,
  makeBranch,
  removeState,
  setNeeds,
  setPassed,
  setProgramOf,
  supplyData,
  updateMessage,
  updateProgram,
  updateState,
  updateTransition,
} from "../src/model/editBlueprint.ts";
import { findGaps, findProblems } from "../src/model/findProblems.ts";
import { readBlueprint } from "../src/model/readBlueprint.ts";
import { needsCode, writeChart, writeSource, writeStarterFiles } from "../src/model/writeSource.ts";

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

it.each([{ chart: ParallelChecks.machine }, { chart: TrafficLight.machine }])(
  "parallel states, and transitions that wait for several of them, survive a copy",
  ({ chart }) => {
    const blueprint = readBlueprint(chart.definition);
    assert.deepEqual(readBlueprint(compileBlueprint(blueprint).definition), blueprint);
  },
);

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

/** The first step sends a message to Working, whose program leads to the end when it ends, or back. */
function makeWorkingDraft() {
  const draft = makeBlueprint("Job");
  const [idle, done] = draft.states.map(({ id }) => id) as [string, string];
  const { blueprint, id: working } = addState(draft, null);
  const added = addProgram(connect(blueprint, idle, undefined, working).blueprint);
  const started = setProgramOf(added.blueprint, working, added.name);
  const ended = findTrigger(started, working, "Program.Ended");
  const stopped = findTrigger(started, working, "Program.Stopped");
  const ending = connect(started, working, ended, done).blueprint;
  return {
    idle,
    done,
    working,
    blueprint: connect(ending, working, stopped, idle).blueprint,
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
  assert.deepEqual(readTargets(looped, "SOMETHING_HAPPENS3"), ["NewStep -"]);

  const next = blueprint.transitions.find(
    ({ from, on }) => from === idle && on.type === "message" && on.message === "SOMETHING_HAPPENS2",
  )!;
  const branched = updateTransition(blueprint, next.id, {
    branches: [
      {
        ...makeBranch(blueprint, idle, done),
        path: [{ question: "Is there nothing to do?", answer: "yes" }],
      },
      { ...next.branches[0]!, path: [{ question: "Is there nothing to do?", answer: "no" }] },
    ],
  });
  assert.deepEqual(findProblems(branched), []);
  assert.deepEqual(readTargets(branched, "SOMETHING_HAPPENS2"), ["Finished -", "NewStep Program"]);

  const finish = findTrigger(blueprint, idle, "SOMETHING_HAPPENS");
  const retargeted = connect(blueprint, idle, finish, working).blueprint;
  assert.deepEqual(readTargets(retargeted, "SOMETHING_HAPPENS"), ["NewStep Program"]);
});

it("the first state inside another one takes over its wires", () => {
  const { working, blueprint } = makeWorkingDraft();
  const nested = addState(blueprint, working).blueprint;
  assert.deepEqual(findProblems(nested), []);
  assert.deepEqual(readTargets(nested, "SOMETHING_HAPPENS2"), ["NewStep2 Program"]);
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
  const merged = updateMessage(wired, "SOMETHING_HAPPENS3", { name: "SOMETHING_HAPPENS" });
  assert.deepEqual(findProblems(merged), []);
  assert.deepEqual(readTargets(merged, "SOMETHING_HAPPENS"), ["Finished -", "Finished -"]);
});

class Idle extends Core.State<Idle>()("Idle", {}) {}
class LeftRunning extends Core.State<LeftRunning>()("LeftRunning", {}) {}
class LeftDone extends Core.State<LeftDone>()("LeftDone", {}) {}
class Left extends Core.State<Left>()(
  "Left",
  {},
  { states: [LeftRunning, LeftDone], initial: LeftRunning },
) {}
class RightRunning extends Core.State<RightRunning>()("RightRunning", {}) {}
class RightDone extends Core.State<RightDone>()("RightDone", {}) {}
class Right extends Core.State<Right>()(
  "Right",
  {},
  { states: [RightRunning, RightDone], initial: RightRunning },
) {}
class Both extends Core.State<Both>()("Both", {}, { parallel: [Left, Right] }) {}
class Root extends Core.State<Root>()("Root", {}, { states: [Idle, Both], initial: Idle }) {}
class Race extends Core.Program<Race>()("Race", {}) {}

it("a chart whose regions are its outermost states can be edited", () => {
  const GO = Core.MessageGroup.make(Core.Message.make("GO"), Core.Message.make("RESET"));
  const { definition } = Core.Actor()("Player", { incoming: GO }).statechart({
    state: Both,
    transitions: [
      Core.transition({ from: LeftRunning, tag: "GO", to: LeftDone }),
      Core.transition({ from: RightRunning, tag: "GO", to: RightDone }),
      Core.transition({ from: Both, tag: "RESET", to: Both }),
    ],
  });
  const blueprint = readBlueprint(definition);
  assert.deepEqual(findProblems(blueprint), []);
  assert.isTrue(findState(blueprint, "Both").isParallel);
  assert.deepEqual(readTargets(blueprint, "RESET"), ["Both -"]);
});

it("a parallel state keeps its wires for programs that run inside it", () => {
  const { definition } = Core.Actor()("Racer", {
    incoming: Core.MessageGroup.make(Core.Message.make("GO")),
  }).statechart({
    state: Root,
    transitions: [
      Core.transition({ from: Idle, tag: "GO", to: Both }),
      Core.transition({ from: LeftDone, tag: "GO", to: LeftRunning, triggers: Race }),
      Core.transition({ from: RightDone, tag: "GO", to: RightRunning, triggers: Race }),
      Core.transition({ from: Both, when: Race.Stopped, to: Idle }),
    ],
  });
  const renamed = updateState(readBlueprint(definition), "Idle", { name: "Waiting" });
  assert.deepEqual(findProblems(renamed), []);
  assert.deepEqual(readTargets(renamed, "Race.Stopped"), ["Waiting -"]);
});

it("states that no longer run at once are entered through the first of them", () => {
  const { blueprint, idle, working } = makeWorkingDraft();
  const inside = addState(addState(blueprint, working).blueprint, working).blueprint;
  const together = updateState(inside, working, { isParallel: true });
  const finish = findTrigger(together, idle, "SOMETHING_HAPPENS");
  const entered = connect(together, idle, finish, working).blueprint;
  assert.deepEqual(
    readTargets(updateState(entered, working, { isParallel: false }), "SOMETHING_HAPPENS"),
    ["NewStep2 -"],
  );
});

it("a transition that waits for several states waits for those that are left", () => {
  const blueprint = readBlueprint(ParallelChecks.machine.definition);
  const join = blueprint.transitions.find(({ all }) => all);
  const [gone, ...left] = join!.all!;
  const region = findState(blueprint, gone!).parent!;
  const remaining = removeState(blueprint, region).transitions.find(({ id }) => id === join!.id);
  assert.deepEqual(remaining?.all, left);
});

it("a region can't start in a state that needs data", () => {
  const { blueprint, working } = makeWorkingDraft();
  const { blueprint: one, id: first } = addState(blueprint, working);
  const both = updateState(addState(one, working).blueprint, working, { isParallel: true });
  const brought = updateMessage(both, "SOMETHING_HAPPENS2", {
    payload: [{ name: "page", type: "number" }],
  });
  const typed = pass(brought, blueprint.initial, first, ["page"]);
  assert.deepInclude(findProblems(typed), {
    message: "NewStep2 starts together with the others, so it can't have fields.",
    state: first,
  });
});

it("a field isn't filled from one with the same name but another type", () => {
  const draft = makeBlueprint("Job");
  const done = draft.states[1]!.id;
  const counted = updateState(
    updateMessage(draft, "SOMETHING_HAPPENS", { payload: [{ name: "pages", type: "string" }] }),
    done,
    { fields: [{ name: "pages", type: "number" }] },
  );
  const { reduce, definition } = compileBlueprint(counted);
  const { next } = reduce(definition.initial.make({}), "SOMETHING_HAPPENS", { pages: "two" })!;
  assert.deepInclude(next as object, { pages: 0 });
});

it("a name that's a word of the language isn't a name for a state", () => {
  const draft = makeBlueprint("Job");
  const named = updateState(draft, draft.states[0]!.id, { name: "new" });
  assert.deepEqual(findProblems(named), [{ message: `"new" isn't a valid name in code.` }]);
});

/** Runs the code of a chart, as if a developer had pasted it into a file. */
function load(source: string) {
  const body = NodeModule.stripTypeScriptTypes(source)
    .replaceAll(/^import .*$/gm, "")
    .replace("export const machine =", "return");
  return new Function("Core", "Schema", body)(Core, Schema) as Core.Statechart;
}

it("the code written for a chart does what the chart does", () => {
  assert.equal(
    toMermaid(load(writeSource(readBlueprint(publication.definition)))),
    toMermaid(publication),
  );

  // SAVE leaves one region, and also both of them together.
  const { definition } = Core.Actor()("Saver", {
    incoming: Core.MessageGroup.make(Core.Message.make("GO"), Core.Message.make("SAVE")),
  }).statechart({
    state: Root,
    transitions: [
      Core.transition({ from: Idle, tag: "GO", to: Both }),
      Core.transition({ from: LeftRunning, tag: "SAVE", to: LeftDone }),
      Core.transition({ from: RightRunning, tag: "SAVE", to: RightDone }),
      Core.transition({ from: [LeftDone, RightDone], tag: "SAVE", to: Idle }),
    ],
  });
  const blueprint = readBlueprint(definition);
  for (const { definition, reduce } of [
    compileBlueprint(blueprint),
    load(writeSource(blueprint)),
  ]) {
    let state: unknown = definition.initial.make({});
    const names = ["GO", "SAVE", "SAVE"].map((tag) => {
      state = reduce(state, tag, undefined)?.next;
      return [...Core.activeStates(state)].map(({ state }) => state.definition.id).join(" ");
    });
    assert.deepEqual(names, ["Both LeftRunning RightRunning", "Both LeftDone RightDone", "Idle"]);
  }
});

class Waiting extends Core.State<Waiting>()("Waiting", {}) {}
class Okay extends Core.State<Okay>()("Okay", {}) {}
class Nah extends Core.State<Nah>()("Nah", {}) {}
class Wrong extends Core.State<Wrong>()("Wrong", {}) {}
class Checking extends Core.State<Checking>()(
  "Checking",
  {},
  { states: [Waiting, Okay, Nah, Wrong], initial: Waiting },
) {}
class Paying extends Core.Program<Paying>()("Paying", {}) {}

it("the questions and answers of a decision survive a copy and the code written for it", () => {
  const { definition } = Core.Actor()("Check", {
    incoming: Core.MessageGroup.make(Core.Message.make("CHECK", { payload: Schema.Number })),
  }).statechart({
    state: Checking,
    transitions: [
      Core.transition({
        from: Waiting,
        tag: "CHECK",
        to: [Okay, Nah],
        description: {
          Okay: { "Is it bigger than 10?": "yes", "Is it odd?": "yes" },
          Nah: { "Is it bigger than 10?": "yes", "Is it odd?": "no" },
        },
      }),
      // Both reasons lead to a state whose program the transition starts.
      Core.transition({
        from: Waiting,
        tag: "CHECK",
        to: Wrong,
        description: {
          Wrong: [{ "Is it bigger than 10?": "no" }, { "Is it bigger than 10?": "not a number" }],
        },
        triggers: Paying,
      }),
      Core.transition({ from: Wrong, when: Paying.Stopped, to: Waiting }),
    ],
  });
  const blueprint = readBlueprint(definition);
  assert.deepEqual(findProblems(blueprint), []);
  assert.deepEqual(
    blueprint.transitions[0]!.branches.map(({ path }) => path),
    [
      [
        { question: "Is it bigger than 10?", answer: "yes" },
        { question: "Is it odd?", answer: "yes" },
      ],
      [
        { question: "Is it bigger than 10?", answer: "yes" },
        { question: "Is it odd?", answer: "no" },
      ],
      [{ question: "Is it bigger than 10?", answer: "no" }],
      [{ question: "Is it bigger than 10?", answer: "not a number" }],
    ],
  );
  const graph = toMermaid({ definition });
  for (const chart of [compileBlueprint(blueprint), load(writeSource(blueprint))])
    assert.equal(toMermaid(chart), graph);
  assert.deepEqual(readBlueprint(compileBlueprint(blueprint).definition), blueprint);
});

class Reviewing extends Core.State<Reviewing>()(
  "Reviewing",
  {},
  { description: 'Legal reads it, "as is".' },
) {}
class Printing extends Core.State<Printing>()("Printing", {}, { description: "Two copies." }) {}
class Mailing extends Core.State<Mailing>()("Mailing", {}) {}
class Sending extends Core.State<Sending>()(
  "Sending",
  {},
  { description: "Both at once.", parallel: [Printing, Mailing] },
) {}
class Contract extends Core.State<Contract>()(
  "Contract",
  {},
  { states: [Reviewing, Sending], initial: Reviewing },
) {}

it("comments on states survive a copy, the code written for it, and an edit of the drawing", () => {
  const { definition } = Core.Actor()("Contracts", {
    incoming: Core.MessageGroup.make(Core.Message.make("APPROVE")),
  }).statechart({
    state: Contract,
    transitions: [Core.transition({ from: Reviewing, tag: "APPROVE", to: Sending })],
  });
  const read = readBlueprint(definition);
  const blueprint = describeState(
    describeState(read, "Sending/Mailing", "By courier.\nNever by post."),
    "Sending/Printing",
    "",
  );
  const comments = {
    Reviewing: 'Legal reads it, "as is".',
    Sending: "Both at once.",
    Mailing: "By courier.\nNever by post.",
  };
  for (const { definition } of [compileBlueprint(blueprint), load(writeSource(blueprint))])
    assert.deepEqual(
      Object.fromEntries(
        readBlueprint(definition).states.flatMap(({ name, description }) =>
          description === undefined ? [] : [[name, description]],
        ),
      ),
      comments,
    );
});

/** The lines the compiler refuses in a folder of its own, each once. */
function findRefusedLines(files: Readonly<Record<string, string>>) {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t45-chart-"));
  try {
    for (const [path, source] of Object.entries(files)) {
      const file = NodePath.join(folder, path);
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, source);
    }
    NodeFS.symlinkSync(
      NodePath.join(import.meta.dirname, "../node_modules"),
      NodePath.join(folder, "node_modules"),
    );
    const { stdout } = NodeChildProcess.spawnSync(
      NodePath.join(import.meta.dirname, "../../../node_modules/.bin/tsc"),
      (
        "--ignoreConfig --pretty false --noEmit --strict --skipLibCheck --target esnext " +
        "--module preserve --allowImportingTsExtensions implementation.ts"
      ).split(" "),
      { cwd: folder, encoding: "utf8" },
    );
    return stdout
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith(" "))
      .map((line) => {
        const [, path = "", number = ""] = /^([^(]+)\((\d+),/.exec(line) ?? [];
        return files[path]?.split("\n")[Number(number) - 1]?.trim() ?? line;
      });
  } finally {
    NodeFS.rmSync(folder, { recursive: true });
  }
}

it("the code to start with is refused exactly where a decision or a program is to be written", () => {
  const { idle, done, blueprint } = makeWorkingDraft();
  const next = blueprint.transitions.find(
    ({ from, on }) => from === idle && on.type === "message" && on.message === "SOMETHING_HAPPENS2",
  )!;
  const branched = updateTransition(blueprint, next.id, {
    branches: [makeBranch(blueprint, idle, done), ...next.branches],
  });
  const files = { "chart.ts": writeChart(branched), ...writeStarterFiles(branched) };
  const decision = "const next: Finished | NewStep = undefined;";
  const work = "const work: Effect.Effect<void> = undefined;";
  assert.deepEqual(findRefusedLines(files), [decision, work]);
  const written = Object.fromEntries(
    Object.entries(files).map(([path, source]) => [
      path,
      source
        .replace(decision, "const next = new Finished();")
        .replace(work, "const work = Effect.void;"),
    ]),
  );
  assert.deepEqual(findRefusedLines(written), []);
});

it("nobody writes code for what a statechart, an agent or a person does", () => {
  const { idle, done, working, blueprint } = makeWorkingDraft();
  const program = blueprint.programs[0]!.name;
  const byCode = updateProgram(blueprint, program, { implementation: { type: "code" } });
  const byPerson = updateProgram(blueprint, program, { implementation: { type: "user" } });
  const [first] = byPerson.transitions;
  const deciding = updateTransition(byPerson, first!.id, {
    branches: [makeBranch(byPerson, idle, done), makeBranch(byPerson, idle, working)],
  });
  const calculating = updateTransition(byPerson, first!.id, {
    branches: [{ ...first!.branches[0]!, values: { total: "payload.price * 2" } }],
  });
  assert.isFalse(needsCode(byPerson));
  for (const drawing of [blueprint, byCode, deciding, calculating])
    assert.isTrue(needsCode(drawing));

  const writeFiles = (drawing: Blueprint) => ({
    "chart.ts": writeChart(drawing),
    ...writeStarterFiles(drawing),
  });
  const files = writeFiles(byPerson);
  assert.deepEqual(Object.keys(files), ["chart.ts", "implementation.ts"]);
  assert.deepEqual(findRefusedLines(files), []);

  // Of two programs, only the one that is code is left to write.
  const { blueprint: grown, id: next } = addState(byPerson, null);
  const { blueprint: added, name } = addProgram(connect(grown, working, undefined, next).blueprint);
  const started = setProgramOf(added, next, name);
  const stopped = findTrigger(started, next, `${name}.Stopped`);
  const mixed = writeFiles(connect(started, next, stopped, done).blueprint);
  assert.deepEqual(Object.keys(mixed), ["chart.ts", "implementation.ts", `programs/${name}.ts`]);
  assert.deepEqual(findRefusedLines(mixed), ["const work: Effect.Effect<void> = undefined;"]);
});

const supplier = {
  name: "supplier",
  type: {
    type: "group",
    fields: [
      { name: "name", type: "string" },
      { name: "isKnown", type: "boolean" },
    ],
  },
} as const;
const invoiceFields = [
  { name: "amount", type: "number" },
  { name: "tags", type: { type: "list", of: "string" } },
  supplier,
  { name: "lines", type: { type: "list", of: supplier.type } },
] as const;

it("lists and groups survive becoming a chart and being read back", () => {
  const draft = makeBlueprint("Invoice");
  const typed = updateState(
    updateMessage(draft, "SOMETHING_HAPPENS", { payload: invoiceFields }),
    draft.states[1]!.id,
    { fields: invoiceFields },
  );
  assert.deepEqual(findProblems(typed), []);
  const read = readBlueprint(compileBlueprint(typed).definition);
  assert.deepEqual(read.messages[0]?.payload, invoiceFields);
  assert.deepEqual(read.states[1]?.fields, invoiceFields);
});

it("a list or a group moves on only to a field that holds the same", () => {
  const draft = makeBlueprint("Invoice");
  const other = { ...supplier, type: { ...supplier.type, fields: [supplier.type.fields[0]] } };
  const typed = updateState(
    updateMessage(draft, "SOMETHING_HAPPENS", { payload: [invoiceFields[1], other] }),
    draft.states[1]!.id,
    { fields: invoiceFields },
  );
  const { reduce, definition } = compileBlueprint(typed);
  const sent = { tags: ["urgent"], supplier: { name: "Miller" } };
  const { next } = reduce(definition.initial.make({}), "SOMETHING_HAPPENS", sent)!;
  assert.deepInclude(next as object, {
    amount: 0,
    tags: ["urgent"],
    supplier: { name: "", isKnown: false },
    lines: [],
  });
});

/** The drawing with everything in `names` passed on by the branch from one state to another. */
function pass(blueprint: Blueprint, from: string, to: string, names: readonly string[]) {
  const transition = blueprint.transitions.find(
    (one) => one.from === from && one.branches.some((branch) => branch.to === to),
  )!;
  const index = transition.branches.findIndex((branch) => branch.to === to);
  return setPassed(blueprint, transition.id, index, names);
}
const fieldNames = (blueprint: Blueprint, id: string) =>
  findState(blueprint, id).fields.map(({ name }) => name);

it("a state has the data that is passed to it and nothing else", () => {
  const { blueprint, working } = makeWorkingDraft();
  const first = blueprint.initial;
  const program = blueprint.programs[0]!.name;
  const brought = updateMessage(blueprint, "SOMETHING_HAPPENS2", { payload: invoiceFields });
  assert.deepEqual(fieldNames(brought, working), []);

  const passed = pass(brought, first, working, ["amount", "supplier"]);
  assert.deepEqual(fieldNames(passed, working), ["amount", "supplier"]);
  const using = updateProgram(passed, program, { input: [invoiceFields[0], supplier] });

  // A new name goes along with the data, to the program too, and so does a new type.
  const total = { name: "total", type: "string" } as const;
  const renamed = updateMessage(using, "SOMETHING_HAPPENS2", {
    payload: [total, ...invoiceFields.slice(1)],
  });
  assert.deepEqual(findState(renamed, working).fields, [total, supplier]);
  assert.deepEqual(renamed.programs[0]?.input, [total, supplier]);
  assert.deepEqual(findProblems(renamed), []);

  const removed = updateMessage(renamed, "SOMETHING_HAPPENS2", { payload: [supplier] });
  assert.deepEqual(fieldNames(removed, working), ["supplier"]);
  assert.deepEqual(removed.programs[0]?.input, [supplier]);
  assert.deepEqual(findProblems(removed), []);
});

it("data that only goes in circles is gone once nothing brings it", () => {
  const draft = makeBlueprint("Job");
  const [first, second] = draft.states.map(({ id }) => id) as [string, string];
  const third = addState(draft, null);
  const there = connect(third.blueprint, second, undefined, third.id).blueprint;
  const back = connect(there, third.id, undefined, second).blueprint;
  const brought = updateMessage(back, "SOMETHING_HAPPENS", { payload: [invoiceFields[0]] });
  const names = ["amount"];
  const around = pass(
    pass(pass(brought, first, second, names), second, third.id, names),
    third.id,
    second,
    names,
  );
  assert.deepEqual(
    [second, third.id].map((id) => fieldNames(around, id)),
    [names, names],
  );
  assert.deepEqual(findProblems(around), []);
  const without = pass(around, first, second, []);
  assert.deepEqual(
    [second, third.id].map((id) => fieldNames(without, id)),
    [[], []],
  );
});

it("every way into a state has to pass the data that it has", () => {
  const draft = makeBlueprint("Job");
  const [first, done] = draft.states.map(({ id }) => id) as [string, string];
  const brought = updateMessage(draft, "SOMETHING_HAPPENS", { payload: [invoiceFields[0]] });
  const passed = pass(brought, first, done, ["amount"]);
  const { blueprint } = connect(passed, first, undefined, done);
  assert.match(findProblems(blueprint)[0]?.message ?? "", /Finished gets amount from elsewhere/u);
  // One that stays keeps what the state has.
  const staying = connect(passed, done, undefined, done).blueprint;
  assert.deepEqual(findProblems(staying), []);
  const { reduce, definition } = compileBlueprint(staying);
  const { next } = reduce(definition.initial.make({}), "SOMETHING_HAPPENS", { amount: 3 })!;
  const { next: after } = reduce(next as never, "SOMETHING_HAPPENS2", undefined)!;
  assert.deepInclude(after as object, { amount: 3 });
});

it("a process is drawn backwards from what its end needs", () => {
  const draft = makeBlueprint("Job");
  const [first, done] = draft.states.map(({ id }) => id) as [string, string];
  const [amount] = invoiceFields;
  const lacking = (blueprint: Blueprint) => findGaps(blueprint).map(({ state }) => state);
  const needing = setNeeds(draft, done, [amount, supplier]);
  assert.deepEqual(findProblems(needing), []);
  assert.deepEqual(lacking(needing), [done, done]);

  // The way that led to the end now leads to what comes before it.
  const { id: middle, blueprint: stepped } = addStateBefore(needing, done);
  assert.deepEqual(
    stepped.transitions.map(({ from, branches }) => [from, branches[0]?.to]),
    [
      [first, middle],
      [middle, done],
    ],
  );
  const lineOf = (from: string) => stepped.transitions.find((one) => one.from === from)!.id;
  const ending = supplyData(
    supplyData(stepped, lineOf(middle), 0, [amount], "message"),
    lineOf(middle),
    0,
    [supplier],
    "state",
  );
  assert.deepEqual(findState(ending, middle).needs, [supplier]);
  assert.deepEqual(lacking(ending), [middle]);
  const whole = supplyData(ending, lineOf(first), 0, [supplier], "message");
  assert.deepEqual(findGaps(whole), []);
  assert.deepEqual(findProblems(whole), []);

  // Called something else at the end, it is called that all the way back.
  const vendor = { ...supplier, name: "vendor" };
  const renamed = setNeeds(whole, done, [amount, vendor]);
  assert.deepEqual(findGaps(renamed), []);
  assert.deepEqual(findState(renamed, middle).fields, [vendor]);
  assert.isTrue(
    renamed.messages.some(({ payload }) =>
      getFields(payload).some(({ name }) => name === "vendor"),
    ),
  );
  // No longer needed, it is only what is passed.
  assert.deepEqual(fieldNames(setNeeds(renamed, done, []), done), ["amount", "vendor"]);
});

it("a step before one that works by itself leaves that work in place", () => {
  const { blueprint, working } = makeWorkingDraft();
  const { blueprint: stepped } = addStateBefore(blueprint, working);
  assert.deepEqual(findProblems(stepped), []);
  assert.equal(stepped.transitions.filter(({ from }) => from === working).length, 2);
});

it("a record that may be new survives becoming a chart, and its code typechecks", () => {
  const type = {
    type: "link",
    collectionId: "suppliers",
    orNew: { ...supplier.type, dataType: "Supplier" },
  } as const;
  const { blueprint, working } = makeWorkingDraft();
  const brought = updateMessage(blueprint, "SOMETHING_HAPPENS2", {
    payload: [{ name: "supplier", type }],
  });
  const passed = pass(brought, blueprint.initial, working, ["supplier"]);
  assert.deepEqual(findProblems(passed), []);
  const read = readBlueprint(compileBlueprint(passed).definition);
  assert.deepEqual(read.messages.find(({ name }) => name === "SOMETHING_HAPPENS2")?.payload, [
    { name: "supplier", type: { ...type, orNew: supplier.type } },
  ]);
  const files = { "chart.ts": writeChart(passed), ...writeStarterFiles(passed) };
  const written = Object.fromEntries(
    Object.entries(files).map(([path, source]) => [
      path,
      source.replace("const work: Effect.Effect<void> = undefined;", "const work = Effect.void;"),
    ]),
  );
  assert.deepEqual(findRefusedLines(written), []);
});

it("the code made from a drawing with lists and groups typechecks, and moves the data on", () => {
  const { blueprint, working } = makeWorkingDraft();
  const passed = pass(
    updateMessage(blueprint, "SOMETHING_HAPPENS2", { payload: invoiceFields }),
    blueprint.initial,
    working,
    invoiceFields.map(({ name }) => name),
  );
  const typed = updateProgram(passed, blueprint.programs[0]!.name, { input: invoiceFields });
  assert.deepEqual(findProblems(typed), []);
  const files = { "chart.ts": writeChart(typed), ...writeStarterFiles(typed) };
  const written = Object.fromEntries(
    Object.entries(files).map(([path, source]) => [
      path,
      source.replace(
        "const work: Effect.Effect<void> = undefined;",
        "const work = Effect.log(input.lines.map(({ name }) => name), input.amount + 1);",
      ),
    ]),
  );
  assert.deepEqual(findRefusedLines(written), []);
});
