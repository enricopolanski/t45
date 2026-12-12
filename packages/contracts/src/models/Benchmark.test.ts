import { Session } from "@opencode/schema/session";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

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
  getFlowResults,
  getOwedAttempts,
  summarize,
} from "./Benchmark.ts";
import {
  type StepDefinition,
  type Ticket,
  type WorkflowVersion,
  occupiedStep,
} from "./Workflow.ts";
import { AutomationId } from "./Automation.ts";
import { StepFlow } from "./StepFlow.ts";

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
    steps: [definition, { ...definition, id: "review", name: "Review" }],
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

it("replays the recorded review visit with completed and blocked regions intact", () => {
  const at = DateTime.makeUnsafe("2026-10-26T12:00:00.000Z");
  const view = (id: string, subSteps: StepDefinition[] = []): StepDefinition => ({
    id,
    name: id,
    instructions: "",
    inputs: [],
    providedInputs: [],
    automationIds: [],
    subSteps,
    fields: [{ id: "verdict", type: "text", label: "Verdict" }],
  });
  const version: WorkflowVersion = {
    id: "version",
    workflowId: "workflow",
    number: 1,
    revision: 0,
    isFrozen: true,
    steps: [view("review", [view("technical"), view("editorial"), view("legal-check")])],
  };
  const working = { type: "working", at } as const;
  const blocked = { type: "blocked", reason: "Waiting for a signature", at } as const;
  const visit = (id: string, stepDefinitionId: string, parentStepId: string | null = "parent") => ({
    id,
    stepDefinitionId,
    parentStepId,
    assignee: null,
    status: { type: "completed", at } as const,
    values: { verdict: id },
    programCalls: { followup: `live-${id}` },
  });
  const ticket: Ticket = {
    id: "ticket",
    projectId: "project",
    workflowVersionId: version.id,
    title: "Review",
    description: "",
    creatorUserId: null,
    createdAt: at,
    status: { type: "done" },
    steps: [
      visit("parent", "review", null),
      visit("passed", "technical"),
      visit("approver", "legal-check"),
      visit("recorded", "editorial"),
      visit("revised", "editorial"),
    ],
  };
  const replay = createReplayTicket(ticket, version, "recorded", {
    execution: "recorded position",
    stepCount: 4,
    active: { parent: working, approver: blocked, recorded: working },
  })!;
  assert.deepEqual(
    replay.steps.map((step) => step.id),
    ["parent", "passed", "approver", "recorded"],
  );
  assert.deepEqual(replay.steps[1]!.values, ticket.steps[1]!.values);
  assert.deepEqual(replay.steps[1]!.status, ticket.steps[1]!.status);
  assert.isTrue(replay.steps.every((step) => step.programCalls === undefined));
  assert.equal(ticket.steps[1]!.programCalls?.["followup"], "live-passed");
  assert.deepEqual(replay.steps[2]!.status, blocked);
  assert.deepEqual(replay.steps[3]!.status, working);
  assert.deepEqual(replay.steps[3]!.values, {});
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

it("places a benchmark on the step definition its cases run on, whether drawn from a path or recorded", () => {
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
        version: { id: "v", workflowId, number: 1, revision: 0, isFrozen: true, steps: [] },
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
  const drawn = (workflowId: string, stepId: string) => ({
    flowPath: {
      workflowId,
      stepId,
      nodeIds: ["start"] as const,
      edgeIds: [],
      ending: { _tag: "end", nodeId: "end" } as const,
    },
  });
  assert.deepEqual(
    getBenchmarkStep([recorded("workflow", "intake"), drawn("workflow", "intake"), {}]),
    {
      workflowId: "workflow",
      stepId: "intake",
    },
  );
  assert.isNull(getBenchmarkStep([recorded("workflow", "intake"), drawn("workflow", "review")]));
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

const decodeFlow = Schema.decodeUnknownSync(StepFlow);

it("counts each attempt at every node and arrow of its case's path, costs only where they were spent", () => {
  const flow = decodeFlow({
    nodes: [
      { _tag: "start", id: "node-start", title: "Start" },
      { _tag: "box", id: "node-read", title: "Read", automationId: "automation", phase: 2 },
      { _tag: "decision", id: "node-ready", question: "Ready?" },
      { _tag: "stop", id: "node-wait", title: "Wait" },
      { _tag: "end", id: "node-done", title: "Done" },
    ],
    edges: [
      { id: "to-read", from: "node-start", to: "node-read" },
      { id: "to-ready", from: "node-read", to: "node-ready" },
      { id: "to-wait", from: "node-ready", to: "node-wait", label: "No" },
      { id: "to-done", from: "node-ready", to: "node-done", label: "Yes" },
    ],
  });
  const flowPath = (stepId: string, ending: string) => ({
    workflowId: "workflow",
    stepId,
    nodeIds: ["node-start", "node-read", "node-ready", `node-${ending}`] as const,
    edgeIds: ["to-read", "to-ready", ending === "wait" ? "to-wait" : "to-done"],
    ending: {
      _tag: ending === "wait" ? ("stop" as const) : ("end" as const),
      nodeId: `node-${ending}`,
    },
  });
  const cases = [
    { id: "stops", flowPath: flowPath("step", "wait") },
    { id: "ends", flowPath: flowPath("step", "done") },
    { id: "elsewhere", flowPath: flowPath("other-step", "done") },
  ];
  const phase = (number: number, cost: number) => ({
    phase: number,
    agentId: "agent",
    rootSessionId: Session.ID.make(`ses_${number}`),
    cost,
    elapsedMs: cost * 1000,
  });
  const automationId = AutomationId.make("automation");
  const attempts = [
    {
      ...attemptOf(3, [true]),
      caseId: "stops",
      automationId,
      // Its second phase ran twice; the box it owns costs both runs.
      phases: [phase(1, 1), phase(2, 2), phase(2, 3)],
    },
    // Its second phase never ran, so the box it owns has no cost or time from it.
    { ...attemptOf(5, [false]), caseId: "ends", automationId, phases: [phase(1, 5)] },
    { ...attemptOf(9, [false]), caseId: "elsewhere" },
  ] satisfies ReadonlyArray<Attempt>;
  const { nodes, edges } = getFlowResults(
    flow,
    { workflowId: "workflow", stepId: "step" },
    cases,
    attempts,
  );
  const read = (spot: ReturnType<typeof nodes.get>) =>
    spot === undefined ? undefined : [spot.attempts.length, spot.passed, spot.medianCost];
  // The start, decisions and arrows spend nothing of their own; the ending shows the whole attempt.
  assert.deepStrictEqual(read(nodes.get("node-start")), [2, 1, null]);
  assert.deepStrictEqual(read(nodes.get("node-read")), [2, 1, 5]);
  assert.deepStrictEqual(read(nodes.get("node-wait")), [1, 1, 3]);
  assert.deepStrictEqual(read(nodes.get("node-done")), [1, 0, 5]);
  assert.deepStrictEqual(read(edges.get("to-wait")), [1, 1, null]);
  assert.deepStrictEqual(read(edges.get("to-ready")), [2, 1, null]);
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
