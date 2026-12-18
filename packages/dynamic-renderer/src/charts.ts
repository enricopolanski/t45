import type { Statechart } from "@t45/execution-engine/core";
import { onboarding } from "@t45/execution-engine/examples/onboarding";
import onboardingSource from "@t45/execution-engine/examples/onboarding?raw";
import {
  approval,
  DeploymentError,
  Deployments,
} from "@t45/execution-engine/examples/pure-reducers";
import approvalSource from "@t45/execution-engine/examples/pure-reducers?raw";
import { trafficLight } from "@t45/execution-engine/examples/traffic-light";
import trafficLightSource from "@t45/execution-engine/examples/traffic-light?raw";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { publication } from "./examples/publication.ts";
import publicationSource from "./examples/publication.ts?raw";

export type CodeChart = {
  readonly name: string;
  readonly chart: Statechart;
  /** Values for the fields of the state the actor starts in. */
  readonly initial?: Readonly<Record<string, unknown>>;
  /** The services the chart's programs need. */
  readonly services?: Context.Context<never>;
  /** The file the actor is written in. */
  readonly source: string;
};

/** The implementations the app can draw and run. Add yours here. */
export const codeCharts: readonly CodeChart[] = [
  { name: "Publication", chart: publication, source: publicationSource },
  {
    name: "Approval",
    chart: approval,
    initial: { release: "v1.2.0" },
    source: approvalSource,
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
  { name: "Onboarding", chart: onboarding, source: onboardingSource },
  { name: "Traffic light", chart: trafficLight, source: trafficLightSource },
];

type Example = { machine: Statechart; initial: Readonly<Record<string, unknown>> };
const sources = import.meta.glob<string>("../../execution-engine/src/examples/*/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});
/**
 * The engine's examples, folder by folder: every module in a folder of `examples`, under its file
 * name. A new file or folder shows up by itself.
 */
export const exampleFolders = Object.entries(
  Object.groupBy(
    Object.entries(
      import.meta.glob<Example>("../../execution-engine/src/examples/*/*.ts", { eager: true }),
    ),
    ([path]) => path.split("/").at(-2)!,
  ),
).map(([folder, modules = []]) => ({
  title: folder.replaceAll("-", " "),
  charts: modules.map(([path, { machine, initial }]): CodeChart => ({
    name: path.slice(path.lastIndexOf("/") + 1, -".ts".length),
    chart: machine,
    initial,
    source: sources[path]!,
  })),
}));
export const exampleCharts = exampleFolders.flatMap(({ charts }) => charts);
