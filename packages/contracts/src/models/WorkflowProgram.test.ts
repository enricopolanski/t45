import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { type AnyMachineSnapshot, createActor, initialTransition, transition } from "xstate";

import { AutomationId } from "./Automation.ts";
import { Chart, compile, findProblems, snapshotAt } from "./Chart.ts";
import { checkProtocolEvent, ProgramProtocol } from "./Program.ts";
import type { StepDefinition, Ticket } from "./Workflow.ts";
import {
  CALCULATE,
  CLOSED,
  REVIEWS,
  runSlotOf,
  START_RUN,
  ticketStateIn,
  ticketStateOf,
  WORKFLOW_EFFECTS,
  workflowProgram,
} from "./WorkflowProgram.ts";

const definition = (
  id: string,
  subSteps: ReadonlyArray<StepDefinition> = [],
  automationIds: ReadonlyArray<string> = [],
): StepDefinition => ({
  id,
  name: id,
  instructions: "",
  fields: [],
  subSteps,
  inputs: [],
  providedInputs: [],
  automationIds: automationIds.map((id) => AutomationId.make(id)),
});

const checker = definition("check-01");
const intake = definition("intake-01", [checker], ["automation-1"]);
const approval = definition("approve-01");
const steps = [intake, approval];
const host = { effects: WORKFLOW_EFFECTS };
const { protocol, implementation } = workflowProgram(steps);
const { chart } = implementation;
const machine = compile(chart, host);
const decodeChart = Schema.decodeUnknownSync(Chart);
const encodeProtocol = Schema.encodeSync(ProgramProtocol);
const input = {
  workflowVersionId: "version-1",
  title: "Order 7",
  description: "",
  creatorUserId: "user-ana",
  values: {},
  command: "workflows.startTicket",
};

type Step = readonly [AnyMachineSnapshot, ReadonlyArray<{ type: string; params?: unknown }>];
/** Saved and restored as the runtime does between turns. */
const reload = (snapshot: AnyMachineSnapshot) =>
  createActor(machine, {
    snapshot: JSON.parse(JSON.stringify(machine.getPersistedSnapshot(snapshot))),
  }).getSnapshot() as AnyMachineSnapshot;
const send = (snapshot: AnyMachineSnapshot, type: string, payload: unknown = null) => {
  const restored = reload(snapshot);
  const event = { type, payload };
  return restored.can(event) ? (transition(machine, restored, event) as Step) : null;
};
const effects = ([, actions]: Step) =>
  actions.flatMap((action) =>
    (WORKFLOW_EFFECTS as ReadonlyArray<string>).includes(action.type)
      ? [{ name: action.type, params: action.params }]
      : [],
  );
const childActions = ([, actions]: Step) =>
  actions.flatMap((action) => {
    if (action.type === "xstate.spawnChild")
      return [["spawn", (action.params as { id: string }).id]];
    if (action.type === "xstate.stopChild")
      return [["stop", (action.params as { id?: string } | undefined)?.id ?? null]];
    if (action.type === "t45.send")
      return [["send", (action.params as { to: string; event: { type: string } }).to]];
    return [];
  });
const start = () => initialTransition(machine, input) as Step;
const run = { step: intake.id, automation: "automation-1", isMention: false, request: null };
const startRun = { ...run, isAutomatic: false, startedBy: "user-ana" };

