import { Session } from "@opencode/schema/session";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  type Attempt,
  createReplayTicket,
  getReplayRecordKeys,
  isPassed,
  meetsExpected,
  readAnswerValues,
  getBenchmarkStep,
  getBestColumn,
  getBestSetup,
  getFailurePoint,
  getOwedAttempts,
  getStepPaths,
  summarize,
} from "./Benchmark.ts";
import {
  type StepDefinition,
  type Ticket,
  type WorkflowVersion,
  linearWorkflow,
  occupiedStep,
} from "./Workflow.ts";
import { AutomationId } from "./Automation.ts";

it("creates the recorded step from its inputs when the ticket has already advanced", () => {
  const at = DateTime.makeUnsafe("2026-10-26T12:00:00.000Z");
  const definition: StepDefinition = {
    id: "intake",
    name: "Intake",
    instructions: "",
    fields: [
      { id: "review", label: "Review", type: "text", defaultValue: "Pending" },
      { id: "articles", label: "Articles", type: "records", collectionId: "article-list" },
    ],
    providedInputs: [{ field: { id: "quote", label: "Quote", type: "file" }, isRequired: true }],
    inputs: [],
    subSteps: [],
    automationIds: [],
  };
  const version: WorkflowVersion = {
    id: "version",
    workflowId: "workflow",
    number: 1,
    revision: 0,
    isFrozen: true,
    ...linearWorkflow([definition, { ...definition, id: "review", name: "Review" }]),
  };
  const quote = "00000000-0000-4000-8000-000000000001.pdf";
  const ticket: Ticket = {
    id: "ticket",
    projectId: "project",
    workflowVersionId: version.id,
    title: "Supplier quote",
    description: "",
    status: { type: "open" },
    creatorUserId: null,
    createdAt: at,
    steps: [
      {
        id: "recorded-intake",
        stepDefinitionId: definition.id,
        parentStepId: null,
        status: { type: "completed", at },
        assignee: null,
        values: { quote, review: "Approved", articles: ["record-from-old-run"] },
        confirmedReviewRows: ["old-review"],
      },
      {
        id: "later-review",
        stepDefinitionId: "review",
        parentStepId: null,
        status: { type: "working", at },
        assignee: null,
        values: {},
      },
    ],
  };

  const replay = createReplayTicket(ticket, version, "recorded-intake")!;
  assert.equal(occupiedStep(replay)?.id, "recorded-intake");
  assert.equal(occupiedStep(replay)?.status.type, "working");
  assert.deepEqual(occupiedStep(replay)?.values, { quote, review: "Pending" });
  assert.isUndefined(occupiedStep(replay)?.confirmedReviewRows);
  assert.equal(getReplayRecordKeys(replay, version).get("article-list")?.size, 0);
  assert.lengthOf(replay.steps, 1);
  assert.equal(occupiedStep(ticket)?.id, "later-review");
});

