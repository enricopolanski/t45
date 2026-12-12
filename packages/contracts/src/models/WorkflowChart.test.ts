import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { type Configuration, start, take, transitionOf } from "./Statechart.ts";
import type { Step, StepDefinition, Ticket } from "./Workflow.ts";
import {
  type StepEventVerb,
  stepEvent,
  ticketConfiguration,
  workflowChart,
} from "./WorkflowChart.ts";

const at = DateTime.makeUnsafe("2026-12-11T12:00:00.000Z");
const definition = (id: string, subSteps: ReadonlyArray<StepDefinition> = []): StepDefinition => ({
  id,
  name: id,
  instructions: "",
  fields: [],
  subSteps,
  inputs: [],
  providedInputs: [],
  automationIds: [],
});
// Ids as anyone may write them: with a slash, or digits only, which objects list first.
const review = definition("review", [definition("legal"), definition("100001")]);
const steps = [definition("draft/1"), review];
const chart = workflowChart(steps);

const send = (configuration: Configuration, type: string) => {
  const transition = transitionOf(chart, configuration, type);
  assert.isDefined(transition, `${type} is handled`);
  return take(chart, configuration, transition!);
};
const sendTo = (configuration: Configuration, verb: StepEventVerb, step: string) =>
  send(configuration, stepEvent(verb, step));
const isHandled = (configuration: Configuration, verb: StepEventVerb, step: string) =>
  transitionOf(chart, configuration, stepEvent(verb, step)) !== undefined;

const stepOf = (
  stepDefinitionId: string,
  status: Step["status"]["type"],
  parentStepId: string | null = null,
): Step => ({
  id: `${stepDefinitionId}-1`,
  stepDefinitionId,
  parentStepId,
  status: status === "blocked" ? { type: status, at, reason: "waiting" } : { type: status, at },
  assignee: null,
  values: {},
});
const ticketOf = (steps: ReadonlyArray<Step>, status: Ticket["status"] = { type: "open" }) =>
  ({
    id: "ticket",
    projectId: "project",
    workflowVersionId: "version",
    title: "A document",
    description: "",
    status,
    creatorUserId: null,
    steps,
    createdAt: at,
  }) satisfies Ticket;
const sameStates = (left: Configuration, right: Configuration) =>
  assert.deepEqual(left.toSorted(), right.toSorted());

describe("a workflow's chart", () => {
  it("starts in the first step, entering it before what it starts", () => {
    const started = start(chart);
    sameStates(started.configuration, ["open/0/self/working"]);
    assert.deepEqual(started.actions, [{ type: "enter", step: "draft/1" }]);
    assert.deepEqual(started.invocations, [{ type: "startEntryAutomations", step: "draft/1" }]);
  });

  it("enters a step with its sub-steps, parents first and in order, and starts their automations after", () => {
    const entered = sendTo(start(chart).configuration, "complete", "draft/1");
    sameStates(entered.configuration, [
      "open/1/self/working",
      "open/1/0/active/self/working",
      "open/1/1/active/self/working",
    ]);
    assert.deepEqual(entered.actions, [
      { type: "complete", step: "draft/1" },
      { type: "enter", step: "review" },
      { type: "enter", step: "legal" },
      { type: "enter", step: "100001" },
    ]);
    assert.deepEqual(entered.invocations, [
      { type: "startEntryAutomations", step: "review" },
      { type: "startEntryAutomations", step: "legal" },
      { type: "startEntryAutomations", step: "100001" },
    ]);
  });

  it("completes a sub-step on its own, and the last step finishes the ticket", () => {
    const inReview = sendTo(start(chart).configuration, "complete", "draft/1").configuration;
    const legalDone = sendTo(inReview, "complete", "legal");
    sameStates(legalDone.configuration, [
      "open/1/self/working",
      "open/1/0/completed",
      "open/1/1/active/self/working",
    ]);
    assert.deepEqual(legalDone.actions, [{ type: "complete", step: "legal" }]);
    assert.isFalse(isHandled(legalDone.configuration, "complete", "legal"));
    const done = sendTo(legalDone.configuration, "complete", "review");
    sameStates(done.configuration, ["done"]);
    assert.deepEqual(done.actions, [{ type: "complete", step: "review" }, { type: "finish" }]);
  });

  it("blocks a working step, and only a blocked one unblocks", () => {
    const working = start(chart).configuration;
    assert.isFalse(isHandled(working, "unblock", "draft/1"));
    const blocked = sendTo(working, "block", "draft/1");
    sameStates(blocked.configuration, ["open/0/self/blocked"]);
    assert.deepEqual(blocked.actions, [{ type: "block", step: "draft/1" }]);
    for (const verb of ["complete", "block"] as const)
      assert.isFalse(isHandled(blocked.configuration, verb, "draft/1"), verb);
    const unblocked = sendTo(blocked.configuration, "unblock", "draft/1");
    sameStates(unblocked.configuration, working);
    assert.deepEqual(unblocked.invocations, []);
  });

  it("continues a run's automation while its step works, and otherwise only reports its end", () => {
    const working = start(chart).configuration;
    assert.deepEqual(sendTo(working, "ended", "draft/1").actions, [
      { type: "continueAutomation", step: "draft/1" },
    ]);
    const blocked = sendTo(working, "block", "draft/1").configuration;
    const inReview = sendTo(working, "complete", "draft/1").configuration;
    for (const [configuration, step] of [
      [blocked, "draft/1"],
      [inReview, "draft/1"],
      [["done"], "review"],
      [["cancelled"], "draft/1"],
    ] as const)
      assert.deepEqual(sendTo(configuration, "ended", step).actions, [
        { type: "reportRunEnd", step },
      ]);
  });

  it("cancels an open ticket from any step, and never a closed one", () => {
    const inReview = sendTo(start(chart).configuration, "complete", "draft/1").configuration;
    const cancelled = send(inReview, "cancel");
    sameStates(cancelled.configuration, ["cancelled"]);
    assert.deepEqual(cancelled.actions, [{ type: "cancel" }]);
    for (const closed of [["done"], ["cancelled"]])
      assert.isUndefined(transitionOf(chart, closed, "cancel"));
  });
});

describe("a ticket's place in its chart", () => {
  it("is read from its status and its steps' statuses", () => {
    sameStates(ticketConfiguration(steps, ticketOf([stepOf("draft/1", "working")])), [
      "open/0/self/working",
    ]);
    sameStates(ticketConfiguration(steps, ticketOf([stepOf("draft/1", "blocked")])), [
      "open/0/self/blocked",
    ]);
    sameStates(
      ticketConfiguration(
        steps,
        ticketOf([
          stepOf("draft/1", "completed"),
          stepOf("review", "working"),
          stepOf("legal", "completed", "review-1"),
          stepOf("100001", "blocked", "review-1"),
        ]),
      ),
      ["open/1/self/working", "open/1/0/completed", "open/1/1/active/self/blocked"],
    );
    // A cancelled ticket's steps keep their statuses; the ticket is out of them.
    sameStates(
      ticketConfiguration(steps, ticketOf([stepOf("draft/1", "working")], { type: "cancelled" })),
      ["cancelled"],
    );
    sameStates(ticketConfiguration(steps, ticketOf([], { type: "done" })), ["done"]);
  });
});