describe("a workflow version published as a program", () => {
  it("is a chart the runtime accepts, with a protocol a version stores", () => {
    assert.deepStrictEqual(findProblems(chart, host), []);
    assert.doesNotThrow(() => decodeChart(chart));
    assert.doesNotThrow(() => encodeProtocol(protocol));
    assert.isTrue(
      checkProtocolEvent(protocol, { type: "DONE", payload: { step: intake.id, keep: null } })
        ._tag === "Success",
    );
  });

  it("depends on the steps' structure alone, not on what they show", () => {
    const renamed = workflowProgram([
      { ...intake, name: "Renamed", instructions: "New." },
      approval,
    ]);
    assert.deepStrictEqual(renamed, workflowProgram(steps));
  });

  it("opens the ticket and enters the first step with its sub-steps, parent first", () => {
    const opened = start();
    assert.deepStrictEqual(
      effects(opened).map(({ name, params }) => [name, params]),
      [
        ["open", null],
        ["enter", { step: intake.id }],
        ["enter", { step: checker.id }],
      ],
    );
    assert.deepStrictEqual(opened[0].value, {
      "s_intake-01": { status: "working", "s_check-01": { open: { status: "working" } } },
    });
  });

  it("completes a step only once its sub-steps are completed and it is not blocked", () => {
    const opened = start()[0];
    assert.isNull(send(opened, "DONE", { step: intake.id, keep: null }));
    const blocked = send(opened, "BLOCK", { step: intake.id, reason: "Waiting" })!;
    const subDone = send(blocked[0], "DONE", { step: checker.id, keep: null })!;
    assert.deepStrictEqual(
      effects(subDone).map(({ name }) => name),
      ["complete"],
    );
    assert.isNull(send(subDone[0], "DONE", { step: intake.id, keep: null }));
    const unblocked = send(subDone[0], "UNBLOCK", { step: intake.id })!;
    const done = send(unblocked[0], "DONE", { step: intake.id, keep: null })!;
    assert.deepStrictEqual(
      effects(done).map(({ name }) => name),
      ["complete", "enter"],
    );
    assert.deepStrictEqual(done[0].value, { "s_approve-01": { status: "working" } });
  });

  it("keys states and slots by the steps' ids, so reordering steps keeps them", () => {
    const reordered = workflowProgram([approval, intake]).implementation.chart;
    assert.strictEqual(reordered.initial, "s_approve-01");
    assert.sameMembers(Object.keys(reordered.states), Object.keys(chart.states));
    assert.deepStrictEqual(
      runSlotOf([approval, intake], intake.id, "automation-1", false),
      runSlotOf(steps, intake.id, "automation-1", false),
    );
  });

  it("starts a step's runs in their slots and lets the asking run finish when the step completes", () => {
    const opened = start()[0];
    const slot = runSlotOf(steps, intake.id, "automation-1", false)!;
    // A caller's RUN only asks: the host checks who asks and starts the run itself.
    const asked = send(opened, "RUN", run)!;
    assert.deepStrictEqual(effects(asked), [{ name: "startRun", params: run }]);
    assert.deepStrictEqual(childActions(asked), []);
    const started = send(opened, START_RUN, startRun)!;
    assert.deepStrictEqual(childActions(started), [
      ["stop", null],
      ["spawn", slot],
    ]);
    assert.deepStrictEqual(effects(started), []);
    const subDone = send(started[0], "DONE", { step: checker.id, keep: null })!;
    const done = send(subDone[0], "DONE", { step: intake.id, keep: slot })!;
    const mention = runSlotOf(steps, intake.id, "automation-1", true)!;
    assert.deepStrictEqual(childActions(done), [
      ["send", slot],
      ["stop", null],
    ]);
    assert.notInclude(
      childActions(done).map(([, id]) => id),
      mention,
    );
    // The finished run's end still reaches the ticket on its next step.
    const restored = reload(done[0]);
    const end = transition(machine, restored, {
      type: `xstate.done.actor.${slot}`,
      output: { answer: "Done." },
    }) as Step;
    assert.deepStrictEqual(effects(end), [
      {
        name: "runEnded",
        params: {
          step: intake.id,
          automation: "automation-1",
          isMention: false,
          event: { type: `xstate.done.actor.${slot}`, output: { answer: "Done." } },
        },
      },
    ]);
  });

  it("closes a done ticket once its last run ends, and ends with its outcome", () => {
    const opened = start()[0];
    const subDone = send(opened, "DONE", { step: checker.id, keep: null })!;
    const second = send(subDone[0], "DONE", { step: intake.id, keep: null })!;
    const closing = send(second[0], "DONE", { step: approval.id, keep: null })!;
    assert.deepStrictEqual(
      effects(closing).map(({ name }) => name),
      ["complete", "close"],
    );
    assert.strictEqual(closing[0].value, "closing");
    assert.isNull(send(closing[0], "CANCEL", { reason: null }));
    const closed = send(closing[0], CLOSED)!;
    assert.strictEqual(closed[0].status, "done");
    assert.deepStrictEqual(JSON.parse(closed[0].output as string), { outcome: "done" });
  });

  it("cancels from any step, stopping every run with the execution", () => {
    const started = send(start()[0], START_RUN, startRun)!;
    const cancelled = send(started[0], "CANCEL", { reason: "Duplicate" })!;
    assert.strictEqual(cancelled[0].status, "done");
    assert.deepStrictEqual(JSON.parse(cancelled[0].output as string), { outcome: "cancelled" });
    assert.deepStrictEqual(effects(cancelled)[0], {
      name: "cancel",
      params: { reason: "Duplicate" },
    });
  });

  it("takes data changes in any open state", () => {
    const opened = start()[0];
    const update = send(opened, "UPDATE", { command: "setStepField", input: { stepId: "x" } })!;
    assert.deepStrictEqual(effects(update), [
      { name: "update", params: { command: "setStepField", input: { stepId: "x" } } },
    ]);
  });

  it("takes each review as its own event, on a working step only", () => {
    const opened = start()[0];
    const input = { stepId: "x", proposalId: "proposal-1" };
    for (const [event, command] of Object.entries(REVIEWS)) {
      const reviewed = send(opened, event, { step: intake.id, input })!;
      assert.deepStrictEqual(effects(reviewed), [{ name: command, params: input }]);
      assert.isNull(send(opened, event, { step: approval.id, input }));
    }
    const blocked = send(opened, "BLOCK", { step: intake.id, reason: "Waiting" })![0];
    assert.isNull(send(blocked, "APPROVE_PROPOSAL", { step: intake.id, input }));
  });

  it("starts and stops runs only on a working step, both of an automation's runs at once", () => {
    const opened = start()[0];
    const started = send(opened, START_RUN, startRun)!;
    const mentioned = send(started[0], START_RUN, { ...startRun, isMention: true })!;
    const stopping = { step: intake.id, automation: "automation-1" };
    const stopped = send(mentioned[0], "STOP_RUN", stopping)!;
    assert.deepStrictEqual(effects(stopped), [{ name: "stopRun", params: stopping }]);
    assert.deepStrictEqual(childActions(stopped), [
      ["stop", runSlotOf(steps, intake.id, "automation-1", false)],
      ["stop", runSlotOf(steps, intake.id, "automation-1", true)],
    ]);
    const blocked = send(opened, "BLOCK", { step: intake.id, reason: "Waiting" })!;
    assert.isNull(send(blocked[0], "RUN", run));
    assert.isNull(send(blocked[0], START_RUN, startRun));
    assert.isNull(send(blocked[0], "STOP_RUN", stopping));
  });

  it("restores a ticket carried over mid-way where its steps stand", () => {
    const at = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");
    const ticket: Pick<Ticket, "status" | "steps"> = {
      status: { type: "open" },
      steps: [
        {
          id: "i1",
          stepDefinitionId: intake.id,
          parentStepId: null,
          status: { type: "blocked", at, reason: "Waiting" },
          assignee: null,
          values: {},
        },
        {
          id: "i2",
          stepDefinitionId: checker.id,
          parentStepId: "i1",
          status: { type: "completed", at },
          assignee: null,
          values: {},
        },
      ],
    };
    const value = ticketStateOf(steps, ticket)!;
    assert.deepStrictEqual(value, {
      "s_intake-01": { status: "blocked", "s_check-01": "completed" },
    });
    const snapshot = createActor(machine, {
      snapshot: JSON.parse(JSON.stringify(snapshotAt(machine, chart, value, input))),
    }).getSnapshot() as AnyMachineSnapshot;
    const unblocked = send(snapshot, "UNBLOCK", { step: intake.id })!;
    const done = send(unblocked[0], "DONE", { step: intake.id, keep: null })!;
    assert.deepStrictEqual(done[0].value, { "s_approve-01": { status: "working" } });
    assert.isNull(ticketStateOf(steps, { ...ticket, status: { type: "done" } }));
  });

  it("calculates a top step again whenever the host finds new inputs, keeping where it stands", () => {
    const calculated: StepDefinition = {
      ...definition("quote-01", [definition("price-01")]),
      calculator: { id: "script-1", version: 0, kind: "script", inputs: {}, outputs: {} },
    };
    const calculating = compile(workflowProgram([calculated]).implementation.chart, host);
    const at = (snapshot: AnyMachineSnapshot, type: string, payload: unknown, output?: unknown) => {
      const restored = createActor(calculating, {
        snapshot: JSON.parse(JSON.stringify(calculating.getPersistedSnapshot(snapshot))),
      }).getSnapshot() as AnyMachineSnapshot;
      const event = output === undefined ? { type, payload } : { type, output };
      return restored.can(event) ? (transition(calculating, restored, event) as Step) : null;
    };
    const calculate = (revision: string) => ({
      step: calculated.id,
      revision,
      inputs: { amount: 3 },
    });
    const opened = initialTransition(calculating, input) as Step;
    assert.deepStrictEqual(opened[0].value, {
      "s_quote-01": {
        status: "working",
        calculation: "idle",
        "s_price-01": { open: { status: "working" } },
      },
    });
    const first = at(opened[0], CALCULATE, calculate("r1"))!;
    assert.deepStrictEqual(childActions(first), [["spawn", "c_quote-01"]]);
    assert.isNull(at(first[0], CALCULATE, calculate("r1")));
    const blocked = at(first[0], "BLOCK", { step: calculated.id, reason: "Waiting" })!;
    const again = at(blocked[0], CALCULATE, calculate("r2"))!;
    assert.deepStrictEqual(childActions(again), [
      ["stop", "c_quote-01"],
      ["spawn", "c_quote-01"],
    ]);
    assert.deepStrictEqual(again[0].value, {
      "s_quote-01": {
        status: "blocked",
        calculation: "running",
        "s_price-01": { open: { status: "working" } },
      },
    });
    const done = at(again[0], "xstate.done.actor.c_quote-01", undefined, { total: 3 })!;
    assert.deepStrictEqual(effects(done), [
      { name: "calculated", params: { step: calculated.id, revision: "r2", output: { total: 3 } } },
    ]);
    assert.isNull(at(done[0], CALCULATE, calculate("r2")));
    assert.isNotNull(at(done[0], CALCULATE, calculate("r3")));
  });

  it("moves an open ticket to another version by its steps' ids, or says why it stays", () => {
    const at = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");
    const entered = (
      id: string,
      step: StepDefinition,
      parentStepId: string | null,
      type: "working" | "completed",
    ) => ({
      id,
      stepDefinitionId: step.id,
      parentStepId,
      status: { type, at },
      assignee: null,
      values: {},
    });
    const ticket: Pick<Ticket, "status" | "steps"> = {
      status: { type: "open" },
      steps: [
        entered("i1", intake, null, "completed"),
        entered("i2", checker, "i1", "completed"),
        entered("i3", approval, null, "working"),
      ],
    };
    // Steps added before and after it, and a calculator on it, leave it on its step.
    const review = definition("review-01");
    const calculated: StepDefinition = {
      ...approval,
      calculator: { id: "script-1", version: 0, kind: "script", inputs: {}, outputs: {} },
    };
    const next = [review, intake, calculated, definition("ship-01")];
    const moved = ticketStateIn(next, ticket);
    assert.deepStrictEqual(
      moved,
      Result.succeed({ "s_approve-01": { status: "working", calculation: "idle" } }),
    );
    const { chart: nextChart } = workflowProgram(next).implementation;
    const nextMachine = compile(nextChart, host);
    const placed = createActor(nextMachine, {
      snapshot: JSON.parse(
        JSON.stringify(snapshotAt(nextMachine, nextChart, Result.getOrThrow(moved), input)),
      ),
    }).getSnapshot() as AnyMachineSnapshot;
    const [done] = transition(nextMachine, placed, {
      type: "DONE",
      payload: { step: approval.id, keep: null },
    }) as Step;
    assert.deepStrictEqual(done.value, { "s_ship-01": { status: "working" } });
    // A version without a step the ticket entered, one that puts a step it went through after its
    // own, or one with sub-steps it never entered, keeps it.
    assert.deepStrictEqual(ticketStateIn([checker, approval], ticket), Result.fail("step_removed"));
    assert.deepStrictEqual(ticketStateIn([intake], ticket), Result.fail("step_removed"));
    assert.deepStrictEqual(
      ticketStateIn([approval, intake], ticket),
      Result.fail("step_reentered"),
    );
    assert.deepStrictEqual(
      ticketStateIn([intake, definition(approval.id, [review])], ticket),
      Result.fail("sub_steps_added"),
    );
  });
});