it("replays only the recorded step anew, keeping its siblings and parent as captured", () => {
  const at = DateTime.makeUnsafe("2026-10-26T12:00:00.000Z");
  const reviewStep = (id: string, subSteps: Array<StepDefinition> = []): StepDefinition => ({
    id,
    name: id,
    instructions: "",
    fields: [
      { id: "verdict", label: "Verdict", type: "text", defaultValue: "Pending", isReviewed: true },
      { id: "articles", label: "Articles", type: "records", collectionId: "article-list" },
    ],
    providedInputs: [],
    inputs: [],
    subSteps,
    automationIds: [],
  });
  const version: WorkflowVersion = {
    id: "version",
    workflowId: "workflow",
    number: 1,
    revision: 0,
    isFrozen: true,
    ...linearWorkflow([
      reviewStep("review", [reviewStep("technical"), reviewStep("legal"), reviewStep("editorial")]),
      reviewStep("approval"),
    ]),
  };
  const proposal = {
    id: "proposal",
    fieldKey: "verdict",
    value: "Sound",
    whyYes: "The drawings match the quote.",
    whyNo: "",
    author: "reviewer",
    isDiscarded: false,
    createdAt: at,
  };
  const recordAssociations = { articles: { bolts: ["quote-line-1"] } };
  const ticket: Ticket = {
    id: "ticket",
    projectId: "project",
    workflowVersionId: version.id,
    title: "Supplier quote",
    description: "",
    status: { type: "open" },
    creatorUserId: null,
    createdAt: at,
    steps: [
      {
        id: "parent",
        stepDefinitionId: "review",
        parentStepId: null,
        status: { type: "completed", at },
        assignee: null,
        values: { verdict: "Reviewed" },
        calculation: { rows: {}, items: { bolts: { unit_price: 4 } } },
      },
      // Half filled by a person while the run worked on its neighbour.
      {
        id: "sibling",
        stepDefinitionId: "technical",
        parentStepId: "parent",
        status: { type: "working", at },
        assignee: "reviewer",
        values: { articles: ["bolts"] },
        proposals: [proposal, { ...proposal, id: "link", fieldKey: "articles", value: "washers" }],
        recordAssociations,
      },
      {
        id: "finished",
        stepDefinitionId: "legal",
        parentStepId: "parent",
        status: { type: "completed", at },
        assignee: null,
        values: { verdict: "Cleared" },
      },
      // What the recorded run left on its own step.
      {
        id: "recorded",
        stepDefinitionId: "editorial",
        parentStepId: "parent",
        status: { type: "completed", at },
        assignee: null,
        values: { verdict: "Approved", articles: ["bolts"] },
        proposals: [{ ...proposal, id: "run-proposal" }],
        recordAssociations,
      },
      {
        id: "later",
        stepDefinitionId: "approval",
        parentStepId: null,
        status: { type: "working", at },
        assignee: null,
        values: {},
      },
    ],
  };

  const replay = createReplayTicket(ticket, version, "recorded")!;
  const [parent, sibling, finished] = ticket.steps;
  const step = (id: string) => replay.steps.find((each) => each.id === id);
  assert.deepEqual(
    replay.steps.map(({ id }) => id),
    ["parent", "sibling", "finished", "recorded"],
  );
  assert.deepEqual(step("parent"), { ...parent!, status: { type: "working", at } });
  assert.deepEqual(step("sibling"), sibling);
  assert.deepEqual(step("finished"), finished);
  const recorded = step("recorded");
  assert.equal(recorded?.status.type, "working");
  assert.deepEqual(recorded?.values, { verdict: "Pending" });
  assert.isUndefined(recorded?.proposals);
  assert.isUndefined(recorded?.recordAssociations);
  // The case holds the records the kept steps link and those their proposals would link.
  assert.deepEqual(
    getReplayRecordKeys(replay, version).get("article-list"),
    new Set(["bolts", "washers"]),
  );
  // An attempt rebuilds the replay from the captured one, so a second pass changes nothing.
  assert.deepEqual(createReplayTicket(replay, version, "recorded"), replay);
});

const attemptOf = (
  cost: number,
  checks: ReadonlyArray<boolean>,
  failures: { readonly candidate?: string; readonly grader?: string } = {},
): Attempt => ({
  caseId: "case",
  caseTitle: "Case",
  agentId: "agent",
  model: "model",
  candidate: { model: "model", cost, elapsedMs: cost * 1000, failure: failures.candidate ?? null },
  grader:
    failures.grader === undefined
      ? null
      : { model: "grader", cost: 0, elapsedMs: 0, failure: failures.grader },
  checks: checks.map((isCorrect) => ({ label: "Check", isCorrect, detail: "" })),
});

it("passes an attempt only when it ran and was graded to the end and every check holds", () => {
  assert.isTrue(isPassed(attemptOf(1, [true, true])));
  assert.isFalse(isPassed(attemptOf(1, [true, false])));
  assert.isFalse(isPassed(attemptOf(1, [])));
  assert.isFalse(isPassed(attemptOf(1, [true], { candidate: "Stopped." })));
  assert.isFalse(isPassed(attemptOf(1, [], { grader: "The grader returned invalid verdicts." })));
});

it("summarizes the cases passed and what the middle finished case cost and took", () => {
  assert.deepEqual(summarize([attemptOf(4, [true]), attemptOf(1, [false]), attemptOf(2, [true])]), {
    cases: 3,
    passed: 2,
    checks: 3,
    checksPassed: 2,
    medianCost: 2,
    medianElapsedMs: 2000,
    totalCost: 7,
    totalElapsedMs: 7000,
  });
  assert.deepEqual(summarize([attemptOf(1, [true]), attemptOf(3, [true])]), {
    cases: 2,
    passed: 2,
    checks: 2,
    checksPassed: 2,
    medianCost: 2,
    medianElapsedMs: 2000,
    totalCost: 4,
    totalElapsedMs: 4000,
  });
  assert.deepEqual(summarize([attemptOf(4, [true]), attemptOf(0, [], { candidate: "Stopped." })]), {
    cases: 2,
    passed: 1,
    checks: 1,
    checksPassed: 1,
    medianCost: 4,
    medianElapsedMs: 4000,
    totalCost: 4,
    totalElapsedMs: 4000,
  });
  assert.deepEqual(summarize([attemptOf(0, [], { candidate: "Stopped." })]), {
    cases: 1,
    passed: 0,
    checks: 0,
    checksPassed: 0,
    medianCost: null,
    medianElapsedMs: null,
    totalCost: 0,
    totalElapsedMs: 0,
  });
});

