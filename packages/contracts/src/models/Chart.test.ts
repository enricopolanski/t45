import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { createActor, initialTransition, transition, type AnyMachineSnapshot } from "xstate";

import { Chart, compile, findProblems, routesUncertainty, SEND_ACTION } from "./Chart.ts";
import automationMidPhase from "./checkpoints/automation-mid-phase.json" with { type: "json" };
import chartOpenInvokes from "./checkpoints/chart-open-invokes.json" with { type: "json" };
import chartParallelMidway from "./checkpoints/chart-parallel-midway.json" with { type: "json" };
import workflowBlockedStep from "./checkpoints/workflow-blocked-step.json" with { type: "json" };
import workflowMidStep from "./checkpoints/workflow-mid-step.json" with { type: "json" };
import { WORKFLOW_EFFECTS } from "./WorkflowProgram.ts";

const decodeChart = Schema.decodeUnknownSync(Chart);

const reviewer = (
  program: Chart["states"][string]["invoke"],
  on: Chart["states"][string]["on"],
) => ({
  initial: "pending",
  states: {
    pending: { invoke: program, on },
    accepted: { type: "final" as const },
  },
});
/** A reminder reaches a reviewer only while its review is pending: the state that runs it handles the event. */
const review = (aspect: string) =>
  reviewer(
    [
      {
        id: aspect,
        program: { program: aspect },
        input: {
          object: { aspect: { value: aspect }, document: { read: "data", path: ["document"] } },
        },
        onDone: [
          {
            guard: { equals: [{ read: "event", path: ["output", "accepted"] }, { value: true }] },
            target: "accepted",
          },
          {
            target: "#Drafting",
            actions: [
              {
                type: "assign",
                path: ["reasons"],
                value: { read: "event", path: ["output", "reasons"] },
              },
            ],
          },
        ],
        onError: {
          target: "#Drafting",
          actions: [{ type: "assign", path: ["reasons"], value: { value: `${aspect} failed` } }],
        },
      },
    ],
    { NUDGE: { actions: [{ type: "send", to: aspect, event: "REMINDER" }] } },
  );

/** The design's document revision: drafting with history, parallel reviews joined, approval with a deadline. */
const documentRevision = decodeChart({
  initial: "Drafting",
  data: { document: "", revision: 0, reasons: null },
  entry: [
    { type: "spawn", id: "monitor", program: { program: "monitor", version: 1 }, onError: {} },
  ],
  states: {
    Drafting: {
      initial: "Writing",
      states: {
        Writing: {
          on: {
            DOCUMENT_UPDATED: {
              actions: [
                {
                  type: "assign",
                  path: ["document"],
                  value: { read: "event", path: ["payload", "document"] },
                },
                {
                  type: "assign",
                  path: ["revision"],
                  value: { add: { value: 1 }, to: { read: "data", path: ["revision"] } },
                },
              ],
            },
            DRAFT_WRITTEN: { target: "Ready" },
          },
        },
        Ready: {},
        last: { type: "history", history: "deep", default: "Writing" },
      },
      on: {
        SUBMITTED: {
          guard: { not: { equals: [{ read: "data", path: ["document"] }, { value: "" }] } },
          target: "#Reviewing",
          actions: [
            {
              type: "emit",
              event: "REVIEW_STARTED",
              payload: { read: "data", path: ["revision"] },
            },
          ],
        },
      },
    },
    Reviewing: {
      type: "parallel",
      states: { technical: review("technical"), editorial: review("editorial") },
      onDone: { target: "Approving" },
      on: {
        DOCUMENT_UPDATED: {
          target: "#Drafting",
          actions: [
            {
              type: "assign",
              path: ["document"],
              value: { read: "event", path: ["payload", "document"] },
            },
          ],
        },
      },
    },
    Approving: {
      after: { "86400000": { actions: [{ type: "emit", event: "APPROVAL_OVERDUE" }] } },
      on: {
        APPROVED: { target: "Approved" },
        REJECTED: {
          target: "#Drafting.last",
          actions: [
            {
              type: "assign",
              path: ["reasons"],
              value: { read: "event", path: ["payload", "reasons"] },
            },
          ],
        },
      },
    },
    Approved: { type: "final" },
  },
  output: {
    object: {
      document: { read: "data", path: ["document"] },
      revision: { read: "data", path: ["revision"] },
    },
  },
});

