import { assert, describe, it } from "@effect/vitest";
import { type AnyMachineSnapshot, createActor, initialTransition, transition } from "xstate";

import { AutomationId } from "./Automation.ts";
import { type Chart, compile, findProblems } from "./Chart.ts";
import {
  applyWorkflowEdits,
  definitionProblem,
  linearWorkflow,
  stepsOf,
  type WorkflowDefinition,
  type WorkflowEdit,
} from "./Workflow.ts";
import {
  setStepCondition,
  setStepEvents,
  setSubStepOrder,
  stepBehavior,
  stepEvents,
  stepRef,
  targetableSteps,
} from "./WorkflowChart.ts";
import {
  FIELDS,
  runSlotOf,
  START_RUN,
  ticketStateOf,
  WORKFLOW_EFFECTS,
  workflowProgram,
} from "./WorkflowProgram.ts";

const host = { effects: WORKFLOW_EFFECTS };
const addStep = (stepId: string, index: number, parentStepId: string | null = null) =>
  ({ type: "add_step", stepId, parentStepId, index, name: stepId }) satisfies WorkflowEdit;
const edited = (definition: WorkflowDefinition, ...edits: ReadonlyArray<WorkflowEdit>) => {
  const next = applyWorkflowEdits(definition, edits, []);
  assert.isNotNull(next);
  return next!;
};

/** The definition with its chart changed by each of these in turn. */
const charted = (
  definition: WorkflowDefinition,
  ...changes: ReadonlyArray<(chart: Chart) => Chart | null>
) => ({
  ...definition,
  chart: changes.reduce((chart, change) => change(chart)!, definition.chart),
});
type On = Parameters<typeof setStepEvents>[2];
const events = (stepId: string, on: On) => (chart: Chart) => setStepEvents(chart, stepId, on);

/**
 * A document is drafted, then reviewed by three people at once, the lawyer only when it needs one,
 * then approved. A reviewer or the approver sends it back to drafting, saying why.
 */
const revision = charted(
  edited(
    linearWorkflow([]),
    addStep("drafting", 0),
    addStep("reviewing", 1),
    addStep("approving", 2),
    addStep("technical", 0, "reviewing"),
    addStep("editorial", 1, "reviewing"),
    addStep("lawyer", 2, "reviewing"),
    {
      type: "set_events",
      events: {
        SUBMITTED: { label: "Submit", isCompletion: true },
        REJECTED: { label: "Reject", isReasonRequired: true },
      },
    },
  ),
  events("drafting", { SUBMITTED: { target: "#reviewing" } }),
  events("reviewing", { REJECTED: { target: "#drafting" } }),
  events("approving", { REJECTED: { target: "#drafting" } }),
  (chart) =>
    setStepCondition(chart, "lawyer", {
      equals: [{ read: "data", path: ["fields", "drafting", "needsLegal"] }, { value: true }],
    }),
);

type Turn = readonly [AnyMachineSnapshot, ReadonlyArray<{ type: string; params?: unknown }>];
/** Runs a workflow's program as the runtime does, saving and restoring between events. */
const open = (definition: WorkflowDefinition) => {
  const { chart } = workflowProgram(definition).implementation;
  assert.deepStrictEqual(findProblems(chart, host), []);
  const machine = compile(chart, host);
  let last = initialTransition(machine, { title: "Contract" }) as Turn;
  const took = () =>
    last[1].flatMap(({ type, params }) =>
      (WORKFLOW_EFFECTS as ReadonlyArray<string>).includes(type)
        ? [[type, params as Record<string, unknown> | null] as const]
        : [],
    );
  return {
    value: () => last[0].value,
    entered: () => took().flatMap(([name, params]) => (name === "enter" ? [params!["step"]] : [])),
    effect: (name: string) => took().find(([each]) => each === name)?.[1] ?? null,
    stopped: () => last[1].filter(({ type }) => type === "xstate.stopChild").length,
    /** Whether the ticket took the event. */
    send: (type: string, payload: unknown) => {
      const restored = createActor(machine, {
        snapshot: JSON.parse(JSON.stringify(machine.getPersistedSnapshot(last[0]))),
      }).getSnapshot() as AnyMachineSnapshot;
      const event = type.startsWith("xstate.") ? { type, output: payload } : { type, payload };
      if (!restored.can(event as never)) return false;
      last = transition(machine, restored, event as never) as Turn;
      return true;
    },
  };
};
const from = (step: string, reason: string | null = null) => ({ step, keep: null, reason });
const draft = (needsLegal: boolean) => ({ step: "drafting", values: { needsLegal } });