it("ranks columns by cases passed, then checks passed, then the cheapest", () => {
  const column = (name: string, attempts: ReadonlyArray<Attempt>) => ({
    column: name,
    summary: summarize(attempts),
  });
  assert.strictEqual(
    getBestColumn([
      column("cheap", [attemptOf(1, [true, false])]),
      column("right", [attemptOf(5, [true, true])]),
    ]),
    "right",
  );
  assert.strictEqual(
    getBestColumn([
      column("fewer checks", [attemptOf(1, [false, false])]),
      column("more checks", [attemptOf(2, [true, false])]),
    ]),
    "more checks",
  );
  assert.strictEqual(
    getBestColumn([
      column("dear", [attemptOf(3, [true])]),
      column("cheap", [attemptOf(1, [true])]),
    ]),
    "cheap",
  );
  assert.isNull(getBestColumn([column("alone", [attemptOf(1, [true])]), column("none", [])]));
});

it("takes a benchmark's best setup from its ended candidates run that reached the most cases, the newest of those", () => {
  const runOf = (
    startedAt: string,
    attempts: ReadonlyArray<Attempt>,
    mode: "candidates" | "graders" = "candidates",
    status: "running" | "completed" = "completed",
  ) => ({
    mode,
    status,
    startedAt: DateTime.makeUnsafe(startedAt),
    agents: [
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ],
    models: ["model"],
    attempts,
  });
  const of = (agentId: string, caseId: string, checks: ReadonlyArray<boolean>) => ({
    ...attemptOf(1, checks),
    agentId,
    caseId,
  });
  const wide = runOf("2026-12-01T00:00:00Z", [
    of("a", "1", [false]),
    of("b", "1", [true]),
    of("a", "2", [true]),
    of("b", "2", [true]),
  ]);
  const best = getBestSetup([
    // Newer, but cut short after one case.
    runOf("2026-12-03T00:00:00Z", [of("a", "1", [true])]),
    runOf(
      "2026-12-04T00:00:00Z",
      [of("a", "1", [true]), of("a", "2", [true]), of("a", "3", [true])],
      "graders",
    ),
    // Further along, but still going.
    runOf(
      "2026-12-05T00:00:00Z",
      [of("a", "1", [true]), of("a", "2", [true]), of("a", "3", [true])],
      "candidates",
      "running",
    ),
    runOf("2026-11-30T00:00:00Z", [of("a", "1", [true]), of("a", "2", [true])]),
    wide,
  ]);
  assert.strictEqual(best?.run, wide);
  assert.strictEqual(best?.column.candidateId, "b");
  // A run of one column still has a best setup.
  assert.strictEqual(
    getBestSetup([runOf("2026-12-01T00:00:00Z", [of("a", "1", [false])])])?.column.candidateId,
    "a",
  );
  assert.isNull(getBestSetup([runOf("2026-12-01T00:00:00Z", [])]));
});

it("places a benchmark on the step definition its cases run on, whether made for a path or recorded", () => {
  const at = DateTime.makeUnsafe("2026-10-26T12:00:00.000Z");
  const recorded = (workflowId: string, definitionId: string) => ({
    state: {
      workflow: {
        workflow: {
          id: workflowId,
          name: "Workflow",
          creatorUserId: "user",
          editorUserIds: [],
          isArchived: false,
        },
        version: {
          id: "v",
          workflowId,
          number: 1,
          revision: 0,
          isFrozen: true,
          ...linearWorkflow([]),
        },
        project: {
          id: "project",
          workflowId,
          workflowVersionId: "v",
          name: "Project",
          adminUserIds: [],
          defaultAssignees: {},
          slug: null,
          isArchived: false,
        },
        ticket: {
          id: "ticket",
          projectId: "project",
          workflowVersionId: "v",
          title: "Ticket",
          description: "",
          status: { type: "open" },
          creatorUserId: null,
          createdAt: at,
          steps: [
            {
              id: "ticket-step",
              stepDefinitionId: definitionId,
              parentStepId: null,
              status: { type: "working", at },
              assignee: null,
              values: {},
            },
          ],
        } satisfies Ticket,
        stepId: "ticket-step",
        automationId: AutomationId.make("automation"),
      },
    },
  });
  const madeForPath = (workflowId: string, stepId: string) => ({
    stepPath: {
      workflowId,
      stepId,
      automationId: AutomationId.make("automation"),
      phase: 1,
      ending: "completed" as const,
    },
  });
  assert.deepEqual(
    getBenchmarkStep([recorded("workflow", "intake"), madeForPath("workflow", "intake"), {}]),
    {
      workflowId: "workflow",
      stepId: "intake",
    },
  );
  assert.isNull(
    getBenchmarkStep([recorded("workflow", "intake"), madeForPath("workflow", "review")]),
  );
  assert.isNull(getBenchmarkStep([{}]));
});