type Step = readonly [AnyMachineSnapshot, ReadonlyArray<{ type: string; params?: unknown }>];
const kinds = ([, actions]: Step) =>
  actions.map((action) => {
    const params = action.params as {
      id?: string;
      event?: { type: string };
      sendId?: string;
      to?: string;
    };
    return action.type === "xstate.emit"
      ? `emit ${params.event?.type}`
      : action.type === SEND_ACTION
        ? `send ${params.to} ${params.event?.type}`
        : action.type === "xstate.cancel"
          ? "cancel"
          : action.type === "xstate.raise"
            ? `timer ${params.event?.type}`
            : `${action.type.replace("xstate.", "")} ${params.id ?? ""}`.trim();
  });
const data = (snapshot: AnyMachineSnapshot) => JSON.parse(snapshot.context.data).data;
/** Saved and restored as the runtime does between turns: as JSON, never started. */
const reload = (machine: ReturnType<typeof compile>, snapshot: AnyMachineSnapshot) =>
  createActor(machine, {
    snapshot: JSON.parse(JSON.stringify(machine.getPersistedSnapshot(snapshot))),
  }).getSnapshot() as AnyMachineSnapshot;

describe("a chart compiled to XState's own actor actions", () => {
  const machine = compile(documentRevision);
  const start = () => initialTransition(machine, null) as Step;
  const step = (snapshot: AnyMachineSnapshot, event: { type: string } & Record<string, unknown>) =>
    transition(machine, reload(machine, snapshot), event) as Step;

  it("starts the children its states invoke and its root spawns, with JSON inputs", () => {
    const started = start();
    assert.deepStrictEqual(kinds(started), ["spawnChild monitor"]);
    const drafted = step(started[0], { type: "DOCUMENT_UPDATED", payload: { document: "v1" } });
    const submitted = step(drafted[0], { type: "SUBMITTED" });
    assert.deepStrictEqual(kinds(submitted), [
      "emit REVIEW_STARTED",
      "spawnChild technical",
      "spawnChild editorial",
    ]);
    const input = (submitted[1][1]!.params as { input: string }).input;
    assert.deepStrictEqual(JSON.parse(input), { aspect: "technical", document: "v1" });
  });

  it("refuses a submission its guard rejects, and leaves the state untouched", () => {
    const [started] = start();
    const refused = step(started, { type: "SUBMITTED" });
    assert.deepStrictEqual(refused[0].value, { Drafting: "Writing" });
    assert.deepStrictEqual(kinds(refused), []);
  });

  it("joins the parallel reviews, then arms the approval deadline", () => {
    let [snapshot] = step(
      step(start()[0], { type: "DOCUMENT_UPDATED", payload: { document: "v1" } })[0],
      { type: "SUBMITTED" },
    );
    [snapshot] = step(snapshot, {
      type: "xstate.done.actor.technical",
      output: { accepted: true },
    });
    assert.deepStrictEqual(snapshot.value, {
      Reviewing: { technical: "accepted", editorial: "pending" },
    });
    const joined = step(snapshot, {
      type: "xstate.done.actor.editorial",
      output: { accepted: true },
    });
    assert.strictEqual(joined[0].value, "Approving");
    // Leaving the state that invoked a child releases it, even when it has just ended by itself.
    assert.deepStrictEqual(kinds(joined), [
      "stopChild editorial",
      "timer xstate.after.86400000.root.Approving",
    ]);
  });

  it("stops the running reviews when a new revision makes them obsolete", () => {
    const [submitted] = step(
      step(start()[0], { type: "DOCUMENT_UPDATED", payload: { document: "v1" } })[0],
      { type: "SUBMITTED" },
    );
    const revised = step(submitted, { type: "DOCUMENT_UPDATED", payload: { document: "v2" } });
    assert.deepStrictEqual(revised[0].value, { Drafting: "Writing" });
    assert.deepStrictEqual(kinds(revised), ["stopChild editorial", "stopChild technical"]);
    assert.strictEqual(data(revised[0]).document, "v2");
  });

  it("returns a rejection to where drafting was left, through deep history", () => {
    let [snapshot] = step(start()[0], { type: "DOCUMENT_UPDATED", payload: { document: "v1" } });
    [snapshot] = step(snapshot, { type: "DRAFT_WRITTEN" });
    [snapshot] = step(snapshot, { type: "SUBMITTED" });
    [snapshot] = step(snapshot, {
      type: "xstate.done.actor.technical",
      output: { accepted: true },
    });
    [snapshot] = step(snapshot, {
      type: "xstate.done.actor.editorial",
      output: { accepted: true },
    });
    const rejected = step(snapshot, { type: "REJECTED", payload: { reasons: "too long" } });
    assert.deepStrictEqual(rejected[0].value, { Drafting: "Ready" });
    assert.deepStrictEqual(kinds(rejected), ["cancel"]);
    assert.strictEqual(data(rejected[0]).reasons, "too long");
  });

  it("sends only to a child that runs, and a reviewer's verdict alone decides the branch", () => {
    let [snapshot] = step(
      step(start()[0], { type: "DOCUMENT_UPDATED", payload: { document: "v1" } })[0],
      { type: "SUBMITTED" },
    );
    assert.deepStrictEqual(kinds(step(snapshot, { type: "NUDGE" })), [
      "send technical REMINDER",
      "send editorial REMINDER",
    ]);
    const declined = step(snapshot, {
      type: "xstate.done.actor.editorial",
      output: { accepted: false, reasons: "unclear" },
    });
    assert.deepStrictEqual(declined[0].value, { Drafting: "Writing" });
    assert.deepStrictEqual(kinds(declined), ["stopChild editorial", "stopChild technical"]);
    [snapshot] = declined;
    assert.strictEqual(data(snapshot).reasons, "unclear");
  });

  it("ends with its output and stops what it spawned", () => {
    let [snapshot] = step(
      step(start()[0], { type: "DOCUMENT_UPDATED", payload: { document: "v1" } })[0],
      { type: "SUBMITTED" },
    );
    [snapshot] = step(snapshot, {
      type: "xstate.done.actor.technical",
      output: { accepted: true },
    });
    [snapshot] = step(snapshot, {
      type: "xstate.done.actor.editorial",
      output: { accepted: true },
    });
    const approved = step(snapshot, { type: "APPROVED" });
    assert.strictEqual(approved[0].status, "done");
    assert.deepStrictEqual(JSON.parse(approved[0].output), { document: "v1", revision: 1 });
    assert.deepStrictEqual(kinds(approved), ["cancel", "stopChild monitor"]);
  });

  it("returns the same snapshot for an event no active state handles", () => {
    const restored = reload(machine, start()[0]);
    const [next, actions] = transition(machine, restored, { type: "APPROVED" });
    assert.strictEqual(next, restored);
    assert.strictEqual(actions.length, 0);
  });

  it("keeps public data intact through a save, whatever keys it holds", () => {
    const value = {
      id: "doc",
      sessionId: 42,
      send: false,
      ref: "sample",
      nested: [{ xstate$$type: 1, id: "monitor" }],
    };
    const [started] = start();
    const [updated] = step(started, { type: "DOCUMENT_UPDATED", payload: { document: value } });
    assert.deepStrictEqual(data(reload(machine, updated)).document, value);
  });

  it("restores a snapshot saved by an earlier compilation of the same chart", () => {
    const [snapshot] = step(start()[0], { type: "DOCUMENT_UPDATED", payload: { document: "v1" } });
    const persisted = JSON.parse(JSON.stringify(machine.getPersistedSnapshot(snapshot)));
    const recompiled = compile(documentRevision);
    const restored = createActor(recompiled, { snapshot: persisted }).getSnapshot();
    assert.deepStrictEqual(transition(recompiled, restored, { type: "DRAFT_WRITTEN" })[0].value, {
      Drafting: "Ready",
    });
  });
});

