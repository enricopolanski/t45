import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import {
  advanceTicket,
  callsFor,
  applyTicketEvent,
  chartProblem,
  defaultChart,
  type TicketEvent,
} from "./WorkflowChart.ts";
import {
  type StepDefinition,
  type Ticket,
  type WorkflowVersion,
  putTicketStep,
  isLive,
} from "./Workflow.ts";
import type { WorkflowChart } from "./WorkflowDefinition.ts";

const at = DateTime.makeUnsafe("2026-12-11T12:00:00.000Z");
const view = (id: string, subSteps: ReadonlyArray<StepDefinition> = []): StepDefinition => ({
  id,
  name: id,
  instructions: "",
  fields: [],
  subSteps,
  inputs: [],
  providedInputs: [],
  automationIds: [],
});
const views = [
  view("draft/1"),
  view("review", [view("technical"), view("editorial"), view("100001")]),
  view("approval"),
];
const revision: WorkflowChart = {
  initial: "draft/1",
  states: [
    {
      viewId: "draft/1",
      transitions: [
        { on: { message: "RESUME" }, target: "review", history: true },
        { on: "complete", target: "review" },
      ],
    },
    {
      viewId: "review",
      regions: [["technical", "editorial"], ["100001"]],
      transitions: [
        { on: { message: "REJECTED" }, target: "draft/1" },
        { on: "joined", target: "approval" },
      ],
    },
    { viewId: "technical", transitions: [{ on: "complete", target: "editorial" }] },
    { viewId: "editorial", transitions: [{ on: "complete", target: null }] },
    { viewId: "100001", transitions: [{ on: "complete", target: null }] },
    {
      viewId: "approval",
      transitions: [
        { on: { message: "DECIDED" }, guard: { property: "accepted", equals: true }, target: null },
        { on: { message: "DECIDED" }, target: "draft/1" },
      ],
    },
  ],
};

const start = (chart?: WorkflowChart) => {
  const version: WorkflowVersion = {
    id: "version",
    workflowId: "workflow",
    number: 1,
    revision: 0,
    isFrozen: true,
    steps: views,
    ...(chart ? { chart } : {}),
  };
  let ticket: Ticket = {
    id: "ticket",
    projectId: "project",
    workflowVersionId: version.id,
    title: "Document",
    description: "",
    status: { type: "open" },
    creatorUserId: null,
    steps: [],
    createdAt: at,
  };
  let snapshot: string | null = null;
  let exits = new Map<string, "leave" | "block">();
  const visit = (id: string) => ticket.steps.findLast((step) => step.stepDefinitionId === id)!;
  const send = (input: TicketEvent) => {
    const next = advanceTicket(version, ticket, snapshot, input);
    if (!next || next.refusal) return false;
    snapshot = next.snapshot;
    exits = next.exits;
    ticket = applyTicketEvent(ticket, input, next, at);
    for (const entry of next.entered)
      ticket = putTicketStep(ticket, {
        id: "visit-" + ticket.steps.length,
        stepDefinitionId: entry.viewId,
        assignee: null,
        values: {},
        status: entry.blockedReason
          ? { type: "blocked", reason: entry.blockedReason, at }
          : { type: "working", at },
        parentStepId: views.some(({ id }) => id === entry.viewId) ? null : visit("review").id,
      });
    return true;
  };
  send({ verb: "start" });
  return {
    visit,
    version,
    send,
    read: () => ticket,
    exits: () => [...exits],
    active: () => ticket.steps.filter(isLive).map((step) => step.stepDefinitionId),
    complete: (id: string) => send({ verb: "complete", step: visit(id) }),
    message: (id: string, type: string, data: Record<string, boolean> = {}) =>
      send({ verb: "message", step: visit(id), message: { type, data } }),
  };
};

