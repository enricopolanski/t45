import { assert, it } from "@effect/vitest";
import { ChartAutomationId } from "@t45/contracts/models/ChartAutomation";
import { getTryAgainTag, type RunDrawing } from "@t45/contracts/models/ChartRun";
import { makeHost } from "@t45/execution-engine/host";
import { makeMemoryStorage } from "@t45/execution-engine/memory";
import type { Report, StartedRun } from "@t45/execution-engine/programs";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import type { Blueprint, BlueprintTransition, Field } from "../src/model/blueprint.ts";
import { compileChart } from "../src/model/compileBlueprint.ts";
import { getRunStatus, listAwaited, readRun } from "../src/model/readRun.ts";

/** Runs a drawing in memory. Its programs do nothing themselves: the test speaks for them. */
const follow = Effect.fnUntraced(function* (
  blueprint: Blueprint,
  programs: RunDrawing["programs"],
  answers: Readonly<Record<string, string>> = {},
) {
  const chart = compileChart(blueprint, {
    canTryAgain: true,
    getAnswer: (question) => answers[question],
  });
  const started: StartedRun[] = [];
  let report: Report = () => Effect.die("The host isn't there yet.");
  const host = yield* makeHost({
    storage: makeMemoryStorage(),
    resolve: () => Effect.succeed(chart),
    programs: (tell) => {
      report = tell;
      return Effect.succeed({
        start: (run) => Effect.sync(() => void started.push(run)),
        send: () => Effect.void,
        stop: () => Effect.void,
      });
    },
  });
  yield* host.start({ id: "run", chart: blueprint.name, version: "A" });
  let sent = 0;
  const say = (
    program: string,
    tag: string,
    payload: Schema.Json,
    { hasStopped }: { readonly hasStopped: boolean },
  ) => {
    const { id } = started.findLast(({ definition }) => definition.id === program)!;
    return report(id, {
      id: hasStopped ? `${id}/stopped` : `${id}/${++sent}`,
      version: "A",
      tag,
      payload,
      hasStopped,
    });
  };
  const drawing: RunDrawing = {
    automationId: ChartAutomationId.make("00000000-0000-4000-8000-000000000001"),
    title: "A drawing",
    blueprint,
    programs,
  };
  return {
    send: (tag: string, payload: Schema.Json = null) =>
      host.send({ actor: "run", id: `sent-${++sent}`, version: "A", tag, payload }),
    answer: (program: string, tag: string, payload: Schema.Json = null) =>
      say(program, tag, payload, { hasStopped: false }),
    fail: (program: string, error: string) =>
      say(program, `${program}.Failed`, { _tag: "Failed", error }, { hasStopped: true }),
    end: (program: string) =>
      say(program, `${program}.Ended`, { _tag: "Ended" }, { hasStopped: true }),
    read: Effect.gen(function* () {
      const { state, runs, isAtEnd, stop } = (yield* host.saved("run"))!;
      const log = yield* host.history("run");
      const charts = readRun(drawing, [
        {
          id: "run",
          program: null,
          state,
          runs,
          isAtEnd,
          stop,
          startedAt: 0,
          log,
          chatId: null,
          stuckPage: null,
        },
      ]);
      return { ...charts.get("run")!, status: getRunStatus(charts) };
    }),
  };
});

const makeState = (name: string, fields: readonly Field[] = [], parent: string | null = null) => ({
  id: name,
  name,
  parent,
  fields,
});
const lead = (
  from: string,
  message: string,
  ...branches: BlueprintTransition["branches"]
): BlueprintTransition => ({
  id: `${from} ${message}`,
  from,
  on: { type: "message", message },
  branches,
});
/** Work that stops and leaves the step as it is: nobody has drawn what happens then. */
const stay = (state: string, program: string): BlueprintTransition => ({
  id: `${state} stopped`,
  from: state,
  on: { type: "stop", program, stop: "Stopped" },
  branches: [{ to: state, passes: [], values: {} }],
});
const makeProgram = (name: string, emits: readonly string[], input: readonly Field[] = []) => ({
  name,
  input,
  accepts: [],
  emits,
});

const texts: Field = { name: "texts", type: { type: "list", of: "string" } };
const open: Field = { name: "open", type: { type: "list", of: "string" } };
const question = "is anything open?";

