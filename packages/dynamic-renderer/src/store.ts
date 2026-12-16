import type { Statechart } from "@t45/execution-engine/core";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { codeCharts, exampleCharts } from "./charts.ts";
import type { Blueprint } from "./model/blueprint.ts";
import { makeBlueprint } from "./model/editBlueprint.ts";
import { readBlueprint } from "./model/readBlueprint.ts";
import { type ActorRun, compileDraft, type ProgramControls, startRun } from "./run/startRun.ts";
import { type ActorPath, appendFrame, type Frame, rootActor } from "./run/trace.ts";
import { layoutStates, type Positions } from "./ui/geometry.ts";

export type Draft = { readonly id: string; readonly blueprint: Blueprint };

export type Selection =
  | { readonly type: "state"; readonly id: string }
  | { readonly type: "transition"; readonly id: string }
  | { readonly type: "message"; readonly name: string }
  | { readonly type: "program"; readonly name: string };

export type RunView = {
  /** The chart that runs, which may not be the one on screen. */
  readonly chart: string;
  readonly blueprint: Blueprint;
  readonly startedAt: number;
  /** The latest steps: a run that never ends drops its oldest ones. */
  readonly frames: readonly Frame[];
  /** The frame on screen: it follows the last one unless someone looks back. */
  readonly cursor: number;
  readonly isFollowing: boolean;
  readonly isActive: boolean;
  readonly error?: string;
  /** The running programs of a draft, waiting for someone to play their part. */
  readonly controls: Readonly<Record<string, ProgramControls>>;
};

export type Panel = "details" | "run" | "code";

type Snapshot = { readonly blueprint: Blueprint; readonly positions: Positions | undefined };

type Store = {
  readonly drafts: readonly Draft[];
  /** Places someone gave to states, by chart. The layout places the others. */
  readonly positions: Readonly<Record<string, Positions>>;
  /** `code:<name>` or `draft:<id>`. */
  readonly chart: string;
  /** The actor on screen: the chart's own, or a child chart that one of its programs runs. */
  readonly actor: ActorPath;
  readonly selection: Selection | null;
  readonly panel: Panel;
  readonly past: readonly Snapshot[];
  readonly run: RunView | null;
};

const firstChart = `code:${codeCharts[0]!.name}`;

export const useStore = create<Store>()(
  persist(
    (): Store => ({
      drafts: [],
      positions: {},
      chart: firstChart,
      actor: rootActor,
      selection: null,
      panel: "details",
      past: [],
      run: null,
    }),
    {
      name: "t45-dynamic-renderer",
      partialize: ({ drafts, positions, chart }) => ({ drafts, positions, chart }),
    },
  ),
);

const { getState: get, setState: set } = useStore;

const findCodeChart = (key: string) =>
  [...codeCharts, ...exampleCharts].find(({ name }) => `code:${name}` === key);

/** The chart an actor runs, found by walking down the programs that lead to it. */
function findActorChart(chart: Statechart, actor: ActorPath): Statechart | undefined {
  if (actor === rootActor) return chart;
  const [program = "", ...rest] = actor.split("/");
  const child = chart.programs?.[program];
  return typeof child === "object" && child !== null
    ? findActorChart(child as Statechart, rest.join("/"))
    : undefined;
}

const blueprints = new WeakMap<Statechart, Blueprint>();
function readCached(chart: Statechart) {
  const known = blueprints.get(chart) ?? readBlueprint(chart.definition);
  blueprints.set(chart, known);
  return known;
}

/** What the canvas shows. */
export function getOpenChart({
  chart: key,
  actor,
  drafts,
}: Pick<Store, "chart" | "actor" | "drafts">) {
  const draft = drafts.find(({ id }) => `draft:${id}` === key);
  if (draft) return { key, blueprint: draft.blueprint, draft, code: undefined };
  const code = findCodeChart(key) ?? codeCharts[0]!;
  const chart = findActorChart(code.chart, actor) ?? code.chart;
  return {
    key: actor === rootActor ? key : `${key}/${actor}`,
    blueprint: readCached(chart),
    draft: undefined,
    code: { ...code, chart },
  };
}

export function openChart(chart: string) {
  set({ chart, actor: rootActor, selection: null, past: [] });
}
export const openActor = (actor: ActorPath) => set({ actor, selection: null });
export const select = (selection: Selection | null) =>
  set(({ panel, run, chart }) => ({
    selection,
    panel: selection && !(run?.isActive && run.chart === chart) ? "details" : panel,
  }));
export const showPanel = (panel: Panel) => set({ panel });

const getPositions = (key: string, blueprint: Blueprint): Positions => ({
  ...layoutStates(blueprint, true),
  ...get().positions[key],
});

/** Opens a new draft, or a copy of the chart on screen. */
export function addDraft(source?: Blueprint) {
  const { drafts } = get();
  const names = new Set([
    ...drafts.map(({ blueprint }) => blueprint.name),
    ...codeCharts.map(({ chart }) => chart.definition.id),
  ]);
  const base = source ? `${source.name}Copy` : "NewActor";
  let name = base;
  for (let number = 2; names.has(name); number++) name = `${base}${number}`;
  const id = Math.random().toString(36).slice(2, 10);
  set({
    drafts: [
      ...drafts,
      {
        id,
        blueprint: source ? { ...source, name, rootName: `${name}State` } : makeBlueprint(name),
      },
    ],
  });
  openChart(`draft:${id}`);
}

