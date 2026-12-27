import { assert, it } from "@effect/vitest";

import { type Blueprint, type Field, getProgramsOf } from "../src/model/blueprint.ts";
import { makeBlueprint, updateProgram } from "../src/model/editBlueprint.ts";
import { findProblems } from "../src/model/findProblems.ts";
import {
  drawProgram,
  findContractGaps,
  findRestarts,
  findUses,
  followContract,
  getContract,
  readContract,
} from "../src/model/programs.ts";

const documents: Field = { name: "documents", type: { type: "list", of: "file" } };
const articles: Field = {
  name: "articles",
  type: {
    type: "list",
    of: { type: "group", dataType: "Article", fields: [{ name: "price", type: "number" }] },
  },
};

/** Documents come in, an extraction reads them, and the process ends with the articles. */
const analysis: Blueprint = {
  name: "Analysis",
  rootName: "AnalysisState",
  states: [
    { id: "waiting", name: "WaitingForDocuments", parent: null, fields: [] },
    { id: "reading", name: "Reading", parent: null, fields: [documents] },
    { id: "done", name: "Done", parent: null, fields: [articles], needs: [articles] },
  ],
  initial: "waiting",
  messages: [
    { name: "RECEIVED", payload: [documents] },
    { name: "ARTICLES_EXTRACTED", payload: [articles] },
    { name: "NOTHING_FOUND", payload: [] },
  ],
  programs: [
    {
      name: "Extraction",
      input: [documents],
      accepts: [],
      emits: ["ARTICLES_EXTRACTED", "NOTHING_FOUND"],
    },
  ],
  transitions: [
    {
      id: "received",
      from: "waiting",
      on: { type: "message", message: "RECEIVED" },
      branches: [{ to: "reading", passes: ["documents"], values: {}, starts: "Extraction" }],
    },
    {
      id: "extracted",
      from: "reading",
      on: { type: "message", message: "ARTICLES_EXTRACTED" },
      branches: [{ to: "done", passes: ["articles"], values: {} }],
    },
    {
      id: "nothing",
      from: "reading",
      on: { type: "message", message: "NOTHING_FOUND" },
      branches: [{ to: "reading", passes: [], values: {} }],
    },
    {
      id: "stopped",
      from: "reading",
      on: { type: "stop", program: "Extraction", stop: "Stopped" },
      branches: [{ to: "reading", passes: [], values: {} }],
    },
  ],
};
const [extraction] = analysis.programs as [Blueprint["programs"][number]];

it("a statechart drawn for a program gets and answers what the chart that uses it expects", () => {
  assert.deepEqual(findProblems(analysis), []);
  const drawn = drawProgram(analysis, extraction);
  assert.deepEqual(findProblems(drawn), []);
  assert.deepEqual(readContract(drawn), getContract(analysis, extraction));
  assert.deepEqual(findContractGaps(getContract(analysis, extraction), readContract(drawn)), []);
});

it("a program without answers is drawn with one end", () => {
  const quiet = { name: "Archive", input: [], accepts: [], emits: [] };
  const drawn = drawProgram({ ...analysis, programs: [quiet] }, quiet);
  assert.deepEqual(findProblems(drawn), []);
  assert.deepEqual(readContract(drawn), {
    input: [],
    answers: [{ name: "FINISHED", payload: [] }],
  });
});

it("a chart says where its program differs from the statechart that does the work", () => {
  const gaps = findContractGaps(getContract(analysis, extraction), {
    input: [documents, { name: "supplier", type: "string" }],
    answers: [
      { name: "ARTICLES_EXTRACTED", payload: [] },
      { name: "UNREADABLE", payload: [] },
    ],
  });
  assert.deepEqual(gaps, [
    "It needs supplier (text), which it doesn't get here.",
    'It ends with "articles extracted" without articles (list of Article).',
    'It never ends with "nothing found".',
    'It can also end with "unreadable", which nothing here waits for.',
  ]);
});

it("a statechart that waits again for what set it off can't be started by another one", () => {
  const [start] = analysis.transitions;
  const count = (added: Partial<typeof start>) => {
    const again = { ...start!, id: "again", from: "reading", ...added };
    return findRestarts({ ...analysis, transitions: [...analysis.transitions, again] }).length;
  };
  assert.deepEqual(findRestarts(analysis), []);
  assert.equal(count({}), 1);
  const back = { to: "waiting", values: {} };
  assert.equal(count({ on: { type: "message", message: "NOTHING_FOUND" }, branches: [back] }), 1);
});

it("a step takes over what its program needs and answers, and keeps what was drawn", () => {
  const actual = {
    input: [documents, { name: "supplier", type: "string" } as const],
    answers: [
      ...getContract(analysis, extraction).answers,
      { name: "UNREADABLE", payload: [{ name: "reason", type: "string" } as const] },
    ],
  };
  const next = followContract(analysis, "reading", "Extraction", actual);
  const [program] = getProgramsOf(next, "reading") as [Blueprint["programs"][number]];
  assert.deepEqual(findContractGaps(getContract(next, program), actual), []);
  for (const { id } of analysis.transitions)
    assert.isTrue(next.transitions.some((transition) => transition.id === id));
  assert.deepEqual(followContract(next, "reading", "Extraction", actual), next);
});

it("a chart that never ran a program can take one over whole", () => {
  const empty = makeBlueprint("Onboarding");
  const last = empty.states[1]!.id;
  const running = {
    ...empty,
    programs: [{ name: "Extraction", input: [], accepts: [], emits: [] }],
    transitions: empty.transitions.map((transition) => ({
      ...transition,
      branches: transition.branches.map((branch) => ({ ...branch, starts: "Extraction" })),
    })),
  };
  const actual = readContract(drawProgram(analysis, extraction));
  const next = followContract(running, last, "Extraction", actual);
  assert.deepEqual(findContractGaps(getContract(next, next.programs[0]!), actual), []);
});

it("a statechart or an agent is found in every step it works in", () => {
  const used = updateProgram(analysis, "Extraction", {
    implementation: { type: "statechart", id: "one" },
  });
  const uses = (type: "statechart" | "agent", id: string) =>
    findUses(used, { type, id }).map(({ name }) => name);
  assert.deepEqual(uses("statechart", "one"), ["Reading"]);
  assert.deepEqual(uses("statechart", "other"), []);
  assert.deepEqual(uses("agent", "one"), []);
});
