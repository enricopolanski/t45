import type { Statechart } from "@t45/execution-engine/core";
import { onboarding } from "@t45/execution-engine/examples/onboarding";
import {
  approval,
  DeploymentError,
  Deployments,
} from "@t45/execution-engine/examples/pure-reducers";
import { trafficLight } from "@t45/execution-engine/examples/traffic-light";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { publication } from "./examples/publication.ts";

export type CodeChart = {
  readonly name: string;
  readonly chart: Statechart;
  /** Values for the fields of the state the actor starts in. */
  readonly initial?: Readonly<Record<string, unknown>>;
  /** The services the chart's programs need. */
  readonly services?: Context.Context<never>;
};

/** The implementations the app can draw and run. Add yours here. */
export const codeCharts: readonly CodeChart[] = [
  { name: "Publication", chart: publication },
  {
    name: "Approval",
    chart: approval,
    initial: { release: "v1.2.0" },
    services: Context.make(Deployments, {
      deploy: (release) =>
        Effect.sleep("3 seconds").pipe(
          Effect.andThen(
            Math.random() < 0.5
              ? Effect.fail(new DeploymentError({ message: `Deploying ${release} failed` }))
              : Effect.succeed(`https://example.com/${release}`),
          ),
        ),
    }) as Context.Context<never>,
  },
  { name: "Onboarding", chart: onboarding },
  { name: "Traffic light", chart: trafficLight },
];

/** The engine's ports of XState examples: every module in the folder, under its file name. */
export const exampleCharts: readonly CodeChart[] = Object.entries(
  import.meta.glob<{ machine: Statechart; initial: Readonly<Record<string, unknown>> }>(
    "../../execution-engine/src/examples/xstate-examples/*.ts",
    { eager: true },
  ),
).map(([path, { machine, initial }]) => ({
  name: path.slice(path.lastIndexOf("/") + 1, -".ts".length),
  chart: machine,
  initial,
}));