export function removeDraft(id: string) {
  const { drafts, positions, chart } = get();
  dropRun(`draft:${id}`);
  const { [`draft:${id}`]: _removed, ...kept } = positions;
  set({ drafts: drafts.filter((draft) => draft.id !== id), positions: kept });
  if (chart === `draft:${id}`) openChart(firstChart);
}

const replaceDraft = (id: string, blueprint: Blueprint) =>
  get().drafts.map((draft) => (draft.id === id ? { ...draft, blueprint } : draft));

/** Makes the open draft, as it is now, the next step that undo goes back to. */
export function remember() {
  const { key, draft } = getOpenChart(get());
  if (!draft) return;
  const { positions, past } = get();
  set({ past: [...past.slice(-49), { blueprint: draft.blueprint, positions: positions[key] }] });
}

/** Changes the open draft, keeping the states where they are on screen. */
export function editDraft(change: (blueprint: Blueprint) => Blueprint) {
  const { key, draft } = getOpenChart(get());
  if (!draft) return;
  const { positions } = get();
  dropRun(key);
  remember();
  const next = change(draft.blueprint);
  const parents = new Map(draft.blueprint.states.map(({ id, parent }) => [id, parent]));
  // Positions are relative to the parent, so a state that changes parents is laid out anew.
  const kept = Object.entries(getPositions(key, draft.blueprint)).filter(([id]) =>
    next.states.some((state) => state.id === id && state.parent === parents.get(id)),
  );
  set({
    drafts: replaceDraft(draft.id, next),
    positions: { ...positions, [key]: Object.fromEntries(kept) },
  });
}

export function undo() {
  const { key, draft } = getOpenChart(get());
  const { past, positions } = get();
  const previous = past.at(-1);
  if (!draft || !previous) return;
  dropRun(key);
  set({
    drafts: replaceDraft(draft.id, previous.blueprint),
    positions: { ...positions, [key]: previous.positions ?? {} },
    past: past.slice(0, -1),
    selection: null,
  });
}

export function moveStates(moved: Positions) {
  const { positions } = get();
  const { key } = getOpenChart(get());
  set({ positions: { ...positions, [key]: { ...positions[key], ...moved } } });
}

/** Puts every state back where the layout wants it. */
export function resetPositions() {
  remember();
  const { positions } = get();
  const { [getOpenChart(get()).key]: _removed, ...kept } = positions;
  set({ positions: kept });
}

/** How long each step stays on screen, so a burst of them can still be followed. */
const STEP_MS = 450;
const MAX_FRAMES = 500;
let run: ActorRun | undefined;
let runCount = 0;
let nextStep: ReturnType<typeof setTimeout> | undefined;

const updateRun = (change: (run: RunView) => Partial<RunView>) =>
  set(({ run }) => ({ run: run && { ...run, ...change(run) } }));

function showNextStep() {
  nextStep = undefined;
  const { run } = get();
  if (!run?.isFollowing || run.cursor >= run.frames.length - 1) return;
  const behind = run.frames.length - run.cursor;
  updateRun(({ cursor }) => ({ cursor: cursor + Math.ceil(behind / 20) }));
  nextStep = setTimeout(showNextStep, behind > 8 ? STEP_MS / 8 : STEP_MS);
}

/** Runs the open chart: its own implementation, or the compiled draft. */
export function runChart(initial: Readonly<Record<string, unknown>>) {
  stopRun();
  const { chart: key } = get();
  const number = ++runCount;
  const { draft, blueprint, code } = getOpenChart({ ...get(), actor: rootActor });
  set({
    panel: "run",
    run: {
      chart: key,
      blueprint,
      startedAt: Date.now(),
      frames: [],
      cursor: -1,
      isFollowing: true,
      isActive: true,
      controls: {},
    },
  });
  const chart = draft
    ? compileDraft(blueprint, (program, controls) =>
        updateRun((run) => {
          const { [program]: _ended, ...others } = run.controls;
          return { controls: controls ? { ...others, [program]: controls } : others };
        }),
      )
    : code!.chart;
  // The actor may act, and even crash, before this returns.
  run = startRun(chart, {
    initial,
    services: code?.services,
    onEvent: (event) => {
      if (number !== runCount) return;
      updateRun(({ frames, cursor }) => {
        const next = appendFrame(frames, event, Date.now());
        const dropped = Math.max(next.length - MAX_FRAMES, 0);
        return { frames: next.slice(dropped), cursor: Math.max(cursor - dropped, -1) };
      });
      if (nextStep === undefined) showNextStep();
    },
    onEnd: (error) => {
      if (number !== runCount) return;
      updateRun(() => ({ isActive: false, ...(error !== undefined && { error }) }));
    },
  });
}

export function stopRun() {
  run?.stop();
  updateRun(() => ({ isActive: false }));
}

/** Forgets the run of a chart that changed: what it shows is no longer the chart. */
function dropRun(chart: string) {
  if (get().run?.chart !== chart) return;
  stopRun();
  set({ run: null });
}

export const sendMessage = (tag: string, payload: unknown) =>
  run?.send(tag, payload) ?? Promise.resolve("Nothing is running.");

/** Looks back at a frame, or follows the run again. */
export function showFrame(cursor: number | "latest") {
  if (cursor === "latest") {
    updateRun(({ frames }) => ({ cursor: frames.length - 1, isFollowing: true }));
  } else updateRun(() => ({ cursor, isFollowing: false }));
}
