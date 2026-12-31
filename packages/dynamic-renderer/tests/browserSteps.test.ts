import { assert, it } from "@effect/vitest";
import type { BrowserStep } from "@t45/contracts/models/BrowserStep";

import type { Blueprint, Field } from "../src/model/blueprint.ts";
import {
  makeBlueprint,
  setNeeds,
  updateMessage,
  updateProgram,
} from "../src/model/editBlueprint.ts";
import { findProblems } from "../src/model/findProblems.ts";
import { applyEach, findStatechartGaps, getContract } from "../src/model/programs.ts";
import { tellBrowserStep } from "../src/reading/browserWords.ts";

const url: Field = { name: "url", type: "url" };
const title: Field = { name: "title", type: "string" };
const pages: Field = { name: "pages", type: { type: "list", of: "url" } };

const openArticle: BrowserStep = {
  browser: "browserless",
  login: { name: "Example shop", by: "session" },
  pause: 8,
  commands: [
    { run: "goto {{url}}" },
    { run: `click "getByRole('button', { name: 'Accept' })"`, ifThere: true },
  ],
  waits: 20,
  pages: [
    {
      answer: "ARTICLE_SHOWN",
      when: { shows: "h1", butNot: ["Loading"] },
      reads: { title: { read: "text", of: "h1" } },
    },
    { answer: "NOT_LOADED" },
  ],
};

/** A process that opens one web address and reads the title there. */
const reading: Blueprint = {
  name: "Reading",
  rootName: "ReadingState",
  states: [
    { id: "waiting", name: "Waiting", parent: null, fields: [] },
    { id: "opening", name: "Opening", parent: null, fields: [url], needs: [url] },
    { id: "read", name: "TitleRead", parent: null, fields: [title], needs: [title] },
    { id: "unclear", name: "NotLoaded", parent: null, fields: [] },
  ],
  initial: "waiting",
  messages: [
    { name: "START", payload: [url] },
    { name: "ARTICLE_SHOWN", payload: [title] },
    { name: "NOT_LOADED", payload: [] },
  ],
  programs: [
    {
      name: "OpenArticle",
      input: [url],
      accepts: [],
      emits: ["ARTICLE_SHOWN", "NOT_LOADED"],
      implementation: { type: "browser", step: openArticle },
    },
  ],
  transitions: [
    {
      id: "start",
      from: "waiting",
      on: { type: "message", message: "START" },
      branches: [{ to: "opening", passes: ["url"], values: {}, starts: "OpenArticle" }],
    },
    {
      id: "shown",
      from: "opening",
      on: { type: "message", message: "ARTICLE_SHOWN" },
      branches: [{ to: "read", passes: ["title"], values: {} }],
    },
    {
      id: "late",
      from: "opening",
      on: { type: "message", message: "NOT_LOADED" },
      branches: [{ to: "unclear", passes: [], values: {} }],
    },
    {
      id: "stopped",
      from: "opening",
      on: { type: "stop", program: "OpenArticle", stop: "Stopped" },
      branches: [{ to: "unclear", passes: [], values: {} }],
    },
  ],
};
const withStep = (step: Partial<BrowserStep>) =>
  findProblems(
    updateProgram(reading, "OpenArticle", {
      implementation: { type: "browser", step: { ...openArticle, ...step } },
    }),
  ).map(({ message }) => message);

it("a step in the browser only names data it gets, and answers with what the process expects", () => {
  assert.deepEqual(findProblems(reading), []);
  assert.deepEqual(withStep({ commands: [{ run: "goto {{address}}" }] }), [
    "OpenArticle uses {{address}}, which it doesn't get.",
  ]);
  assert.deepEqual(withStep({ pages: [openArticle.pages[0]!] }), [
    `OpenArticle doesn't say on which page it answers "NOT_LOADED".`,
  ]);
  assert.deepEqual(
    withStep({
      pages: [{ answer: "ARTICLE_SHOWN", when: { shows: "h1" } }, openArticle.pages[1]!],
    }),
    [`OpenArticle, on the page for "ARTICLE_SHOWN": it doesn't read "title".`],
  );
});