describe("a workflow authored as a chart", () => {
  it("reads as the steps its states show, in order", () => {
    assert.isNull(definitionProblem(revision));
    assert.deepStrictEqual(
      stepsOf(revision).map(({ id, subSteps }) => [id, subSteps.map((step) => step.id)]),
      [
        ["drafting", []],
        ["reviewing", ["technical", "editorial", "lawyer"]],
        ["approving", []],
      ],
    );
  });

  it("offers a step its own events and those of the step it sits in", () => {
    const of = (id: string) => stepEvents(revision, id).map(({ event }) => event);
    assert.deepStrictEqual(of("drafting"), ["SUBMITTED"]);
    assert.deepStrictEqual(of("technical"), ["REJECTED"]);
    assert.deepStrictEqual(of("approving"), ["REJECTED"]);
  });

  it("skips the review a document doesn't need, and waits for the ones it does", () => {
    const short = open(revision);
    short.send(FIELDS, draft(false));
    // A step completed by its own event isn't completed by DONE.
    assert.isFalse(short.send("DONE", from("drafting")));
    assert.isTrue(short.send("SUBMITTED", from("drafting")));
    assert.deepStrictEqual(short.entered(), ["reviewing", "technical", "editorial"]);
    short.send("DONE", from("technical"));
    assert.isFalse(short.send("DONE", from("reviewing")));
    short.send("DONE", from("editorial"));
    assert.isTrue(short.send("DONE", from("reviewing")));
    assert.deepStrictEqual(short.entered(), ["approving"]);

    const long = open(revision);
    long.send(FIELDS, draft(true));
    long.send("SUBMITTED", from("drafting"));
    assert.deepStrictEqual(long.entered(), ["reviewing", "technical", "editorial", "lawyer"]);
    long.send("DONE", from("technical"));
    long.send("DONE", from("editorial"));
    assert.isFalse(long.send("DONE", from("reviewing")));
    long.send("DONE", from("lawyer"));
    assert.isTrue(long.send("DONE", from("reviewing")));
  });

  it("sends a rejected document back to a new draft, ending every review with the reason", () => {
    const ticket = open(revision);
    ticket.send(FIELDS, draft(true));
    ticket.send("SUBMITTED", from("drafting"));
    ticket.send("DONE", from("technical"));
    assert.isFalse(ticket.send("REJECTED", from("technical", "Already done")));
    assert.isTrue(ticket.send("REJECTED", from("lawyer", "Missing signature")));
    assert.deepStrictEqual(ticket.effect("leave"), {
      step: "lawyer",
      event: "REJECTED",
      reason: "Missing signature",
      left: ["reviewing", "technical", "editorial", "lawyer"],
      isFinishing: false,
    });
    assert.deepStrictEqual(ticket.entered(), ["drafting"]);
    // The second time round it goes all the way.
    ticket.send(FIELDS, draft(false));
    ticket.send("SUBMITTED", from("drafting"));
    ticket.send("DONE", from("technical"));
    ticket.send("DONE", from("editorial"));
    ticket.send("DONE", from("reviewing"));
    assert.isTrue(ticket.send("REJECTED", from("approving", "Wrong date")));
    assert.deepStrictEqual(ticket.entered(), ["drafting"]);
    ticket.send("SUBMITTED", from("drafting"));
    ticket.send("DONE", from("technical"));
    ticket.send("DONE", from("editorial"));
    ticket.send("DONE", from("reviewing"));
    ticket.send("DONE", from("approving"));
    assert.strictEqual(ticket.effect("complete")?.["isFinishing"], true);
    assert.strictEqual(ticket.value(), "closing");
  });

  it("runs sub-steps one after another, and parallel ones before another", () => {
    // Technical and editorial at once, then legal.
    const mixed = charted(
      edited(
        linearWorkflow([]),
        addStep("reviewing", 0),
        addStep("experts", 0, "reviewing"),
        addStep("lawyer", 1, "reviewing"),
        addStep("technical", 0, "experts"),
        addStep("editorial", 1, "experts"),
      ),
      (chart) => setSubStepOrder(chart, "reviewing", true),
    );
    assert.isNull(definitionProblem(mixed));
    const ticket = open(mixed);
    assert.deepStrictEqual(ticket.entered(), ["reviewing", "experts", "technical", "editorial"]);
    ticket.send("DONE", from("technical"));
    assert.isFalse(ticket.send("DONE", from("experts")));
    ticket.send("DONE", from("editorial"));
    assert.isTrue(ticket.send("DONE", from("experts")));
    assert.deepStrictEqual(ticket.entered(), ["lawyer"]);
    assert.isFalse(ticket.send("DONE", from("reviewing")));
    ticket.send("DONE", from("lawyer"));
    assert.isTrue(ticket.send("DONE", from("reviewing")));
  });

  it("resumes the reviews where they were through a history state", () => {
    const { chart } = revision;
    const resuming = edited(revision, {
      type: "set_chart",
      chart: {
        ...chart,
        states: {
          ...chart.states,
          drafting: {
            view: "drafting",
            on: { SUBMITTED: { target: "#reviewing.last" } },
          },
          reviewing: {
            ...chart.states["reviewing"]!,
            states: {
              ...chart.states["reviewing"]!.states,
              last: { type: "history", default: "#reviewing" },
            },
          },
        },
      },
    });
    assert.isNull(definitionProblem(resuming));
    const ticket = open(resuming);
    ticket.send("SUBMITTED", from("drafting"));
    assert.deepStrictEqual(ticket.entered(), ["reviewing", "technical", "editorial"]);
    ticket.send("DONE", from("technical"));
    ticket.send("REJECTED", from("editorial", "Typos"));
    ticket.send("SUBMITTED", from("drafting"));
    assert.deepStrictEqual(ticket.entered(), ["reviewing", "editorial"]);
  });

  it("refuses a chart its tickets couldn't run", () => {
    const problemOf = (...edits: ReadonlyArray<WorkflowEdit>) =>
      definitionProblem(edited(revision, ...edits));
    const leading = (stepId: string, target: string): WorkflowEdit => ({
      type: "set_chart",
      chart: setStepEvents(revision.chart, stepId, { REJECTED: { target } })!,
    });
    // A review runs beside the others, so it can't lead to one, nor can a step lead into itself.
    assert.include(problemOf(leading("technical", "#reviewing.editorial")), "can't follow it");
    assert.include(problemOf(leading("reviewing", "#reviewing.editorial")), "can't follow it");
    assert.include(problemOf(leading("drafting", "#elsewhere")), "does not exist");
    assert.include(problemOf({ type: "set_events", events: {} }), "doesn't name the event");
    assert.include(
      problemOf({ type: "set_chart", chart: linearWorkflow([]).chart }),
      "at least one state",
    );
    assert.deepStrictEqual(targetableSteps(revision.chart, "technical"), [
      "drafting",
      "reviewing",
      "technical",
      "approving",
    ]);
  });

  it("keeps what events name as steps change, and drops what leads to a step that left", () => {
    const { chart } = revision;
    assert.strictEqual(stepRef(chart, "lawyer"), "#reviewing.lawyer");
    const always = charted(revision, (chart) => setStepCondition(chart, "lawyer", null));
    assert.strictEqual(stepRef(always.chart, "lawyer"), "#reviewing.lawyer");
    assert.isNull(stepBehavior(always.chart, "lawyer").when);
    const moved = edited(
      revision,
      { type: "move_step", stepId: "approving", index: 1 },
      { type: "remove_step", stepId: "lawyer" },
    );
    assert.deepStrictEqual(stepBehavior(moved.chart, "approving").on, {
      REJECTED: { target: "#drafting" },
    });
    const redirected = edited(
      charted(revision, events("approving", { REJECTED: { target: "#reviewing" } })),
      { type: "remove_step", stepId: "reviewing" },
    );
    assert.deepStrictEqual(stepBehavior(redirected.chart, "approving").on, {});
    assert.isNull(definitionProblem(moved));
  });

  it("finds where an open ticket stands from its latest visits", () => {
    const ticket = open(revision);
    ticket.send(FIELDS, draft(false));
    ticket.send("SUBMITTED", from("drafting"));
    ticket.send("DONE", from("technical"));
    const visit = (stepDefinitionId: string, type: "working" | "completed") => ({
      stepDefinitionId,
      status: { type },
    });
    assert.deepStrictEqual(
      ticketStateOf(revision, {
        status: { type: "open" },
        steps: [
          visit("drafting", "completed"),
          visit("reviewing", "completed"),
          visit("technical", "completed"),
          visit("drafting", "completed"),
          visit("reviewing", "working"),
          visit("technical", "completed"),
          visit("editorial", "working"),
        ],
      }),
      ticket.value(),
    );
  });
});

