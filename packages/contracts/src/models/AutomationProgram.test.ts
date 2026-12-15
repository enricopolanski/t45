import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { type AnyMachineSnapshot, createActor, initialTransition, transition } from "xstate";

import { AutomationId } from "./Automation.ts";
import { automationProgram, AutomationRunInput, FINISH } from "./AutomationProgram.ts";
import { Chart, compile, failureOf, findProblems } from "./Chart.ts";
import { checkProtocolValue, ProgramProtocol } from "./Program.ts";

const automationId = AutomationId.make("automation-1");
const result = { type: "object", properties: { total: { type: "integer" } }, required: ["total"] };
const triage = {
  title: "Triage",
  prompt: "Sort the inbox.",
  agentId: "agent-sorter",
  stepContext: "on_demand" as const,
  nextPhases: [
    { agentId: "agent-checker", prompt: "Check the sorting." },
    { agentId: "agent-writer", prompt: "Write the summary.", stepContext: "included" as const },
  ],
  resultSchema: result,
  runQueue: { name: "inbox", maxRuns: 2 },
};
/** Each phase's agent at the version the automation was published with. */
const agentVersions: Record<string, number> = {
  "agent-sorter": 4,
  "agent-checker": 2,
  "agent-writer": 7,
};
const agentVersionOf = (agentId: string) => agentVersions[agentId] ?? 0;
const { protocol, implementation } = automationProgram(triage, agentVersionOf);
const { chart } = implementation;
const machine = compile(chart);
const encodeInput = Schema.encodeSync(Schema.toCodecJson(AutomationRunInput));
const decodeChart = Schema.decodeUnknownSync(Chart);
const encodeProtocol = Schema.encodeSync(ProgramProtocol);

const stepRun = encodeInput({
  title: "Inbox · Triage",
  trigger: {
    type: "step",
    ticketId: "ticket-1",
    stepId: "step-1",
    automationId,
    startedByActorId: "user-ana",
    isAutomatic: true,
  },
  text: null,
  request: null,
});
const webhookRun = encodeInput({
  title: "Triage",
  trigger: { type: "webhook", automationId, reference: "mail-7" },
  text: "Three new mails.",
  request: null,
});

type Step = readonly [AnyMachineSnapshot, ReadonlyArray<{ type: string; params?: unknown }>];
/** Saved and restored as the runtime does between turns. */
const reload = (snapshot: AnyMachineSnapshot) =>
  createActor(machine, {
    snapshot: JSON.parse(JSON.stringify(machine.getPersistedSnapshot(snapshot))),
  }).getSnapshot() as AnyMachineSnapshot;
const step = (snapshot: AnyMachineSnapshot, event: { type: string } & Record<string, unknown>) =>
  transition(machine, reload(snapshot), event) as Step;
/** The phases a turn starts: each one's agent and what the chart asks it. */
const started = ([, actions]: Step) =>
  actions.flatMap((action) => {
    if (action.type !== "xstate.spawnChild") return [];
    const params = action.params as { id: string; src: string; input: string };
    return [{ slot: params.id, src: params.src, request: JSON.parse(params.input) }];
  });
const phaseOutput = (answer: string, total: number | null) => ({
  answer,
  report: null,
  result: total === null ? null : { total },
});
const outputOf = (answer: string | null, total: number | null, skipped: string | null = null) => ({
  answer,
  report: null,
  result: total === null ? null : { total },
  skipped,
});
const ended = (slot: string, output: unknown) => ({
  type: `xstate.done.actor.${slot}`,
  output,
});
const failed = (slot: string, reason: string, message: string, code?: string) => ({
  type: `xstate.error.actor.${slot}`,
  error: { reason, message, ...(code === undefined ? {} : { code }) },
});