it("checks text by what it contains, null as empty and other values as equal", () => {
  assert.isTrue(meetsExpected("Acme Tape Supplies Ltd.", "tape supplies"));
  assert.isFalse(meetsExpected("Example Fleece", "Acme"));
  assert.isTrue(meetsExpected("analysis-x-A-002", "A-002"));
  assert.isTrue(meetsExpected(undefined, null));
  assert.isTrue(meetsExpected("", null));
  assert.isFalse(meetsExpected(0, null));
  assert.isTrue(meetsExpected(7, 7));
  assert.isFalse(meetsExpected(2, 7));
});

it("reads the values at a path of the JSON an answer ends with", () => {
  const answer =
    'Done.\n```json\n{"supplier": {"name": null}, "articles": [{"code": "A-001"}, {"code": "A-002"}]}\n```';
  assert.deepStrictEqual(readAnswerValues(answer, "articles.*.code"), ["A-001", "A-002"]);
  assert.deepStrictEqual(readAnswerValues(answer, "supplier.name"), [null]);
  assert.deepStrictEqual(readAnswerValues(answer, "supplier.website"), [undefined]);
  assert.isNull(readAnswerValues("No JSON here.", "articles"));
});

it("owes every candidate, model and case of a run that has no recorded attempt, in run order", () => {
  const recorded = { ...attemptOf(1, [false], { candidate: "Stopped." }), caseId: "b" };
  assert.deepEqual(
    getOwedAttempts({
      agents: [{ id: "agent", name: "Agent" }],
      models: ["model", "other"],
      caseIds: ["a", "b"],
      attempts: [recorded],
    }),
    [
      { candidateId: "agent", model: "model", caseId: "a" },
      { candidateId: "agent", model: "other", caseId: "a" },
      { candidateId: "agent", model: "other", caseId: "b" },
    ],
  );
});

it("ends an automation's run after the phase that completes or blocks the step, or else working after its last, and an agent's phase any of the three ways", () => {
  const automation = (id: string, title: string, agentIds: ReadonlyArray<string>) => ({
    id: AutomationId.make(id),
    title,
    phases: agentIds.map((agentId) => ({ agentId })),
  });
  const automations = [
    automation("review", "Review", ["reader", "checker"]),
    automation("recheck", "Recheck", ["checker"]),
  ];
  const ways = (paths: ReturnType<typeof getStepPaths>) =>
    paths.map(({ automationId, phase, ending }) => `${automationId} ${phase} ${ending}`);
  assert.deepStrictEqual(
    ways(getStepPaths(automations, { automationId: AutomationId.make("review") })),
    [
      "review 1 completed",
      "review 1 blocked",
      "review 2 completed",
      "review 2 blocked",
      "review 2 working",
    ],
  );
  assert.deepStrictEqual(ways(getStepPaths(automations, { agentId: "checker" })), [
    "review 2 completed",
    "review 2 blocked",
    "review 2 working",
    "recheck 1 completed",
    "recheck 1 blocked",
    "recheck 1 working",
  ]);
  assert.deepStrictEqual(getStepPaths(automations, { agentId: "someone else" }), []);
  // A case's title stays within a title's length, however long the automation's is.
  const [long] = getStepPaths([automation("long", "A".repeat(200), ["reader"])], {
    agentId: "reader",
  });
  assert.isAtMost(long!.title.length, 200);
});

it("places a failure in the phase that did not finish, a wrong ending in the last phase, and other checks nowhere", () => {
  const phase = (number: number) => ({
    phase: number,
    agentId: "agent",
    rootSessionId: Session.ID.make(`ses_${number}`),
  });
  const phases = [phase(1), phase(2), phase(3)];
  const unfinished = attemptOf(1, [], { candidate: "Phase 2: stopped." });
  const failed = getFailurePoint({
    ...unfinished,
    candidate: { ...unfinished.candidate, rootSessionId: Session.ID.make("ses_2") },
    phases,
  });
  assert.deepStrictEqual([failed?.at, failed?.phase], ["failed", 2]);
  const skipped = getFailurePoint({
    ...attemptOf(1, [], { candidate: "A phase was skipped." }),
    phases,
  });
  assert.deepStrictEqual([skipped?.at, skipped?.phase], [null, 3]);

  const outcome = attemptOf(1, [true, false]);
  const ended = getFailurePoint({
    ...outcome,
    phases,
    checks: [
      { label: "Record", kind: "recordField", isCorrect: false, detail: "" },
      { label: "Step blocked", kind: "stepStatus", isCorrect: false, detail: "" },
    ],
  });
  assert.deepStrictEqual([ended?.at, ended?.phase, ended?.check?.label], ["ended", 3, "Record"]);

  const records = getFailurePoint({ ...attemptOf(1, [true, false]), phases });
  assert.deepStrictEqual([records?.at, records?.phase], [null, 3]);
  assert.isNull(getFailurePoint({ ...attemptOf(1, [true]), phases }));
});
