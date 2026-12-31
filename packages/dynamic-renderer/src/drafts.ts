import type { Statechart } from "@t45/execution-engine/core";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { codeCharts, exampleCharts } from "./charts.ts";
import type { Blueprint } from "./model/blueprint.ts";
import { makeBlueprint } from "./model/editBlueprint.ts";
import { readBlueprint } from "./model/readBlueprint.ts";

type Draft = { readonly id: string; readonly blueprint: Blueprint };

type Drafts = {
  readonly drafts: readonly Draft[];
  /** The chart on screen: `code:<name>` or `draft:<id>`. */
  readonly chart: string;
};

const firstChart = `code:${codeCharts[0]!.name}`;

/** The charts of the standalone app, which keeps its drafts in the browser. */
export const useDrafts = create<Drafts>()(
  persist((): Drafts => ({ drafts: [], chart: firstChart }), {
    // Drafts under the old name have outcomes, which programs no longer have.
    name: "t45-dynamic-renderer-2",
  }),
);

const { getState: get, setState: set } = useDrafts;

const findCodeChart = (key: string) =>
  [...codeCharts, ...exampleCharts].find(({ name }) => `code:${name}` === key);

const blueprints = new WeakMap<Statechart, Blueprint>();
function readCached(chart: Statechart) {
  const known = blueprints.get(chart) ?? readBlueprint(chart.definition);
  blueprints.set(chart, known);
  return known;
}

/** What the app shows. */
export function getShownChart({ chart: key, drafts }: Drafts) {
  const draft = drafts.find(({ id }) => `draft:${id}` === key);
  if (draft) return { blueprint: draft.blueprint, draft, code: undefined };
  const code = findCodeChart(key) ?? codeCharts[0]!;
  return { blueprint: readCached(code.chart), draft: undefined, code };
}

export const showChart = (chart: string) => set({ chart });

/** Opens a new draft, or a copy of the chart on screen. */
export function addDraft(source?: Blueprint) {
  const { drafts } = get();
  const names = new Set([
    ...drafts.map(({ blueprint }) => blueprint.name),
    ...codeCharts.map(({ chart }) => chart.definition.id),
  ]);
  const base = source ? `${source.name}Copy` : "NewProcess";
  let name = base;
  for (let number = 2; names.has(name); number++) name = `${base}${number}`;
  const id = Math.random().toString(36).slice(2, 10);
  const blueprint = source ? { ...source, name, rootName: `${name}State` } : makeBlueprint(name);
  set({ drafts: [...drafts, { id, blueprint }], chart: `draft:${id}` });
}

export function removeDraft(id: string) {
  const { drafts, chart } = get();
  set({
    drafts: drafts.filter((draft) => draft.id !== id),
    chart: chart === `draft:${id}` ? firstChart : chart,
  });
}

/** Keeps the draft on screen as the designer changed it. */
export const keepDraft = (blueprint: Blueprint) =>
  set(({ drafts, chart }) => ({
    drafts: drafts.map((draft) =>
      `draft:${draft.id}` === chart ? { ...draft, blueprint } : draft,
    ),
  }));