describe("an automation published as a program", () => {
  it("is a chart the runtime accepts, with a protocol a version stores", () => {
    assert.deepStrictEqual(findProblems(chart), []);
    assert.doesNotThrow(() => decodeChart(chart));
    assert.doesNotThrow(() => encodeProtocol(protocol));
    assert.deepStrictEqual(
      findProblems(
        automationProgram({ ...triage, nextPhases: [] }, agentVersionOf).implementation.chart,
      ),
      [],
    );
  });

  it("takes the same input and events whatever its settings, so no publish breaks its callers", () => {
    const takenBy = ({ input, events }: ProgramProtocol) => ({ input, events });
    const plain = automationProgram(
      { title: "Plain", prompt: "Do it.", agentId: "agent-sorter" },
      agentVersionOf,
    );
    assert.deepStrictEqual(takenBy(plain.protocol), takenBy(protocol));
  });

  it("runs only its first phase off any step, which returns the result", () => {
    const start = initialTransition(machine, webhookRun) as Step;
    const [first] = started(start);
    assert.strictEqual(first?.src, "program:agent-sorter@4");
    assert.deepInclude(first?.request, {
      phase: 1,
      phaseCount: 3,
      prompt: "Sort the inbox.",
      stepContext: "on_demand",
      text: "Three new mails.",
      handoff: null,
      resultSchema: result,
      queue: { name: "inbox", maxRuns: 2 },
    });
    const [done] = step(start[0], ended("phase1", phaseOutput("Sorted.", 3)));
    assert.strictEqual(done.status, "done");
    assert.deepStrictEqual(JSON.parse(done.output as string), outputOf("Sorted.", 3));
    assert.isNull(failureOf(done));
  });

  it("goes on a step from phase to phase, handing each the answer before it", () => {
    let current = initialTransition(machine, stepRun) as Step;
    current = step(current[0], ended("phase1", phaseOutput("Sorted 3 mails.", null)));
    const [second] = started(current);
    assert.strictEqual(second?.src, "program:agent-checker@2");
    assert.deepInclude(second?.request, {
      phase: 2,
      prompt: "Check the sorting.",
      stepContext: "on_demand",
      handoff: { title: "Triage", phase: 1, answer: "Sorted 3 mails." },
      request: null,
    });
    current = step(current[0], ended("phase2", phaseOutput("Checked.", null)));
    const [third] = started(current);
    // Each phase runs its agent as it was when the automation was published.
    assert.strictEqual(third?.src, "program:agent-writer@7");
    assert.strictEqual(third?.request.stepContext, "included");
    const [done] = step(current[0], ended("phase3", phaseOutput("Summary.", 3)));
    assert.strictEqual(done.status, "done");
    assert.deepStrictEqual(JSON.parse(done.output as string), outputOf("Summary.", 3));
  });

  it("skips a phase that can't start on its step, ends as it stood and says why", () => {
    const first = step(
      initialTransition(machine, stepRun)[0],
      ended("phase1", phaseOutput("Sorted.", null)),
    );
    const [skipped] = step(
      first[0],
      failed("phase2", "not_permitted", "Unavailable.", "automation_unavailable"),
    );
    assert.strictEqual(skipped.status, "done");
    assert.deepStrictEqual(
      JSON.parse(skipped.output as string),
      outputOf("Sorted.", null, "automation_unavailable"),
    );
    assert.isNull(failureOf(skipped));
    const [none] = step(
      initialTransition(machine, stepRun)[0],
      failed("phase1", "not_permitted", "Too large.", "step_too_large"),
    );
    assert.deepStrictEqual(
      JSON.parse(none.output as string),
      outputOf(null, null, "step_too_large"),
    );
  });

  it("fails when a phase fails, or when its first phase can't start off a step", () => {
    const first = step(
      initialTransition(machine, stepRun)[0],
      ended("phase1", phaseOutput("Sorted.", null)),
    );
    const [broken] = step(first[0], failed("phase2", "failed", "The agent's run failed."));
    assert.strictEqual(broken.status, "done");
    assert.strictEqual(failureOf(broken), "The agent's run failed.");
    const [refused] = step(
      initialTransition(machine, webhookRun)[0],
      failed("phase1", "not_permitted", "The agent is archived."),
    );
    assert.strictEqual(failureOf(refused), "The agent is archived.");
  });

  it("runs no phase after the current one once told to finish", () => {
    const [working] = initialTransition(machine, stepRun);
    const [finishing, actions] = step(working, { type: FINISH, payload: null });
    assert.deepStrictEqual(started([finishing, actions]), []);
    const done = step(finishing, ended("phase1", phaseOutput("Step done.", null)));
    assert.deepStrictEqual(started(done), []);
    assert.strictEqual(done[0].status, "done");
  });

  it("returns what its last phase returned, matching its result schema", () => {
    const returns = (output: unknown) =>
      Result.isSuccess(checkProtocolValue(protocol.output, output as never));
    assert.isTrue(returns(outputOf("Summary.", 3)));
    assert.isTrue(returns(outputOf("No result.", null)));
    assert.isTrue(returns(outputOf(null, null, "no_assignee")));
    assert.isFalse(returns({ ...outputOf("Summary.", null), result: { total: "three" } }));
    assert.isTrue(Result.isSuccess(checkProtocolValue(protocol.input, stepRun)));
  });
});
