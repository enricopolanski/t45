/**
 * What a run of a statechart automation follows, kept as it was when the run started: the drawing,
 * the code that people wrote for it, its agents, and the statecharts that do the work of its steps.
 */
import { makeAgentProgram } from "@t45/charts/agent-program";
import { makeBrowserProgram } from "@t45/charts/browser-program";
import { Collections } from "@t45/charts/capabilities/Collections";
import { AgentSetup } from "@t45/charts/definition";
import { makeEachProgram } from "@t45/charts/each-program";
import { makeUserProgram } from "@t45/charts/user-program";
import { Blueprint, Each } from "@t45/contracts/models/Blueprint";
import { BrowserStep } from "@t45/contracts/models/BrowserStep";
import { ChartAutomation, ChartAutomationId } from "@t45/contracts/models/ChartAutomation";
import type { RunDrawing } from "@t45/contracts/models/ChartRun";
import {
  compileChart,
  compileContract,
  type CompileOptions,
} from "@t45/dynamic-renderer/model/compileBlueprint";
import { readContract } from "@t45/dynamic-renderer/model/programs";
import type { Statechart } from "@t45/execution-engine/core";
import { selectProgram } from "@t45/execution-engine/guest";
import * as Schema from "effect/Schema";

import type { WrittenCode } from "../engine/Engine.ts";

type Defined<Setup, Id> = {
  readonly automationId: Id;
  readonly title: string;
  readonly blueprint: Blueprint;
  /** The code as one module; null when the drawing leaves nothing to write. */
  readonly bundle: string | null;
  /** Who does the work of each program that a step starts, by its name in the drawing. */
  readonly programs: Readonly<Record<string, DefinedProgram<Setup, Id>>>;
};
type DefinedProgram<Setup, Id> =
  | { readonly type: "code" }
  | { readonly type: "user" }
  | { readonly type: "agent"; readonly setup: Setup }
  | { readonly type: "browser"; readonly step: BrowserStep }
  | {
      readonly type: "statechart";
      readonly definition: Defined<Setup, Id>;
      /** It does its work for one entry of a list after the other. */
      readonly each?: Each;
    };
export type ChartDefinition = Defined<typeof AgentSetup.Type, ChartAutomationId>;
export type ProgramDefinition = ChartDefinition["programs"][string];

export const ChartDefinition = Schema.Struct({
  automationId: ChartAutomationId,
  title: ChartAutomation.fields.title,
  blueprint: Blueprint,
  bundle: Schema.NullOr(Schema.String),
  programs: Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("code") }),
      Schema.Struct({ type: Schema.Literal("user") }),
      Schema.Struct({ type: Schema.Literal("agent"), setup: AgentSetup }),
      Schema.Struct({ type: Schema.Literal("browser"), step: BrowserStep }),
      Schema.Struct({
        type: Schema.Literal("statechart"),
        definition: Schema.suspend(
          (): Schema.Codec<ChartDefinition, Defined<typeof AgentSetup.Encoded, string>> =>
            ChartDefinition,
        ),
        each: Schema.optionalKey(Each),
      }),
    ]),
  ),
});

/** The part of a definition that people see: without the code, and what agents are told. */
export const getRunDrawing = ({
  automationId,
  title,
  blueprint,
  programs,
}: ChartDefinition): RunDrawing => ({
  automationId,
  title,
  blueprint,
  programs: Object.fromEntries(
    Object.entries(programs).map(([name, program]) => {
      if (program.type === "statechart")
        return [name, { type: program.type, drawing: getRunDrawing(program.definition) }];
      if (program.type === "browser") return [name, { type: program.type }];
      if (program.type !== "agent") return [name, program];
      const { id, name: agent } = program.setup.agent;
      return [name, { type: program.type, id, name: agent }];
    }),
  ),
});

/** The chart that the engine runs. `callReducerOf` has the code of a bundle choose the next steps. */
export function compileDefinition(
  { blueprint, bundle, programs }: ChartDefinition,
  callReducerOf: (bundle: string) => NonNullable<CompileOptions["callReducer"]>,
  own?: CompileOptions["program"],
): Statechart {
  const implementProgram: CompileOptions["implementProgram"] = (name, contract) => {
    const program = programs[name];
    switch (program?.type) {
      case "agent":
        return makeAgentProgram(name, contract);
      case "user":
        return makeUserProgram(name, contract);
      case "browser":
        return makeBrowserProgram(name, contract);
      case "statechart": {
        const { definition, each } = program;
        const compile = (own: NonNullable<CompileOptions["program"]>) =>
          compileDefinition(definition, callReducerOf, own);
        return each
          ? makeEachProgram(
              name,
              contract,
              each,
              compileContract(readContract(definition.blueprint)),
              compile,
            )
          : compile({ name, contract });
      }
      case "code":
        return {
          bundle: selectProgram(bundle!, name),
          capabilities: [Collections],
        } satisfies WrittenCode;
      case undefined:
        return undefined;
    }
  };
  return compileChart(blueprint, {
    implementProgram,
    canTryAgain: true,
    ...(bundle !== null && { callReducer: callReducerOf(bundle) }),
    ...(own && { program: own }),
  });
}