describe("the automations that follow a step's entry automations", () => {
  const ids = ["extract", "compare", "summarize"].map((id) => AutomationId.make(id));
  const [extract, compare, summarize] = ids as [AutomationId, AutomationId, AutomationId];
  const trigger = (
    automationId: AutomationId,
    trigger: "step_entry" | "entry_automations_finished",
  ) => ({ type: "set_automation_trigger", stepId: "intake", automationId, trigger }) as const;
  const definition = edited(
    linearWorkflow([]),
    addStep("intake", 0),
    addStep("closing-up", 1),
    ...ids.map((automationId): WorkflowEdit => ({
      type: "attach_automation",
      stepId: "intake",
      automationId,
    })),
    trigger(extract, "step_entry"),
    trigger(compare, "step_entry"),
    trigger(summarize, "entry_automations_finished"),
  );
  const slot = (automation: string) => runSlotOf(stepsOf(definition), "intake", automation, false)!;
  const started = () => {
    const ticket = open(definition);
    for (const automation of [extract, compare])
      ticket.send(START_RUN, { step: "intake", automation, isMention: false });
    return ticket;
  };
  const stop = (automation: string) => ({ step: "intake", automation });

  it("start once the last one ends well or is stopped", () => {
    const ticket = started();
    ticket.send(`xstate.done.actor.${slot(extract)}`, { answer: null });
    assert.isNull(ticket.effect("startFollowUps"));
    ticket.send(`xstate.done.actor.${slot(compare)}`, { answer: null });
    assert.deepStrictEqual(ticket.effect("startFollowUps"), {
      step: "intake",
      slot: slot(compare),
    });

    const stopped = started();
    stopped.send(`xstate.done.actor.${slot(extract)}`, { answer: null });
    stopped.send("STOP_RUN", stop(compare));
    assert.deepStrictEqual(stopped.effect("startFollowUps"), { step: "intake", slot: null });
    // Stopping one that no longer runs starts nothing again.
    stopped.send("STOP_RUN", stop(compare));
    assert.isNull(stopped.effect("startFollowUps"));
  });

  it("wait while one failed, until it runs again and ends well", () => {
    const ticket = started();
    ticket.send(`xstate.error.actor.${slot(extract)}`, null);
    ticket.send(`xstate.done.actor.${slot(compare)}`, { answer: null });
    assert.isNull(ticket.effect("startFollowUps"));
    ticket.send(START_RUN, { step: "intake", automation: extract, isMention: false });
    ticket.send(`xstate.done.actor.${slot(extract)}`, { answer: null });
    assert.isNotNull(ticket.effect("startFollowUps"));
  });

  it("don't start once the step is blocked or done", () => {
    const ticket = started();
    ticket.send("BLOCK", { step: "intake", reason: "Waiting" });
    assert.isNull(ticket.effect("startFollowUps"));
    ticket.send(`xstate.done.actor.${slot(extract)}`, { answer: null });
    assert.isNull(ticket.effect("startFollowUps"));
  });
});
