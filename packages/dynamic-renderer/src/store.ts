import type { Statechart } from "@t45/execution-engine/core";
import type * as Context from "effect/Context";
import { create } from "zustand";

import { type Blueprint, findState } from "./model/blueprint.ts";
import { resolveEntry } from "./model/editBlueprint.ts";
import { readFields } from "./run/entries.ts";
import { type ActorRun, compileDraft, type ProgramControls, startRun } from "./run/startRun.ts";
import { appendFrame, type Frame } from "./run/trace.ts";

/** A chart with its code. */
export type RunnableChart = {
  readonly chart: Statechart;
  /** Values for the fields of the state the actor starts in. */
  readonly initial?: Readonly<Record<string, unknown>>;
  /** The services the chart's programs need. */
  readonly services?: Context.Context<never>;
};

/** What the designer shows. */
export type OpenChart = {
  readonly id: string;
  readonly blueprint: Blueprint;
  /** Hears of each edit; a chart without it can't be edited. */
  readonly onChange: ((blueprint: Blueprint) => void) | undefined;
  readonly implementation: RunnableChart | undefined;
};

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
  /** The running programs without code, waiting for someone to play their part. */
  readonly controls: Readonly<Record<number, ProgramControls>>;
};

type Store = {
  readonly open: OpenChart | null;
  /** The open chart as it was before each edit, for undo. */
  readonly past: readonly Blueprint[];
  readonly run: RunView | null;
  /** The answers right now, by question, for decisions that have no code yet. */
  readonly answers: Readonly<Record<string, string>>;
};

export const useStore = create<Store>()(() => ({ open: null, past: [], run: null, answers: {} }));

const { getState: get, setState: set } = useStore;

const remember = (past: readonly Blueprint[], blueprint: Blueprint) => [
  ...past.slice(-49),
  blueprint,
];

/**
 * Opens a chart. The blueprint an edit just made is already open. One that somebody else changed
 * meanwhile can be undone like an edit made here.
 */
export function openChart(open: OpenChart) {
  const { open: before, past } = get();
  if (before?.id !== open.id) return set({ open, past: [] });
  if (before.blueprint === open.blueprint) return set({ open });
  dropRun(open.id);
  set({ open, past: remember(past, before.blueprint) });
}

function changeOpen(
  change: (
    open: OpenChart,
    past: readonly Blueprint[],
  ) => Pick<Store, "past"> & { readonly blueprint: Blueprint },
) {
  const { open, past: before } = get();
  if (!open?.onChange) return;
  dropRun(open.id);
  const { blueprint, past } = change(open, before);
  set({ open: { ...open, blueprint }, past });
  open.onChange(blueprint);
}

/** Changes the open chart. */
export const editDraft = (change: (blueprint: Blueprint) => Blueprint) =>
  changeOpen(({ blueprint }, past) => ({
    blueprint: change(blueprint),
    past: remember(past, blueprint),
  }));

export const undo = () =>
  changeOpen(({ blueprint }, past) => ({
    blueprint: past.at(-1) ?? blueprint,
    past: past.slice(0, -1),
  }));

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

/** Runs the open chart: its own implementation, or the drawing with someone to play the programs. */
export function runChart() {
  stopRun();
  const { open } = get();
  if (!open) return;
  const number = ++runCount;
  const { id, blueprint, implementation } = open;
  set({
    answers: {},
    run: {
      chart: id,
      blueprint,
      startedAt: Date.now(),
      frames: [],
      cursor: -1,
      isFollowing: true,
      isActive: true,
      controls: {},
    },
  });
  const chart =
    implementation?.chart ??
    compileDraft(
      blueprint,
      (programRun, controls) =>
        updateRun((run) => {
          const { [programRun]: _ended, ...others } = run.controls;
          return { controls: controls ? { ...others, [programRun]: controls } : others };
        }),
      (question) => get().answers[question],
    );
  // The actor may act, and even crash, before this returns.
  run = startRun(chart, {
    // The first step of a drawing starts with blanks.
    initial:
      implementation?.initial ??
      readFields(findState(blueprint, resolveEntry(blueprint, blueprint.initial)).fields),
    services: implementation?.services,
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
