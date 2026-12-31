import { expect, test } from "../fixtures.ts";
import { rpc } from "../rpc.ts";

const result = {
  name: "result",
  type: { type: "group", fields: [{ name: "title", type: "string" }] },
};
const results = { name: "results", type: { type: "list", of: result.type } };
const makeState = (name: string, fields: readonly object[] = []) => ({
  id: name,
  name,
  parent: null,
  fields,
  needs: fields,
});
const lead = (from: string, message: string, to: string, data: object = { passes: [] }) => ({
  id: `${from} ${message}`,
  from,
  on: { type: "message", message },
  branches: [{ to, values: {}, ...data }],
});
const stop = (from: string, program: string, to: string) => ({
  id: `${program} stopped`,
  from,
  on: { type: "stop", program, stop: "Stopped" },
  branches: [{ to, passes: [], values: {} }],
});

/** Whether one result fits, which a person says here. */
const checkResult = {
  name: "CheckResult",
  rootName: "CheckResultState",
  initial: "Waiting",
  states: [
    makeState("Waiting"),
    makeState("Asking", [result]),
    makeState("ResultFits"),
    makeState("AnotherOne"),
  ],
  messages: [
    { name: "CHECK", payload: [result] },
    { name: "YES", payload: [] },
    { name: "NO", payload: [] },
  ],
  programs: [
    {
      name: "AskUser",
      input: [result],
      accepts: [],
      emits: ["YES", "NO"],
      implementation: { type: "user" },
    },
  ],
  transitions: [
    lead("Waiting", "CHECK", "Asking", { passes: ["result"], starts: "AskUser" }),
    lead("Asking", "YES", "ResultFits"),
    lead("Asking", "NO", "AnotherOne"),
    stop("Asking", "AskUser", "AnotherOne"),
  ],
};
const makeSearch = (checkResultId: string) => ({
  name: "Search",
  rootName: "SearchState",
  initial: "Waiting",
  states: [
    makeState("Waiting"),
    makeState("CheckingResults", [results]),
    makeState("Found"),
    makeState("NothingFits"),
    makeState("Unclear"),
  ],
  messages: [
    { name: "SEARCHED", payload: [results] },
    { name: "RESULT_FITS", payload: [] },
    { name: "NONE_FITS", payload: [] },
    { name: "SOME_UNCHECKED", payload: [] },
  ],
  programs: [
    {
      name: "CheckResults",
      input: [results],
      accepts: [],
      emits: ["RESULT_FITS", "NONE_FITS", "SOME_UNCHECKED"],
      implementation: {
        type: "statechart",
        id: checkResultId,
        each: {
          of: "results",
          as: "result",
          atMost: 2,
          until: ["RESULT_FITS"],
          unsure: [],
          none: "NONE_FITS",
          someUnsure: "SOME_UNCHECKED",
        },
      },
    },
  ],
  transitions: [
    lead("Waiting", "SEARCHED", "CheckingResults", { passes: ["results"], starts: "CheckResults" }),
    lead("CheckingResults", "RESULT_FITS", "Found"),
    lead("CheckingResults", "NONE_FITS", "NothingFits"),
    lead("CheckingResults", "SOME_UNCHECKED", "Unclear"),
    stop("CheckingResults", "CheckResults", "Unclear"),
  ],
});

