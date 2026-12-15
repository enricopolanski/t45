import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  type AnyMachineSnapshot,
  type AnyStateMachine,
  createActor,
  initialTransition,
  transition,
} from "xstate";

import { AutomationId } from "./Automation.ts";
import { automationProgram, AutomationRunInput } from "./AutomationProgram.ts";
import { Chart, type ChartProblem, compile, type ProgramRef, type Selector } from "./Chart.ts";
import {
  checkProtocolValue,
  findBrokenCallers,
  findChartProblems,
  type Program,
  type ProgramProtocol,
} from "./Program.ts";

const decodeChart = Schema.decodeUnknownSync(Chart);
const encodeRunInput = Schema.encodeSync(Schema.toCodecJson(AutomationRunInput));

describe("a plain chart checked for publication", () => {
  const takesNothing: ProgramProtocol = { events: {}, emits: {} };
  /** A review's first version takes a document and REVISE; its second, the head, a title alone. */
  const firstReview: ProgramProtocol = {
    input: { type: "object", properties: { document: { type: "string" } }, required: ["document"] },
    events: { REVISE: { type: "null" } },
    emits: {},
  };
  const headReview: ProgramProtocol = {
    input: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
    events: {},
    emits: {},
  };
  const catalog: ReadonlyArray<{
    readonly program: Program;
    readonly protocols: ReadonlyArray<ProgramProtocol>;
  }> = [
    {
      program: { id: "review", kind: "chart", name: "Review", headVersion: 2, isArchived: false },
      protocols: [firstReview, headReview],
    },
    {
      program: {
        id: "triage",
        kind: "automation",
        name: "Triage",
        headVersion: 1,
        isArchived: false,
      },
      protocols: [takesNothing],
    },
    {
      program: { id: "sorter", kind: "agent", name: "Sorter", headVersion: 1, isArchived: false },
      protocols: [takesNothing],
    },
    {
      program: {
        id: "intake",
        kind: "workflow",
        name: "Intake",
        headVersion: 1,
        isArchived: false,
      },
      protocols: [takesNothing],
    },
    {
      program: {
        id: "approval",
        kind: "task",
        name: "Approval",
        headVersion: 1,
        isArchived: false,
      },
      protocols: [takesNothing],
    },
    {
      program: { id: "old", kind: "chart", name: "Old", headVersion: 1, isArchived: true },
      protocols: [takesNothing],
    },
  ];
  const findChildProgram = (ref: ProgramRef) => {
    const entry = catalog.find(({ program }) => program.id === ref.program);
    const protocol = entry?.protocols[(ref.version ?? entry.program.headVersion) - 1];
    return entry === undefined || protocol === undefined
      ? null
      : { program: entry.program, protocol };
  };
  /** Starts a program in one slot and sends it REVISE when nudged there. */
  const makeRevisingChart = (program: ProgramRef, input?: Selector) =>
    decodeChart({
      initial: "a",
      states: {
        a: {
          invoke: [
            { id: "child", program, ...(input === undefined ? {} : { input }), onError: {} },
          ],
          on: { NUDGE: { actions: [{ type: "send", to: "child", event: "REVISE" }] } },
        },
      },
    });
  const makeChart = (program: ProgramRef, input?: Selector) =>
    decodeChart({
      initial: "a",
      states: {
        a: {
          invoke: [
            { id: "child", program, ...(input === undefined ? {} : { input }), onError: {} },
          ],
        },
      },
    });
  const describeProblems = (problems: ReadonlyArray<ChartProblem>) =>
    problems.map(({ path, problem }) => `${path}: ${problem}`);
  const listProblems = (chart: Chart) =>
    describeProblems(findChartProblems(chart, takesNothing, findChildProgram));
  const titled = { value: { title: "Draft" } };
  const withDocument = { value: { document: "Draft" } };
  const describeInputMisfit = (failure: string) =>
    `a: slot child starts its program with an input it doesn't take: SchemaError(${failure})`;
  const missingTitle = describeInputMisfit('Missing key\n  at ["title"]');
  const notAnObject = describeInputMisfit("Expected object");
  const revisesHead = "a: sends REVISE to slot child, whose program doesn't take it";

  it("starts charts, automations and people's tasks of the catalog", () => {
    assert.deepStrictEqual(listProblems(makeChart({ program: "review", version: 2 }, titled)), []);
    assert.deepStrictEqual(listProblems(makeChart({ program: "triage" })), []);
    assert.deepStrictEqual(listProblems(makeChart({ program: "approval" })), []);
  });

  it("refuses what a chart can't start, saying where it runs instead", () => {
    assert.deepStrictEqual(
      [makeChart({ program: "sorter" }), makeChart({ program: "intake" })].flatMap(listProblems),
      [
        "a: slot child starts the agent sorter, which a chart can't start: start an automation that runs it instead",
        "a: slot child starts the workflow intake, which a chart can't start: its executions are tickets, which start in a project",
      ],
    );
  });

  it("refuses programs that don't exist, are archived, or lack the pinned version", () => {
    assert.deepStrictEqual(
      [
        makeChart({ program: "ghost" }),
        makeChart({ program: "old" }),
        makeChart({ program: "review", version: 3 }),
      ].flatMap(listProblems),
      [
        "a: slot child starts ghost, which doesn't exist or is archived",
        "a: slot child starts old, which doesn't exist or is archived",
        "a: slot child starts review version 3, which doesn't exist or is archived",
      ],
    );
  });

  it("leaves only a child whose program isn't known yet unchecked", () => {
    const chart = decodeChart({
      initial: "a",
      states: {
        a: {
          invoke: [
            { id: "child", program: { program: "review" }, onError: {} },
            { id: "missing", program: { program: "ghost" }, onError: {} },
          ],
          on: { GO: { target: "nowhere" } },
        },
      },
    });
    const unknownTarget = "a: target nowhere does not exist";
    const missing = "a: slot missing starts ghost, which doesn't exist or is archived";
    assert.deepStrictEqual(
      describeProblems(
        findChartProblems(chart, takesNothing, (ref) =>
          ref.program === "review" ? undefined : findChildProgram(ref),
        ),
      ),
      [unknownTarget, missing],
    );
    assert.deepStrictEqual(listProblems(chart), [unknownTarget, notAnObject, missing]);
  });

  it("refuses protocol schemas outside T45's dialect, by where they are", () => {
    assert.deepStrictEqual(
      findChartProblems(
        makeChart({ program: "triage" }),
        { events: { NOTE: { type: "string", maxLenght: 5 } }, emits: {} },
        findChildProgram,
      ),
      [{ path: "protocol.events.NOTE", problem: "maxLenght is not a keyword T45 applies" }],
    );
  });

  it("refuses sends and literal inputs the version its child starts doesn't take, pinned or head", () => {
    assert.deepStrictEqual(
      listProblems(makeRevisingChart({ program: "review", version: 1 }, withDocument)),
      [],
    );
    assert.deepStrictEqual(listProblems(makeRevisingChart({ program: "review" }, withDocument)), [
      missingTitle,
      revisesHead,
    ]);
    // An object of literals is a literal too; an input read from the execution is checked only as
    // the child starts.
    assert.deepStrictEqual(
      listProblems(
        makeRevisingChart({ program: "review" }, { object: { document: { value: "Draft" } } }),
      ),
      [missingTitle, revisesHead],
    );
    assert.deepStrictEqual(
      listProblems(
        makeRevisingChart({ program: "review" }, { object: { title: { read: "data" } } }),
      ),
      [revisesHead],
    );
  });

  it("names each chart head a new protocol breaks, of those that start it at its head", () => {
    const makeHead = (id: string, chart: Chart) => ({
      program: {
        id,
        kind: "chart" as const,
        name: `Flow ${id}`,
        headVersion: 1,
        isArchived: false,
      },
      chart,
    });
    const heads = [
      makeHead("revising", makeRevisingChart({ program: "review" }, withDocument)),
      makeHead("pinned", makeRevisingChart({ program: "review", version: 1 }, withDocument)),
      makeHead("reading", makeChart({ program: "review" }, { read: "data", path: ["document"] })),
      // Starting it with no input hands it null, which the head's input doesn't take.
      makeHead("bare", makeChart({ program: "review" })),
    ];
    assert.deepStrictEqual(describeProblems(findBrokenCallers("review", headReview, heads)), [
      `Flow revising (revising) at ${missingTitle}`,
      `Flow revising (revising) at ${revisesHead}`,
      `Flow bare (bare) at ${notAnObject}`,
    ]);
    assert.deepStrictEqual(describeProblems(findBrokenCallers("review", firstReview, heads)), [
      `Flow bare (bare) at ${notAnObject}`,
    ]);
    assert.deepStrictEqual(findBrokenCallers("triage", headReview, heads), []);
  });
});

