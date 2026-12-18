import type { Statechart } from "@t45/execution-engine/core";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { codeCharts, exampleCharts } from "./charts.ts";
import type { Blueprint } from "./model/blueprint.ts";
import { makeBlueprint } from "./model/editBlueprint.ts";
import { readBlueprint } from "./model/readBlueprint.ts";
import { type ActorRun, compileDraft, type ProgramControls, startRun } from "./run/startRun.ts";
import { appendFrame, type Frame } from "./run/trace.ts";

export type Draft = { readonly id: string; readonly blueprint: Blueprint };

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
  readonly controls: Readonly<Record<number, ProgramControls>>;
};

type Store = {
  readonly drafts: readonly Draft[];
  /** `code:<name>` or `draft:<id>`. */
  readonly chart: string;
  /** The open draft as it was before each edit, for undo. */
  readonly past: readonly Blueprint[];
  readonly run: RunView | null;
  /** The answers right now, by question, for decisions of a draft that have no code yet. */
  readonly answers: Readonly<Record<string, string>>;
};

const firstChart = `code:${codeCharts[0]!.name}`;

export const useStore = create<Store>()(
  persist(
    (): Store => ({
      drafts: [],
      chart: firstChart,
      past: [],
      run: null,
      answers: {},
    }),
    {
      // Drafts under the old name have outcomes, which programs no longer have.
      name: "t45-dynamic-renderer-2",
      partialize: ({ drafts, chart }) => ({ drafts, chart }),
    },
  ),
);

const { getState: get, setState: set } = useStore;

const findCodeChart = (key: string) =>
  [...codeCharts, ...exampleCharts].find(({ name }) => `code:${name}` === key);

const blueprints = new WeakMap<Statechart, Blueprint>();
function readCached(chart: Statechart) {
  const known = blueprints.get(chart) ?? readBlueprint(chart.definition);
  blueprints.set(chart, known);
  return known;
}

/** What the app shows. */
export function getOpenChart({ chart: key, drafts }: Pick<Store, "chart" | "drafts">) {
  const draft = drafts.find(({ id }) => `draft:${id}` === key);
  if (draft) return { key, blueprint: draft.blueprint, draft, code: undefined };
  const code = findCodeChart(key) ?? codeCharts[0]!;
  return { key, blueprint: readCached(code.chart), draft: undefined, code };
}

export function openChart(chart: string) {
  set({ chart, past: [] });
}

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
  const { drafts, chart } = get();
  dropRun(`draft:${id}`);
  set({ drafts: drafts.filter((draft) => draft.id !== id) });
  if (chart === `draft:${id}`) openChart(firstChart);
}

const replaceDraft = (id: string, blueprint: Blueprint) =>
  get().drafts.map((draft) => (draft.id === id ? { ...draft, blueprint } : draft));

/** Changes the open draft. */
export function editDraft(change: (blueprint: Blueprint) => Blueprint) {
  const { key, draft } = getOpenChart(get());
  if (!draft) return;
  dropRun(key);
  set(({ past }) => ({
    drafts: replaceDraft(draft.id, change(draft.blueprint)),
    past: [...past.slice(-49), draft.blueprint],
  }));
}

export function undo() {
  const { key, draft } = getOpenChart(get());
  const { past } = get();
  const previous = past.at(-1);
  if (!draft || !previous) return;
  dropRun(key);
  set({ drafts: replaceDraft(draft.id, previous), past: past.slice(0, -1) });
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
  const { draft, blueprint, code } = getOpenChart(get());
  set({
    answers: {},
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
    ? compileDraft(
        blueprint,
        (programRun, controls) =>
          updateRun((run) => {
            const { [programRun]: _ended, ...others } = run.controls;
            return { controls: controls ? { ...others, [programRun]: controls } : others };
          }),
        (question) => get().answers[question],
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

export const answerDecision = (question: string, answer: string) =>
  set(({ answers }) => ({ answers: { ...answers, [question]: answer } }));

export const sendMessage = (tag: string, payload: unknown) =>
  run?.send(tag, payload) ?? Promise.resolve("Nothing is running.");

/** Looks back at a frame, or follows the run again. */
export function showFrame(cursor: number | "latest") {
  if (cursor === "latest") {
    updateRun(({ frames }) => ({ cursor: frames.length - 1, isFollowing: true }));
  } else updateRun(() => ({ cursor, isFollowing: false }));
}