describe("ticket executions", () => {
  it("delivers a spawned reply to parallel subscribers in one turn and hides it elsewhere", () => {
    const actor = start({
      ...revision,
      states: [
        {
          ...revision.states[0],
          programs: [{ slot: "editor", programId: "check", isSpawned: true }],
        },
        ...revision.states.slice(1).map((state) => {
          if (state.viewId !== "technical" && state.viewId !== "100001") return state;
          return {
            ...state,
            transitions: [
              ...state.transitions,
              { on: { slot: "editor", emitted: "accepted" }, target: null },
            ],
          };
        }),
      ],
    });
    const signal = {
      verb: "spawned",
      slot: "editor",
      message: { type: "accepted", data: null },
      isOutcome: false,
    } as const;
    assert.isFalse(actor.send(signal));
    assert.isTrue(
      actor.send({
        verb: "changed",
        step: { ...actor.visit("draft/1"), programCalls: { editor: "edit-1" } },
      }),
    );
    assert.isTrue(actor.complete("draft/1"));
    const visible = (id: string) => callsFor(actor.version, actor.read(), actor.visit(id));
    assert.deepEqual(visible("review"), []);
    assert.deepEqual(visible("technical"), ["edit-1"]);
    assert.deepEqual(visible("100001"), ["edit-1"]);
    assert.isFalse(actor.send({ ...signal, isOutcome: true }));
    assert.isTrue(actor.send(signal));
    assert.deepEqual(actor.active(), ["approval"]);
    assert.deepEqual(visible("approval"), []);
    assert.isUndefined(actor.visit("approval").message);
  });

  it("releases the old visit on self-transition and only the active one on block", () => {
    const [draft, ...rest] = revision.states;
    const actor = start({
      ...revision,
      states: [
        { ...draft, transitions: [{ on: { message: "REDRAFT" }, target: draft.viewId }] },
        ...rest,
      ],
    });
    const first = actor.visit(draft.viewId);
    assert.isTrue(actor.message(draft.viewId, "REDRAFT"));
    const second = actor.visit(draft.viewId);
    assert.notEqual(first.id, second.id);
    assert.deepEqual(actor.exits(), [[first.id, "leave"]]);
    assert.isTrue(actor.send({ verb: "block", step: second, reason: "Recheck" }));
    assert.deepEqual(actor.exits(), [[second.id, "block"]]);
    assert.isTrue(actor.send({ verb: "unblock", step: actor.visit(draft.viewId) }));
    assert.deepEqual(actor.exits(), []);
  });

  it("uses the ordered shorthand, routes blocks to one region, and stops on cancellation", () => {
    const actor = start();
    assert.isTrue(actor.complete("draft/1"));
    assert.deepEqual(actor.active(), ["review", "technical", "editorial", "100001"]);
    assert.isFalse(actor.complete("review"));
    assert.isTrue(
      actor.send({ verb: "block", step: actor.visit("technical"), reason: "Evidence" }),
    );
    assert.isFalse(actor.complete("technical"));
    assert.isTrue(actor.complete("100001"));
    assert.isTrue(actor.send({ verb: "unblock", step: actor.visit("technical") }));
    assert.isTrue(actor.send({ verb: "cancel", reason: "Withdrawn" }));
    assert.isFalse(actor.complete("technical"));
    assert.deepEqual(actor.read().status, { type: "cancelled", reason: "Withdrawn" });
  });

  it("revisits a rejected draft, restores nested history, and joins parallel reviews exactly once", () => {
    assert.isNull(chartProblem(revision, views));
    const actor = start(revision);
    const first = actor.visit("draft/1");
    assert.isTrue(actor.complete("draft/1"));
    assert.deepEqual(actor.active(), ["review", "technical", "100001"]);
    assert.isTrue(actor.complete("technical"));
    assert.isTrue(actor.complete("100001"));
    assert.isTrue(actor.message("editorial", "REJECTED"));
    assert.deepEqual(actor.active(), ["draft/1"]);
    assert.notEqual(actor.visit("draft/1").id, first.id);
    assert.isFalse(actor.send({ verb: "complete", step: first }));
    assert.isTrue(actor.message("draft/1", "RESUME"));
    assert.deepEqual(actor.active(), ["review", "editorial"]);
    assert.isTrue(actor.complete("editorial"));
    assert.deepEqual(actor.active(), ["approval"]);
    assert.isFalse(actor.complete("editorial"));
    assert.isFalse(actor.message("approval", "complete"));
    assert.isTrue(actor.message("approval", "DECIDED", { accepted: true }));
    assert.deepEqual(actor.read().status, { type: "done" });
    assert.isFalse(actor.message("approval", "DECIDED", { accepted: false }));
  });

  it("targets a nested state directly and prevents sibling handlers from intercepting events", () => {
    const [draft, review, technical, editorial, legal, approval] = revision.states;
    const chart: WorkflowChart = {
      ...revision,
      states: [
        { ...draft, transitions: [{ on: "complete", target: "editorial" }] },
        review!,
        technical!,
        { ...editorial!, transitions: [{ on: { message: "REJECTED" }, target: "approval" }] },
        legal!,
        approval!,
      ],
    };
    assert.isNull(chartProblem(chart, views));
    const actor = start(chart);
    actor.complete("draft/1");
    assert.deepEqual(actor.active(), ["review", "editorial", "100001"]);
    assert.isTrue(actor.message("100001", "REJECTED"));
    assert.deepEqual(actor.active(), ["draft/1"]);
    assert.isTrue(actor.complete("draft/1"));
    assert.isTrue(actor.message("editorial", "REJECTED"));
    assert.deepEqual(actor.active(), ["approval"]);
  });

  it("forwards the edited fields to a running child without leaving the view", () => {
    const [draft, ...rest] = revision.states;
    const version: WorkflowVersion = {
      id: "version",
      workflowId: "workflow",
      number: 1,
      revision: 0,
      isFrozen: true,
      steps: [
        { ...views[0]!, fields: [{ id: "subject", type: "text", label: "Subject" }] },
        ...views.slice(1),
      ],
      chart: {
        initial: revision.initial,
        states: [
          {
            ...draft,
            programs: [{ slot: "editor", programId: "review" }],
            transitions: [
              { on: "changed", guard: { field: "subject", equals: "Withdrawn" }, stop: "editor" },
              {
                on: "changed",
                guard: { field: "subject", equals: "Treaty" },
                send: { slot: "editor", event: "updated", data: { fields: { title: "subject" } } },
              },
            ],
          },
          ...rest,
        ],
      },
    };
    assert.isNull(chartProblem(version.chart!, version.steps));
    const actor = start(revision);
    const step = actor.visit("draft/1");
    const snapshot = advanceTicket(version, { ...actor.read(), steps: [] }, null, {
      verb: "start",
    })!.snapshot;
    const update = (subject: string) =>
      advanceTicket(version, actor.read(), snapshot, {
        verb: "changed",
        step: { ...step, values: { subject } },
      })!;
    assert.deepEqual(update("Draft").commands, []);
    assert.deepEqual(update("Withdrawn").commands, [
      { stepId: step.id, slot: "editor", event: null },
    ]);
    const updated = update("Treaty");
    assert.deepEqual(updated.commands, [
      { slot: "editor", stepId: step.id, event: { type: "updated", data: { title: "Treaty" } } },
    ]);
    assert.deepEqual(updated.entered, []);
  });

  it("restores waiting reviews and their reasons after a revision", () => {
    const actor = start(revision);
    actor.complete("draft/1");
    assert.isTrue(
      actor.send({ verb: "block", step: actor.visit("technical"), reason: "Missing evidence" }),
    );
    actor.message("review", "REJECTED");
    actor.message("draft/1", "RESUME");
    assert.deepEqual(actor.visit("technical").status, {
      type: "blocked",
      at,
      reason: "Missing evidence",
    });
    assert.isFalse(actor.complete("technical"));
    assert.isTrue(actor.send({ verb: "unblock", step: actor.visit("technical") }));
    assert.isTrue(actor.complete("technical"));
  });

  it("keeps an emitted event distinct from a child's final result and a participant message", () => {
    const actor = start({
      initial: "approval",
      states: [
        revision.states[0],
        ...revision.states.slice(1, -1),
        {
          viewId: "approval",
          programs: [{ slot: "editor", programId: "check" }],
          transitions: [
            {
              on: { slot: "editor", outcome: "completed" },
              guard: { property: "accepted", equals: true },
              target: null,
            },
          ],
        },
      ],
    });
    const step = actor.visit("approval");
    const message = { type: "completed", data: { accepted: true } };
    assert.isFalse(actor.send({ verb: "message", step, message }));
    assert.isTrue(actor.send({ verb: "child", slot: "editor", step, message, isOutcome: false }));
    assert.deepEqual(actor.active(), ["approval"]);
    assert.isTrue(actor.send({ verb: "child", slot: "editor", step, message, isOutcome: true }));
    assert.equal(actor.read().status.type, "done");
  });

  it("uses the first matching branch and retains rejection feedback on the previous visit", () => {
    const actor = start({ ...revision, initial: "approval" });
    assert.isTrue(actor.message("approval", "DECIDED", { accepted: false }));
    assert.deepEqual(actor.active(), ["draft/1"]);
    assert.deepEqual(actor.visit("approval").message?.data, { accepted: false });
    assert.equal(actor.visit("approval").status.type, "left");
  });

  it("refuses a child that belongs to two regions and a target outside the workflow", () => {
    const [first, ...rest] = defaultChart(views)!.states;
    assert.isString(
      chartProblem(
        { ...revision, states: [{ ...first, regions: [["technical"], ["technical"]] }, ...rest] },
        views,
      ),
    );
    assert.isString(
      chartProblem(
        {
          ...revision,
          states: [{ ...first, transitions: [{ on: "complete", target: "unknown" }] }, ...rest],
        },
        views,
      ),
    );
  });
});