/** Texts are read; what is still open is looked up; people can add texts while they are read. */
const reading: Blueprint = {
  name: "Reading",
  rootName: "ReadingState",
  states: [
    makeState("Waiting"),
    makeState("ReadingTexts", [texts]),
    makeState("LookingUp", [open]),
    makeState("Done", [open]),
  ],
  initial: "Waiting",
  messages: [
    { name: "START", payload: [texts] },
    { name: "MORE", payload: [texts] },
    { name: "FOUND", payload: [open] },
    { name: "LOOKED_UP", payload: [] },
  ],
  programs: [makeProgram("Read", ["FOUND"], [texts]), makeProgram("LookUp", ["LOOKED_UP"], [open])],
  transitions: [
    lead("Waiting", "START", {
      to: "ReadingTexts",
      passes: ["texts"],
      values: {},
      starts: "Read",
    }),
    lead("ReadingTexts", "MORE", { to: "ReadingTexts", passes: ["texts"], values: {} }),
    lead(
      "ReadingTexts",
      "FOUND",
      { to: "Done", path: [{ question, answer: "no" }], passes: ["open"], values: {} },
      {
        to: "LookingUp",
        path: [{ question, answer: "yes" }],
        passes: ["open"],
        values: {},
        starts: "LookUp",
      },
    ),
    stay("ReadingTexts", "Read"),
    lead("LookingUp", "LOOKED_UP", { to: "Done", passes: ["open"], values: {} }),
    stay("LookingUp", "LookUp"),
  ],
};
const agents = {
  Read: { type: "agent", id: "reader", name: "Reader" },
  LookUp: { type: "agent", id: "researcher", name: "Researcher" },
} as const;

it.effect("a run follows the branch that the question's answer leads to", () =>
  Effect.gen(function* () {
    const run = yield* follow(reading, agents, { [question]: "yes" });
    assert.equal((yield* run.read).status, "waiting");
    yield* run.send("START", { texts: ["a"] });
    const before = yield* run.read;
    assert.equal(before.status, "running");
    assert.deepInclude(before.active, {
      state: "ReadingTexts",
      data: { texts: ["a"] },
      enteredAt: 0,
      working: { program: "Read", run: "run/1.0" },
    });

    yield* run.answer("Read", "FOUND", { open: ["b"] });
    const { active, moves } = yield* run.read;
    assert.deepEqual(
      active.map(({ state, data }) => ({ state, data })),
      [{ state: "LookingUp", data: { open: ["b"] } }],
    );
    assert.deepEqual(
      moves.map(({ from, to, branches }) => ({
        from,
        to,
        answers: branches.flatMap(({ path = [] }) => path.map(({ answer }) => answer)),
      })),
      [
        { from: "Waiting", to: "ReadingTexts", answers: [] },
        { from: "ReadingTexts", to: "LookingUp", answers: ["yes"] },
      ],
    );
    yield* run.answer("LookUp", "LOOKED_UP");
    assert.equal((yield* run.read).status, "completed");
  }).pipe(Effect.scoped),
);

it.effect("a message that only changes the data of a step isn't another visit", () =>
  Effect.gen(function* () {
    const run = yield* follow(reading, agents);
    yield* run.send("START", { texts: ["a"] });
    yield* run.send("MORE", { texts: ["a", "b"] });
    const { active, moves } = yield* run.read;
    assert.deepEqual(active[0]?.data, { texts: ["a", "b"] });
    assert.equal(active[0]?.working?.run, "run/1.0");
    assert.deepEqual(
      moves.map(({ isUpdate }) => isUpdate),
      [false, true],
    );
  }).pipe(Effect.scoped),
);

