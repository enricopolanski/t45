import { assert, it } from "@effect/vitest";

import { codeCharts, exampleCharts } from "../src/charts.ts";
import type { Blueprint } from "../src/model/blueprint.ts";
import { readBlueprint } from "../src/model/readBlueprint.ts";
import { findCrossings } from "../src/reading/crossings.ts";
import { makePicture } from "../src/reading/graph.ts";
import { layout } from "../src/reading/layout.ts";

type Arrow = {
  readonly from: string;
  readonly to: string;
  readonly on: string;
  /** How long until it is sent by itself. */
  readonly after?: string;
  /** The program that starts with it. */
  readonly starts?: string;
};
type Drawn = {
  /** Each step with the box it is in, or null. A box comes before what is in it. */
  readonly steps: Readonly<Record<string, string | null>>;
  readonly arrows: readonly Arrow[];
  /** The step whose program ends or fails without anything happening then. */
  readonly idle?: { readonly step: string; readonly program: string };
};

/** A drawing that starts in its first step, and in the first step of each box. */
function draw({ steps, arrows, idle }: Drawn): Blueprint {
  const names = Object.keys(steps);
  const programs = [...new Set(arrows.flatMap(({ starts }) => starts ?? []))];
  return {
    name: "Process",
    rootName: "ProcessState",
    states: names.map((name) => {
      const first = names.find((other) => steps[other] === name);
      return { id: name, name, parent: steps[name]!, fields: [], ...(first && { initial: first }) };
    }),
    initial: names[0]!,
    messages: [...new Set(arrows.map(({ on }) => on))].map((name) => ({ name, payload: [] })),
    programs: programs.map((name) => ({ name, input: [], accepts: [], emits: [] })),
    transitions: [
      ...arrows.map(({ from, to, on, after, starts }) => ({
        id: `${from}:${on}`,
        from,
        on: { type: "message" as const, message: on, ...(after && { after }) },
        branches: [{ to, values: {}, ...(starts && { starts }) }],
      })),
      ...(idle
        ? [
            {
              id: `${idle.step}:stopped`,
              from: idle.step,
              on: { type: "stop" as const, program: idle.program, stop: "Stopped" as const },
              branches: [{ to: idle.step, values: {} }],
            },
          ]
        : []),
    ],
  };
}

const toPicture = (blueprint: Blueprint) =>
  makePicture(blueprint, {
    decisions: "diamond",
    messages: "arrows",
    loops: "wire",
    names: true,
    isTree: true,
  });
async function findCrossingsOf(blueprint: Blueprint) {
  const picture = toPicture(blueprint);
  return findCrossings(await layout(picture), new Set(picture.cards.map(({ parent }) => parent)));
}

const steps = {
  Waiting: null,
  Extracting: null,
  Validating: null,
  Asking: null,
  Completed: null,
};
const arrows: readonly Arrow[] = [
  { from: "Waiting", to: "Extracting", on: "DOCUMENTS_RECEIVED" },
  { from: "Extracting", to: "Validating", on: "ARTICLES_EXTRACTED" },
  { from: "Validating", to: "Completed", on: "ALL_THERE" },
  { from: "Validating", to: "Asking", on: "SOMETHING_MISSING", starts: "AskUser" },
  { from: "Asking", to: "Validating", on: "ANSWERS_GIVEN" },
  { from: "Asking", to: "Completed", on: "CONTINUE_WITHOUT_IT" },
];
const reminder: Arrow = {
  from: "Asking",
  to: "Asking",
  on: "NO_ANSWER",
  after: "3 days",
  starts: "AskUser",
};

it("crossings are found: lines over each other, through a box and through words", () => {
  const box = { x: 0, y: 0, width: 100, height: 40 };
  const flat = [
    { x: -50, y: 20 },
    { x: 150, y: 20 },
  ];
  const upright = [
    { x: 120, y: -50 },
    { x: 120, y: 50 },
  ];
  const label = { x: 110, y: 10, width: 20, height: 20, text: "words" };
  const placed = {
    width: 200,
    height: 100,
    boxes: new Map([["step", box]]),
    routes: new Map([
      ["flat", { points: flat }],
      ["upright", { points: upright, label }],
      // Shares the line it is on, so it doesn't get in its way.
      ["shared", { points: upright }],
    ]),
  };
  assert.equal(findCrossings(placed, new Set()).length, 3);
  assert.equal(findCrossings(placed, new Set(["step"])).length, 2);
});

it("an arrow that leads back up doesn't cross the one that goes on down", async () => {
  assert.deepEqual(await findCrossingsOf(draw({ steps, arrows })), []);
});

it("a reminder that starts its step again doesn't cross the arrows out of it", async () => {
  assert.deepEqual(await findCrossingsOf(draw({ steps, arrows: [...arrows, reminder] })), []);
});

it("work that ends without anything happening gets no arrow, but its box says so", () => {
  const { cards, links } = toPicture(
    draw({ steps, arrows, idle: { step: "Asking", program: "AskUser" } }),
  );
  assert.isFalse(links.some(({ from, to }) => from === to));
  assert.deepEqual(
    cards.flatMap(({ id, isFailureOpen }) => (isFailureOpen ? [id] : [])),
    ["Asking"],
  );
});

it("arrows out of a box don't cross one that can happen anywhere in it", async () => {
  const inside = {
    Analysis: null,
    Waiting: "Analysis",
    Extracting: "Analysis",
    Validating: "Analysis",
    Asking: "Analysis",
    Completed: null,
  };
  const anytime = { from: "Analysis", to: "Extracting", on: "NEW_DOCUMENTS" };
  assert.deepEqual(
    await findCrossingsOf(draw({ steps: inside, arrows: [...arrows, anytime] })),
    [],
  );
});

it("two arrows from a step back to the same one don't cross", async () => {
  const again = [
    { from: "Loading", to: "Loaded", on: "LOADED" },
    { from: "Loading", to: "Failed", on: "FAILED" },
    { from: "Failed", to: "Loading", on: "RETRY" },
    { from: "Failed", to: "Loading", on: "WAITED", after: "1 second" },
  ];
  assert.deepEqual(
    await findCrossingsOf(
      draw({
        steps: { Idle: null, Loading: null, Loaded: null, Failed: null },
        arrows: [{ from: "Idle", to: "Loading", on: "LOAD" }, ...again],
      }),
    ),
    [],
  );
});

/** Examples whose arrows still cross, and how often. Lower or remove one when it gets better, never raise it. */
const stillCrossing: Readonly<Record<string, number>> = {
  "article-check-and-publish": 1,
  "event-with-four-speakers": 1,
  "expense-claims": 3,
  hiring: 3,
  "supplier-contract-ending": 2,
  "tenant-repair-request": 4,
  elevator: 1,
  history: 26,
  search: 21,
  video: 2,
  voice: 2,
};

it.each([...codeCharts, ...exampleCharts])(
  "the arrows of $name don't cross",
  async ({ name, chart }) => {
    const crossings = await findCrossingsOf(readBlueprint(chart.definition));
    assert.isAtMost(crossings.length, stillCrossing[name] ?? 0, crossings.join("\n"));
  },
);
