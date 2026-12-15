/**
 * An automation as a program: a chart that runs its phases in order, each one a run of the phase's
 * agent. A run off any step runs the first phase alone; a run on a step goes on to each next phase
 * once the one before ends well, until the step is finished with it. Saving an automation, or an
 * agent one of its phases runs, publishes a version, so a run keeps the phases, prompts, result
 * schema and agent versions it started with.
 */
import * as Schema from "effect/Schema";

import { type Automation, RunQueue, StepContext } from "./Automation.ts";
import { Trigger } from "./ChatOrigin.ts";
import type { Chart, Selector, State, Transition } from "./Chart.ts";
import type { ProgramProtocol } from "./Program.ts";
import { type ValueSchema, valueSchemaOf } from "./ValueSchema.ts";

/** A person's comment that mentioned the automation on a step, which its run answers. */
export const MentionRequest = Schema.Struct({
  author: Schema.String,
  isAssignee: Schema.Boolean,
  /** Whether the step or its ticket is done, so nothing on it changes. */
  isClosed: Schema.Boolean,
  body: Schema.String,
});
export type MentionRequest = typeof MentionRequest.Type;

/**
 * What a caller starts an automation's run with: the text its first phase reads after the prompt.
 * Where the run comes from is stamped from who starts it, so no caller can claim another origin.
 */
export const AutomationCallerInput = Schema.Struct({ text: Schema.NullOr(Schema.String) });
export type AutomationCallerInput = typeof AutomationCallerInput.Type;

/** A run's input as it runs: the caller's text, with its title and where it comes from. */
export const AutomationRunInput = Schema.Struct({
  /** The title of its runs' chats. */
  title: Schema.String,
  /** What started it: where its runs are listed, which step their agents work, who may read them. */
  trigger: Trigger,
  /** What its first phase reads after the prompt, such as a webhook request's body. */
  text: Schema.NullOr(Schema.String),
  /** The comment its first phase answers. */
  request: Schema.NullOr(MentionRequest),
});
export type AutomationRunInput = typeof AutomationRunInput.Type;

/** A phase's final answer, as the next phase reads it. */
const PhaseHandoff = Schema.Struct({
  title: Schema.String,
  phase: Schema.Int,
  answer: Schema.NullOr(Schema.String),
});

/**
 * What the chart gives the host to start a phase: the host composes the phase's first message
 * from it, since a message to an agent on a step is written from the step as it is then.
 */
export const PhaseRequest = Schema.Struct({
  phase: Schema.Int,
  phaseCount: Schema.Int,
  title: Schema.String,
  trigger: Trigger,
  prompt: Schema.String,
  stepContext: StepContext,
  text: Schema.NullOr(Schema.String),
  request: Schema.NullOr(MentionRequest),
  handoff: Schema.NullOr(PhaseHandoff),
  /** The automation's result schema; only the phase that ends the run returns a result. */
  resultSchema: Schema.NullOr(Schema.Record(Schema.String, Schema.Json)),
  queue: Schema.NullOr(RunQueue),
});
export type PhaseRequest = typeof PhaseRequest.Type;

/** Whether the phase ends its run: the last phase on a step, the first off any step. */
export const endsRun = (request: Pick<PhaseRequest, "phase" | "phaseCount" | "trigger">) =>
  request.trigger.type !== "step" || request.phase === request.phaseCount;

/** Tells a run on a step to run no phase after the current one, as when its agent finished the step. */
export const FINISH = "FINISH";

const nullable = (schema: ValueSchema): ValueSchema => ({ anyOf: [schema, { type: "null" }] });

/**
 * What a run returns: the answer, report and result of its last phase, each null when no phase
 * ran, and why a phase was skipped on its step, as the step's host said. A result schema's own
 * definitions move to the top, where its references find them.
 */
const outputSchema = (resultSchema: ValueSchema | undefined): ValueSchema => {
  const { $defs, ...result } = resultSchema ?? {};
  return {
    ...(resultSchema === undefined || $defs === undefined ? {} : { $defs }),
    type: "object",
    properties: {
      answer: nullable({ type: "string" }),
      report: nullable({ type: "string" }),
      result: resultSchema === undefined ? { type: "null" } : nullable(result),
      skipped: nullable({ type: "string" }),
    },
    required: ["answer", "report", "result", "skipped"],
    additionalProperties: false,
  };
};