it.effect("work that goes wrong leaves the run stuck until somebody tries again", () =>
  Effect.gen(function* () {
    const run = yield* follow(reading, agents, { [question]: "no" });
    yield* run.send("START", { texts: ["a"] });
    yield* run.fail("Read", "The file is empty.");
    const stuck = yield* run.read;
    assert.equal(stuck.status, "stuck");
    assert.deepEqual(stuck.active[0]?.failure, { program: "Read", error: "The file is empty." });

    // Nobody waits for it, so it changes nothing.
    assert.equal((yield* run.send("START", { texts: [] }))._tag, "Refused");
    yield* run.send(getTryAgainTag("Read"));
    const again = yield* run.read;
    assert.equal(again.status, "running");
    assert.equal(again.active[0]?.failure, undefined);
    assert.equal(again.active[0]?.working?.run, "run/4.0");
    assert.lengthOf(again.moves, 3);

    yield* run.end("Read");
    assert.deepEqual((yield* run.read).active[0]?.failure, {
      program: "Read",
      error: "it ended without an answer.",
    });
  }).pipe(Effect.scoped),
);

/** Both checks run at the same time, and the order is packed once both are through. */
const checking: Blueprint = {
  name: "Checking",
  rootName: "CheckingState",
  states: [
    makeState("New"),
    { ...makeState("Checks"), isParallel: true },
    { ...makeState("Payment", [], "Checks"), initial: "Paying" },
    makeState("Paying", [], "Payment"),
    makeState("Paid", [], "Payment"),
    { ...makeState("Stock", [], "Checks"), initial: "Counting" },
    makeState("Counting", [], "Stock"),
    makeState("Reserved", [], "Stock"),
    makeState("Packed"),
  ],
  initial: "New",
  messages: [
    { name: "ORDERED", payload: [] },
    { name: "PAID", payload: [] },
    { name: "RESERVED", payload: [] },
    { name: "PACK", payload: [] },
  ],
  programs: [],
  transitions: [
    lead("New", "ORDERED", { to: "Checks", values: {} }),
    lead("Paying", "PAID", { to: "Paid", values: {} }),
    lead("Counting", "RESERVED", { to: "Reserved", values: {} }),
    {
      ...lead("Checks", "PACK", { to: "Packed", values: {} }),
      all: ["Paid", "Reserved"],
    },
  ],
};

it.effect("the parts of a parallel step move one by one, and join", () =>
  Effect.gen(function* () {
    const run = yield* follow(checking, {});
    yield* run.send("ORDERED");
    const listActive = Effect.map(run.read, ({ active }) => active.map(({ state }) => state));
    assert.deepEqual(yield* listActive, ["Checks", "Paying", "Counting"]);
    yield* run.send("RESERVED");
    assert.deepEqual(yield* listActive, ["Checks", "Paying", "Reserved"]);
    yield* run.send("PAID");
    yield* run.send("PACK");
    const { active, moves, status } = yield* run.read;
    assert.deepEqual(
      active.map(({ state }) => state),
      ["Packed"],
    );
    assert.equal(status, "completed");
    assert.deepEqual(
      moves.map(({ from, to }) => `${from} → ${to}`),
      ["New → Checks", "Counting → Reserved", "Paying → Paid", "Checks → Packed"],
    );
  }).pipe(Effect.scoped),
);

it.effect("what joins the parts of a parallel step is asked for once, when both are through", () =>
  Effect.gen(function* () {
    const run = yield* follow(checking, {});
    const listAsked = Effect.map(run.read, (progress) =>
      progress.active.flatMap(({ state }) =>
        listAwaited(progress, state).map(({ name }) => `${state}: ${name}`),
      ),
    );
    yield* run.send("ORDERED");
    assert.deepEqual(yield* listAsked, ["Paying: PAID", "Counting: RESERVED"]);
    yield* run.send("PAID");
    assert.deepEqual(yield* listAsked, ["Counting: RESERVED"]);
    yield* run.send("RESERVED");
    assert.deepEqual(yield* listAsked, ["Paid: PACK"]);
  }).pipe(Effect.scoped),
);

it.effect("a run waits for someone only where someone can move it on", () =>
  Effect.gen(function* () {
    const { transitions } = checking;
    const later: BlueprintTransition = {
      id: "later",
      from: "New",
      on: { type: "message", message: "ORDERED", after: "2 days" },
      branches: [{ to: "Checks", values: {} }],
    };
    const timed = yield* follow(
      { ...checking, transitions: [later, ...transitions.slice(1)] },
      agents,
    );
    assert.equal((yield* timed.read).status, "running");
    const both = yield* follow({ ...checking, transitions: [...transitions, later] }, agents);
    assert.equal((yield* both.read).status, "waiting");
  }).pipe(Effect.scoped),
);
