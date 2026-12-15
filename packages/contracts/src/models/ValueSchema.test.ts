import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { AGENT_PROTOCOL } from "./AgentProgram.ts";
import { AutomationId } from "./Automation.ts";
import { automationProgram } from "./AutomationProgram.ts";
import type { ProgramProtocol } from "./Program.ts";
import { SCRIPT_PROTOCOL } from "./StepCalculator.ts";
import { checkValue, findDialectProblems } from "./ValueSchema.ts";
import { linearWorkflow, type StepDefinition } from "./Workflow.ts";
import { workflowProgram } from "./WorkflowProgram.ts";

describe("a schema defined in T45's dialect", () => {
  it("refuses keywords T45 doesn't apply, by their path, rather than ignoring them", () => {
    assert.deepStrictEqual(findDialectProblems({ type: "string", maxLenght: 5 }), [
      "maxLenght is not a keyword T45 applies",
    ]);
    assert.deepStrictEqual(
      findDialectProblems({
        type: "object",
        properties: { emails: { type: "array", items: { type: "string", format: "email" } } },
        additionalProperties: { type: "string" },
      }),
      [
        "properties.emails.items.format is not a keyword T45 applies",
        "additionalProperties takes only true or false",
      ],
    );
  });

  it("refuses a property a closed object doesn't declare, and keeps the value it checked", () => {
    const properties = { document: { type: "string" } };
    const closed = { type: "object", properties, additionalProperties: false };
    assert.isTrue(Result.isFailure(checkValue(closed, { document: "a", isApproved: true })));
    assert.deepStrictEqual(Result.getOrThrow(checkValue(closed, { document: "a" })), {
      document: "a",
    });
    assert.deepStrictEqual(
      Result.getOrThrow(checkValue({ type: "object", properties }, { document: "a", note: 1 })),
      { document: "a", note: 1 },
    );
  });
});

describe("the protocols T45 writes for its own programs", () => {
  const step = (
    id: string,
    subSteps: ReadonlyArray<StepDefinition>,
    extra: Partial<StepDefinition> = {},
  ): StepDefinition => ({
    id,
    name: id,
    instructions: "",
    fields: [],
    subSteps,
    inputs: [],
    providedInputs: [],
    automationIds: [AutomationId.make("automation-1")],
    ...extra,
  });
  const automation = {
    title: "Triage",
    prompt: "Sort the request.",
    agentId: "agent-sorter",
    stepContext: "included",
    nextPhases: [{ title: "Check", agentId: "agent-checker", prompt: "Check the sorting." }],
  } as const;
  const protocols: Record<string, ProgramProtocol> = {
    agent: AGENT_PROTOCOL,
    automation: automationProgram(automation, () => 1).protocol,
    "automation with a result": automationProgram(
      {
        ...automation,
        resultSchema: {
          type: "object",
          properties: {
            verdict: { enum: ["ok", "rejected"] },
            reasons: { type: "array", items: { type: "string", minLength: 1 } },
          },
          required: ["verdict"],
          additionalProperties: false,
        },
      },
      () => 1,
    ).protocol,
    workflow: workflowProgram(
      linearWorkflow([
        step("intake-01", [step("check-01", [])], {
          calculator: { id: "script-1", version: 0, kind: "script", inputs: {}, outputs: {} },
        }),
        step("approve-01", []),
      ]),
    ).protocol,
    script: SCRIPT_PROTOCOL,
  };

  it("keep to the dialect, so a chart may copy them", () => {
    for (const [name, { input, events, emits, output }] of Object.entries(protocols))
      for (const schema of [input, output, ...Object.values(events), ...Object.values(emits)])
        if (schema !== undefined) assert.deepStrictEqual(findDialectProblems(schema), [], name);
  });
});