describe("host effects and guards", () => {
  const chart = decodeChart({
    initial: "open",
    states: {
      open: {
        on: {
          SET: {
            actions: [
              { type: "assign", path: ["count"], value: { read: "event", path: ["payload"] } },
              { type: "effect", name: "record", params: { read: "data", path: ["count"] } },
            ],
          },
          CLOSE: { guard: { named: "isEnough", params: 3 }, target: "closed" },
        },
      },
      closed: { type: "final" },
    },
  });
  const machine = compile(chart, {
    effects: ["record"],
    guards: {
      isEnough: ({ chart: { data } }, params) => (data as { count?: number }).count === params,
    },
  });

  it("lists effects in order, with parameters computed after the assignments before them", () => {
    const [, actions] = transition(machine, initialTransition(machine, null)[0], {
      type: "SET",
      payload: 3,
    });
    assert.deepStrictEqual(
      actions.map((action): readonly [string, unknown] => [action.type, action.params]),
      [["record", 3]],
    );
  });

  it("evaluates a named guard on the chart's data", () => {
    const [opened] = initialTransition(machine, null);
    assert.strictEqual(transition(machine, opened, { type: "CLOSE" })[0].value, "open");
    const [set] = transition(machine, opened, { type: "SET", payload: 3 });
    assert.strictEqual(transition(machine, set, { type: "CLOSE" })[0].status, "done");
  });
});