test("a step goes through a list until an entry fits, and no further than it may", async ({
  signIn,
}) => {
  const page = await signIn("list-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Browser steps",
    avatar: { kind: "initial", color: "slate" },
  });
  const checker = await rpc<{ id: string }>(page, "chartAutomations.create", {
    title: "Check a result",
    blueprint: checkResult,
  });
  const { id: automationId } = await rpc<{ id: string }>(page, "chartAutomations.create", {
    title: "Search",
    blueprint: makeSearch(checker.id),
  });
  const input = { results: [{ title: "First" }, { title: "Second" }, { title: "Third" }] };
  const now = page.getByRole("region", { name: "What is happening" });
  const open = async () => {
    const { runId } = await rpc<{ runId: string }>(page, "chartRuns.start", {
      automationId,
      input,
    });
    await page.goto(`/settings/automations/statecharts/${automationId}?view=runs&run=${runId}`);
    await expect(now.getByRole("button", { name: "Check a result, 1 of 2" })).toBeVisible();
    await expect(now.getByText("First")).toBeVisible();
    await now.getByRole("button", { name: "No", exact: true }).click();
    await expect(now.getByRole("button", { name: "Check a result, 2 of 2" })).toBeVisible();
    await expect(now.getByText("Second")).toBeVisible();
  };

  await open();
  await now.getByRole("button", { name: "Yes", exact: true }).click();
  await expect(page.getByText("Done: Found")).toBeVisible();
  await page.getByRole("button", { name: "Show Checking results" }).click();
  const step = page.getByRole("region", { name: "Checking results" });
  await expect(step.getByRole("button", { name: "First Another one" })).toBeVisible();
  await expect(step.getByRole("button", { name: "Second Result fits" })).toBeVisible();

  await open();
  await now.getByRole("button", { name: "No", exact: true }).click();
  await expect(page.getByText("Done: Nothing fits")).toBeVisible();
});

const term = { name: "term", type: "string" };
const readArticle = {
  name: "ReadArticle",
  rootName: "ReadArticleState",
  initial: "Waiting",
  states: [
    makeState("Waiting"),
    makeState("OpeningArticle", [term]),
    makeState("ArticleRead", [{ name: "title", type: "string" }]),
    makeState("NothingShown"),
  ],
  messages: [
    { name: "LOOK_UP", payload: [term] },
    { name: "ARTICLE_SHOWN", payload: [{ name: "title", type: "string" }] },
    { name: "NOTHING_SHOWN", payload: [] },
  ],
  programs: [
    {
      name: "OpenArticle",
      input: [term],
      accepts: [],
      emits: ["ARTICLE_SHOWN", "NOTHING_SHOWN"],
      implementation: {
        type: "browser",
        step: {
          pause: 8,
          commands: [{ run: "goto https://news.example/?q={{term}}" }],
          pages: [
            {
              answer: "ARTICLE_SHOWN",
              when: { says: "{{term}}" },
              reads: { title: { read: "text", of: "h1" } },
            },
            { answer: "NOTHING_SHOWN" },
          ],
        },
      },
    },
  ],
  transitions: [
    lead("Waiting", "LOOK_UP", "OpeningArticle", { passes: ["term"], starts: "OpenArticle" }),
    lead("OpeningArticle", "ARTICLE_SHOWN", "ArticleRead", { passes: ["title"] }),
    lead("OpeningArticle", "NOTHING_SHOWN", "NothingShown"),
    stop("OpeningArticle", "OpenArticle", "NothingShown"),
  ],
};

test("people read in words what a step does in the browser, and change it", async ({ signIn }) => {
  const page = await signIn("browser-step-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Browser steps",
    avatar: { kind: "initial", color: "slate" },
  });
  const { id } = await rpc<{ id: string }>(page, "chartAutomations.create", {
    title: "Read an article",
    blueprint: readArticle,
  });
  await page.goto(`/settings/automations/statecharts/${id}`);
  await page.getByRole("button", { name: "Look into Open article" }).click();
  await expect(page.getByText("At least 8 seconds between two pages of a website.")).toBeVisible();
  const does = page.getByRole("listitem").filter({ hasText: "Opens https://news.example/" });
  await expect(does).toHaveText("Opens https://news.example/?q=term");

  await page.getByRole("button", { name: "Change what it does" }).click();
  await page.getByRole("spinbutton", { name: "Seconds between two pages" }).fill("3");
  await page.getByRole("button", { name: "Add a command" }).click();
  const command = page.getByRole("textbox", { name: "Command 2" });
  const takeOver = page.getByRole("button", { name: "Take over" });
  await command.fill("run-code 1");
  await expect(page.getByText("isn't a command for here")).toBeVisible();
  await expect(takeOver).toBeDisabled();
  await command.fill(`click "getByRole('link', { name: 'Read more' })"`);
  await takeOver.click();
  await expect(page.getByText("At least 3 seconds between two pages of a website.")).toBeVisible();
  await expect(page.getByText("Clicks the link “Read more”")).toBeVisible();

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();
  await page.reload();
  await expect(page.getByText("Clicks the link “Read more”")).toBeVisible();
});