type Step = readonly [AnyMachineSnapshot, ReadonlyArray<{ type: string; params?: unknown }>];
/** One turn, from the snapshot saved and restored as the runtime keeps it between turns. */
const step = (
  machine: AnyStateMachine,
  snapshot: AnyMachineSnapshot,
  event: { type: string } & Record<string, unknown>,
) =>
  transition(
    machine,
    createActor(machine, {
      snapshot: JSON.parse(JSON.stringify(machine.getPersistedSnapshot(snapshot))),
    }).getSnapshot(),
    event,
  ) as Step;

describe("one reviewer, whether a person, a chart or an automation reviews", () => {
  // The automation's protocol is the reviewer's: the task and the chart declare its input and
  // output, so a caller finds the verdict at the same path whoever reviews.
  const automation = automationProgram(
    {
      title: "Review",
      prompt: "Review the text.",
      agentId: "agent-reviewer",
      resultSchema: {
        type: "object",
        properties: { verdict: { type: "string", enum: ["approve", "reject"] } },
        required: ["verdict"],
        additionalProperties: false,
      },
    },
    () => 1,
  );
  const reviewer = automation.protocol;
  const automationMachine = compile(automation.implementation.chart);
  const runInput = encodeRunInput({
    title: "Review",
    trigger: {
      type: "program",
      automationId: AutomationId.make("reviewer"),
      executionId: "caller-1",
    },
    text: "Draft",
    request: null,
  });
  /** The chart's own way to decide: whoever steers it sends the verdict. */
  const reviewerMachine = compile(
    decodeChart({
      initial: "reviewing",
      states: {
        reviewing: {
          on: {
            VERDICT: {
              target: "decided",
              actions: [
                { type: "assign", path: ["verdict"], value: { read: "event", path: ["payload"] } },
              ],
            },
          },
        },
        decided: { type: "final" },
      },
      output: {
        object: {
          answer: { value: null },
          report: { value: null },
          result: { object: { verdict: { read: "data", path: ["verdict"] } } },
          skipped: { value: null },
        },
      },
    }),
  );
  /** Asks the reviewer about its text and goes on by the verdict alone, which it keeps. */
  const verdict = { read: "event", path: ["output", "result", "verdict"] } as const;
  const keepVerdict = { type: "assign", path: ["verdict"], value: verdict } as const;
  const caller = decodeChart({
    initial: "reviewing",
    states: {
      reviewing: {
        invoke: [
          {
            id: "reviewer",
            program: { program: "reviewer" },
            input: { object: { text: { read: "input", path: ["text"] } } },
            onDone: [
              {
                guard: { equals: [verdict, { value: "approve" }] },
                target: "approved",
                actions: [keepVerdict],
              },
              { target: "rejected", actions: [keepVerdict] },
            ],
            onError: { target: "failed" },
          },
        ],
      },
      approved: { type: "final" },
      rejected: { type: "final" },
      failed: { type: "final" },
    },
  });
  const callerMachine = compile(caller);

  const outputOf = ([snapshot]: Step): Schema.Json => {
    assert.strictEqual(snapshot.status, "done");
    return JSON.parse(snapshot.output as string);
  };
  /** What each one ends with for a decision, as the runtime ends it. */
  const endsOf = (decision: "approve" | "reject") => ({
    // Its assignee writes the output, which completing the task checks against the protocol.
    task: { answer: "Reads well.", report: null, result: { verdict: decision }, skipped: null },
    chart: outputOf(
      step(reviewerMachine, initialTransition(reviewerMachine, { text: "Draft" })[0], {
        type: "VERDICT",
        payload: decision,
      }),
    ),
    // Its phase's agent answers and returns the result the automation's schema asks for.
    automation: outputOf(
      step(automationMachine, initialTransition(automationMachine, runInput)[0], {
        type: "xstate.done.actor.phase1",
        output: { answer: "Reads well.", report: null, result: { verdict: decision } },
      }),
    ),
  });
  /** The caller's turn on the reviewer's end: where it goes, what it keeps and what it does. */
  const callerTurn = (reviewed: Schema.Json) => {
    const [next, actions] = step(
      callerMachine,
      initialTransition(callerMachine, { text: "Draft" })[0],
      {
        type: "xstate.done.actor.reviewer",
        output: reviewed,
      },
    );
    return {
      value: next.value,
      data: JSON.parse(next.context.data),
      actions: actions.map((action) => action.type),
    };
  };

  it("hands each the same input, and each ends with an output the reviewer's protocol takes", () => {
    const [, actions] = initialTransition(callerMachine, { text: "Draft" }) as Step;
    const started = actions.find((action) => action.type === "xstate.spawnChild");
    assert.isDefined(started);
    const handed = JSON.parse((started.params as { input: string }).input);
    assert.deepStrictEqual(handed, { text: "Draft" });
    assert.isTrue(Result.isSuccess(checkProtocolValue(reviewer.input, handed)));
    for (const decision of ["approve", "reject"] as const)
      for (const [kind, reviewed] of Object.entries(endsOf(decision)))
        assert.isTrue(
          Result.isSuccess(checkProtocolValue(reviewer.output, reviewed)),
          `${kind} ${decision}`,
        );
  });

  it("moves its caller the same way on each one's end", () => {
    for (const [decision, state] of [
      ["approve", "approved"],
      ["reject", "rejected"],
    ] as const) {
      const { task, chart, automation } = endsOf(decision);
      const afterTask = callerTurn(task);
      assert.strictEqual(afterTask.value, state);
      assert.deepStrictEqual(afterTask.data.data, { verdict: decision });
      assert.deepStrictEqual(callerTurn(chart), afterTask);
      assert.deepStrictEqual(callerTurn(automation), afterTask);
    }
  });

  it("is a program its caller may start, as a task, a chart or an automation", () => {
    for (const kind of ["task", "chart", "automation"] as const) {
      const program: Program = {
        id: "reviewer",
        kind,
        name: "Reviewer",
        headVersion: 1,
        isArchived: false,
      };
      assert.deepStrictEqual(
        findChartProblems(caller, { events: {}, emits: {} }, (ref) =>
          ref.program === "reviewer" ? { program, protocol: reviewer } : null,
        ),
        [],
      );
    }
  });
});