describe("data that keeps absent, null and the wrong type apart", () => {
  const machine = compile(
    decodeChart({
      initial: "open",
      data: { stored: null, text: "a" },
      states: {
        open: {
          on: {
            HAS_STORED: { guard: { exists: { read: "data", path: ["stored"] } }, target: "seen" },
            HAS_MISSING: { guard: { exists: { read: "data", path: ["missing"] } }, target: "seen" },
            COUNT: {
              actions: [
                {
                  type: "assign",
                  path: ["count"],
                  value: { add: { value: 1 }, to: { read: "data", path: ["count"] } },
                },
              ],
            },
            COLLECT: {
              actions: [
                {
                  type: "assign",
                  path: ["list"],
                  value: {
                    append: { read: "event", path: ["payload"] },
                    to: { read: "data", path: ["list"] },
                  },
                },
              ],
            },
            APPEND_TO_TEXT: {
              actions: [
                {
                  type: "assign",
                  path: ["text"],
                  value: { append: { value: 1 }, to: { read: "data", path: ["text"] } },
                },
              ],
            },
            APPEND_TO_NULL: {
              actions: [
                {
                  type: "assign",
                  path: ["stored"],
                  value: { append: { value: 1 }, to: { read: "data", path: ["stored"] } },
                },
              ],
            },
            ADD_TO_TEXT: {
              actions: [
                {
                  type: "assign",
                  path: ["text"],
                  value: { add: { value: 1 }, to: { read: "data", path: ["text"] } },
                },
              ],
            },
          },
        },
        seen: { type: "final" },
      },
    }),
  );
  const [opened] = initialTransition(machine, null);

  it("finds a stored null, and nothing where the data has no value", () => {
    assert.strictEqual(transition(machine, opened, { type: "HAS_STORED" })[0].status, "done");
    assert.deepStrictEqual(transition(machine, opened, { type: "HAS_MISSING" })[0].value, "open");
  });

  it("starts a list or a count where there is none yet", () => {
    const [counted] = transition(machine, opened, { type: "COUNT" });
    const [collected] = transition(machine, counted, { type: "COLLECT", payload: "x" });
    assert.deepStrictEqual(data(collected), { stored: null, text: "a", count: 1, list: ["x"] });
  });

  it("refuses a turn that appends to or adds to a value of another type", () => {
    assert.throws(
      () => transition(machine, opened, { type: "APPEND_TO_TEXT" }),
      /append adds to a list/u,
    );
    assert.throws(
      () => transition(machine, opened, { type: "APPEND_TO_NULL" }),
      /append adds to a list/u,
    );
    assert.throws(() => transition(machine, opened, { type: "ADD_TO_TEXT" }), /add adds numbers/u);
  });
});