it("only a step that signs in with the saved data gets to name it", () => {
  const commands = [
    { run: "goto https://shop.example/login" },
    { run: `fill "getByLabel('Customer number')" {{login.customerNumber}}` },
    { run: `fill "getByLabel('Password')" {{login.password}}` },
  ];
  assert.deepEqual(withStep({ commands }), [
    "OpenArticle uses {{login.customerNumber}}, which it doesn't get.",
    "OpenArticle uses {{login.password}}, which it doesn't get.",
  ]);
  assert.deepEqual(withStep({ commands, login: { name: "Example shop", by: "password" } }), []);
});

it("the step goes on working when people call its data and its answers something else", () => {
  const renamed = [
    (blueprint: Blueprint) => updateMessage(blueprint, "NOT_LOADED", { name: "TOO_SLOW" }),
    (blueprint: Blueprint) =>
      updateMessage(blueprint, "ARTICLE_SHOWN", {
        payload: [{ name: "headline", type: "string" }],
      }),
    (blueprint: Blueprint) => setNeeds(blueprint, "opening", [{ name: "address", type: "url" }]),
  ].reduce((next, rename) => rename(next), reading);
  assert.deepEqual(findProblems(renamed), []);
  const [{ implementation }] = renamed.programs as [Blueprint["programs"][number]];
  assert(implementation?.type === "browser");
  assert.equal(implementation.step.commands[0]!.run, "goto {{address}}");
  assert.deepEqual(
    implementation.step.pages.map(({ answer, reads = {} }) => [answer, Object.keys(reads)]),
    [
      ["ARTICLE_SHOWN", ["headline"]],
      ["TOO_SLOW", []],
    ],
  );
});

it("people read what the step does in words", () => {
  assert.deepEqual(tellBrowserStep(openArticle, getContract(reading, reading.programs[0]!)), {
    setup: [
      "In Browserless",
      "Signed in as “Example shop”, as it was left",
      "At least 8 seconds between two pages of a website",
    ],
    does: ["Opens ‹url›", "Clicks the button “Accept”, if it's there"],
    pages: [
      {
        answer: "Article shown",
        when: "when it shows “h1”, but not as “Loading”",
        reads: "title",
      },
      {
        answer: "Not loaded",
        when: "when none of the others is there within 20 seconds",
        reads: "",
      },
    ],
  });
});

it("a statechart that works for one entry after the other gets a list and says when none fits", () => {
  const each = {
    of: "pages",
    as: "url",
    atMost: 5,
    until: ["TITLE_READ"],
    unsure: ["NOT_LOADED"],
    none: "NOTHING_FITS",
    someUnsure: "SOME_NOT_OPENED",
  };
  const search = makeBlueprint("Search");
  const program: Blueprint["programs"][number] = {
    name: "FindArticle",
    input: [pages],
    accepts: [],
    emits: ["TITLE_READ", "NOTHING_FITS", "SOME_NOT_OPENED"],
    implementation: { type: "statechart", id: "reading", each },
  };
  const messages = [
    { name: "TITLE_READ", payload: [title] },
    { name: "NOTHING_FITS", payload: [] },
    { name: "SOME_NOT_OPENED", payload: [] },
  ];
  const gapsOf = (changes: Partial<typeof each>) =>
    findStatechartGaps(
      { ...search, messages },
      { ...program, implementation: { type: "statechart", id: "", each: { ...each, ...changes } } },
      reading,
    );
  assert.deepEqual(gapsOf({}), []);
  assert.deepEqual(gapsOf({ unsure: ["BLOCKED"] }), [`It never ends with "blocked".`]);
  assert.include(gapsOf({ as: "page" }), `It doesn't take an entry as "page".`);
  assert.deepEqual(applyEach({ input: [url], answers: [] }, each).input, [
    { name: "pages", type: { type: "list", of: "url" } },
  ]);
});