const read = (from: "input" | "data" | "event", ...path: ReadonlyArray<string>): Selector => ({
  read: from,
  path,
});
const value = (literal: Schema.Json): Selector => ({ value: literal });
const isStepRun = { equals: [read("input", "trigger", "type"), value("step")] } as const;
const isRefused = { equals: [read("event", "error", "reason"), value("not_permitted")] } as const;
const keepOutput = { type: "assign", path: ["output"], value: read("event", "output") } as const;

/** The program an automation's settings publish. */
export const automationProgram = (
  automation: Pick<
    Automation,
    "title" | "prompt" | "agentId" | "stepContext" | "nextPhases" | "resultSchema" | "runQueue"
  >,
  /** The version of its agent a phase runs: the agent's latest as the automation is published. */
  agentVersionOf: (agentId: string) => number,
): {
  readonly protocol: ProgramProtocol;
  readonly implementation: { readonly kind: "automation"; readonly chart: Chart };
} => {
  const phases = [
    { agentId: automation.agentId, prompt: automation.prompt, stepContext: automation.stepContext },
    ...(automation.nextPhases ?? []),
  ];
  const phaseCount = phases.length;
  const states: Record<string, State> = {};
  phases.forEach((phase, index) => {
    const number = index + 1;
    const next: ReadonlyArray<Transition> =
      number < phaseCount
        ? [
            {
              guard: { and: [isStepRun, { not: { exists: read("data", "isFinishing") } }] },
              target: `phase${number + 1}`,
              actions: [keepOutput],
            },
          ]
        : [];
    states[`phase${number}`] = {
      invoke: [
        {
          id: `phase${number}`,
          program: { program: phase.agentId, version: agentVersionOf(phase.agentId) },
          input: {
            object: {
              phase: value(number),
              phaseCount: value(phaseCount),
              title: read("input", "title"),
              trigger: read("input", "trigger"),
              prompt: value(phase.prompt),
              stepContext: value(phase.stepContext ?? automation.stepContext ?? "included"),
              text: read("input", "text"),
              request: number === 1 ? read("input", "request") : value(null),
              handoff:
                number === 1
                  ? value(null)
                  : {
                      object: {
                        title: value(automation.title),
                        phase: value(number - 1),
                        answer: read("data", "output", "answer"),
                      },
                    },
              resultSchema: value(automation.resultSchema ?? null),
              queue: value(automation.runQueue ?? null),
            },
          },
          onDone: [...next, { target: "done", actions: [keepOutput] }],
          // A phase that can't start on its step is skipped there, and the run ends as it stood.
          onError: [
            {
              guard: number === 1 ? { and: [isStepRun, isRefused] } : isRefused,
              target: "skipped",
              actions: [
                { type: "assign", path: ["skipped"], value: read("event", "error", "code") },
              ],
            },
            {
              target: "failed",
              actions: [
                { type: "assign", path: ["failure"], value: read("event", "error", "message") },
              ],
            },
          ],
        },
      ],
    };
  });
  const chart: Chart = {
    initial: "phase1",
    on: {
      [FINISH]: { actions: [{ type: "assign", path: ["isFinishing"], value: value(true) }] },
    },
    states: {
      ...states,
      done: { type: "final" },
      skipped: { type: "final" },
      failed: { type: "final", failure: read("data", "failure") },
    },
    output: {
      object: {
        answer: read("data", "output", "answer"),
        report: read("data", "output", "report"),
        result: read("data", "output", "result"),
        skipped: read("data", "skipped"),
      },
    },
  };
  return {
    protocol: {
      input: valueSchemaOf(AutomationCallerInput),
      events: { [FINISH]: { type: "null" } },
      emits: {},
      output: outputSchema(automation.resultSchema),
    },
    implementation: { kind: "automation", chart },
  };
};