describe("a child whose outcome is uncertain", () => {
  const chart = decodeChart({
    initial: "working",
    states: {
      working: {
        invoke: [
          {
            id: "worker",
            program: { program: "worker" },
            onUncertain: {
              guard: { equals: [{ read: "input", path: ["isRetryable"] }, { value: true }] },
              target: "retrying",
            },
            onError: { target: "failed" },
          },
        ],
      },
      retrying: {},
      failed: {},
    },
  });
  const machine = compile(chart);
  const failed = (reason: string) => ({
    type: "xstate.error.actor.worker",
    error: { reason, message: "The worker was lost." },
  });

  it("goes where the chart routes uncertainty, before its failure handlers", () => {
    const [retryable] = initialTransition(machine, { isRetryable: true });
    assert.strictEqual(transition(machine, retryable, failed("uncertain"))[0].value, "retrying");
    assert.strictEqual(transition(machine, retryable, failed("failed"))[0].value, "failed");
    const [notRetryable] = initialTransition(machine, { isRetryable: false });
    assert.strictEqual(transition(machine, notRetryable, failed("uncertain"))[0].value, "failed");
  });

  it("tells the runtime which slots route uncertainty themselves", () => {
    assert.isTrue(routesUncertainty(chart, "worker"));
    assert.isFalse(routesUncertainty(documentRevision, "technical"));
  });
});

describe("a chart's problems, found before it can run", () => {
  const problemsOf = (input: unknown, host = {}) =>
    findProblems(decodeChart(input), host).map(({ path, problem }) => `${path}: ${problem}`);

  it("names unknown targets, missing initial states and history defaults", () => {
    assert.deepStrictEqual(
      problemsOf({
        initial: "a",
        states: {
          a: { on: { GO: { target: "nowhere" } } },
          b: { initial: "x", states: { y: {} } },
          c: { states: { h: { type: "history" } }, initial: "h" },
        },
      }),
      [
        "a: target nowhere does not exist",
        "b: initial state x does not exist",
        "c.h: a history state needs a default target",
      ],
    );
  });

  it("ends an execution failed only from a top-level final state", () => {
    const failure = { value: "Gave up." };
    assert.deepStrictEqual(
      problemsOf({
        initial: "a",
        states: {
          a: { failure, states: { done: { type: "final", failure } }, initial: "done" },
          gaveUp: { type: "final", failure },
        },
      }),
      [
        "a: only a top-level final state ends the execution failed",
        "a.done: only a top-level final state ends the execution failed",
      ],
    );
  });

  it("refuses sends to slots that are never started or not running where the send happens", () => {
    assert.deepStrictEqual(
      problemsOf({
        initial: "a",
        on: { POKE: { actions: [{ type: "send", to: "worker", event: "PING" }] } },
        states: {
          a: {
            invoke: [{ id: "worker", program: { program: "worker" }, onError: {} }],
            on: { PING: { actions: [{ type: "send", to: "worker", event: "PING" }] } },
          },
          b: { on: { PING: { actions: [{ type: "send", to: "ghost", event: "PING" }] } } },
        },
      }),
      [
        "(root): slot worker is not running where this action happens",
        "b: slot ghost is never started",
      ],
    );
  });

  it("refuses handlers for the events of a slot no state starts, wherever the slot runs", () => {
    assert.deepStrictEqual(
      problemsOf({
        initial: "waiting",
        entry: [{ type: "spawn", id: "monitor", program: { program: "m" }, onError: {} }],
        // The root hears the slot its own spawn fills and one a nested state invokes.
        on: {
          "monitor.ALERT": { actions: [] },
          "reviewer2.NOTE": { actions: [] },
          "ghost.PING": { actions: [] },
        },
        states: {
          waiting: {
            initial: "asking",
            states: {
              asking: { invoke: [{ id: "reviewer2", program: { program: "r" }, onError: {} }] },
            },
            // The slot was renamed to reviewer2; this handler would never hear the verdict.
            on: { "reviewer.verdict": { target: "approved" } },
          },
          approved: { type: "final" },
        },
      }),
      [
        "(root): handles ghost.PING, but no state starts slot ghost",
        "waiting: handles reviewer.verdict, but no state starts slot reviewer",
      ],
    );
  });

  it("names guards and effects the host does not provide, and slots used twice", () => {
    assert.deepStrictEqual(
      problemsOf({
        initial: "a",
        states: {
          a: {
            invoke: [{ id: "x", program: { program: "r" }, onError: {} }],
            on: {
              GO: { guard: { named: "isReady" }, actions: [{ type: "effect", name: "visit" }] },
            },
          },
          b: { invoke: [{ id: "x", program: { program: "r" }, onError: {} }] },
        },
      }),
      [
        "b: slot x is used twice",
        "a: guard isReady is unknown here",
        "a: effect visit is unknown here",
      ],
    );
  });

  it("refuses a failure handler that could leave a child's failure untaken", () => {
    const guarded = {
      guard: { equals: [{ read: "event", path: ["error", "reason"] }, { value: "failed" }] },
      target: "b",
    };
    assert.deepStrictEqual(
      problemsOf({
        initial: "a",
        entry: [{ type: "spawn", id: "monitor", program: { program: "m" }, onError: [] }],
        states: {
          a: { invoke: [{ id: "worker", program: { program: "w" }, onError: [guarded] }] },
          b: {},
        },
      }),
      [
        "(root): slot monitor needs an onError whose last transition has no guard",
        "a: slot worker needs an onError whose last transition has no guard",
      ],
    );
  });

  it("refuses done transitions that complete each other again before any event", () => {
    // The audit's chart: each state's completion resumes the other's history, which ends at once.
    const resumesTheOther = (key: string, other: string) => ({
      initial: `${key}1`,
      states: {
        [`${key}1`]: { on: { GO: { target: `${key}2` } } },
        [`${key}2`]: { type: "final" },
        h: { type: "history", default: `${key}1` },
      },
      onDone: { target: `#${other}.h` },
    });
    const cycle = {
      initial: "A",
      states: { A: resumesTheOther("A", "B"), B: resumesTheOther("B", "A") },
    };
    const loop =
      "its done transition enters states that complete again at once, round to it: a completion cycle";
    assert.deepStrictEqual(problemsOf(cycle), [`A: ${loop}`, `B: ${loop}`]);
    const machine = compile(decodeChart(cycle));
    const [inB] = transition(machine, initialTransition(machine, null)[0], { type: "GO" });
    assert.throws(() => transition(machine, inB, { type: "GO" }), /Infinite loop/u);
    assert.deepStrictEqual(findProblems(documentRevision), []);
  });

  it("refuses a turn whose eventless transitions never settle", () => {
    const machine = compile(
      decodeChart({
        initial: "a",
        states: {
          a: { on: { LOOP: { target: "b" } } },
          b: { always: { target: "c" } },
          c: { always: { target: "b" } },
        },
      }),
    );
    assert.throws(
      () => transition(machine, initialTransition(machine, null)[0], { type: "LOOP" }),
      /Infinite loop/u,
    );
  });
});

describe("snapshots saved by earlier code", () => {
  const effects = new Set<string>(WORKFLOW_EFFECTS);
  it.each([
    { name: "a chart with open invocations", checkpoint: chartOpenInvokes },
    { name: "a chart mid-way through parallel reviews", checkpoint: chartParallelMidway },
    { name: "an automation mid-phase", checkpoint: automationMidPhase },
    { name: "a ticket mid-step with its calculation running", checkpoint: workflowMidStep },
    { name: "a ticket blocked on its step", checkpoint: workflowBlockedStep },
  ])("restores $name and takes its next event as before", ({ checkpoint }) => {
    const machine = compile(
      decodeChart(checkpoint.chart),
      checkpoint.kind === "workflow" ? { effects: WORKFLOW_EFFECTS } : {},
    );
    const restored = createActor(machine, {
      snapshot: checkpoint.snapshot as never,
    }).getSnapshot() as AnyMachineSnapshot;
    assert.isTrue(restored.can(checkpoint.event));
    const [next, actions] = transition(machine, restored, checkpoint.event);
    assert.deepStrictEqual(
      {
        status: next.status,
        value: next.value,
        actions: actions.map(({ type, params }) =>
          effects.has(type) ? { type, params } : { type },
        ),
        ...(next.status === "done" ? { output: JSON.parse(next.output) } : {}),
      },
      checkpoint.next,
    );
  });
});
