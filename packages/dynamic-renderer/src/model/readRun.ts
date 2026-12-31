/** Reads what the actors of a run did as what happened in its drawing. */
import type { Each } from "@t45/contracts/models/Blueprint";
import {
  type ChartRunStatus,
  getTryAgainTag,
  type RunActor,
  type RunDrawing,
  type RunProgram,
  type StuckPage,
} from "@t45/contracts/models/ChartRun";
import type * as Schema from "effect/Schema";

import {
  type Blueprint,
  type BlueprintMessage,
  type BlueprintTransition,
  type Branch,
  findState,
  getChildren,
  getProgramsOf,
  getTag,
  isAnswer,
} from "./blueprint.ts";
import { resolveEntry } from "./editBlueprint.ts";

type JsonObject = Readonly<Record<string, Schema.Json>>;

/** A step the run is on now. */
export type ActiveState = {
  readonly state: string;
  /** What it has there, by the names of its fields. */
  readonly data: JsonObject;
  readonly enteredAt: number;
  /** The work that is done there now. `run` is the id of its actor, except for code, which has none. */
  readonly working?: { readonly program: string; readonly run: string };
  /** The work went wrong, and the drawing doesn't say what happens then. */
  readonly failure?: { readonly program: string; readonly error: string };
};

/** One entry of a list that a statechart does its work for. */
export type Try = {
  readonly entry: Schema.Json;
  /** Who does the work for it. */
  readonly actor: RunActor;
  /** How that ended: one of its answers, or null when it went wrong. Undefined as long as it's at work. */
  readonly answer: string | null | undefined;
};

/** Something that happened, and the arrow it took the run along. */
export type Move = {
  readonly seq: number;
  readonly at: number;
  readonly tag: string;
  readonly payload: Schema.Json;
  readonly from: string;
  readonly to: string;
  /** Null when the work of a step is tried again, for which the drawing has no arrow. */
  readonly transition: string | null;
  /** The transition's branches that lead to where it went. Several when it doesn't say which. */
  readonly branches: readonly Branch[];
  /** It stayed where it was, and only its data may have changed. */
  readonly isUpdate: boolean;
  /** What it has there since, by the names of its fields. */
  readonly data: JsonObject;
  /** Where the browser of the step that sent it got no further, if that is why. */
  readonly stuckPage: StuckPage | null;
  /** The actor that does the work it started there, if a statechart, an agent or a person does. */
  readonly started: RunActor | null;
  /** The entries that it went through there one by one, if it does. `started` works for the last. */
  readonly tries?: readonly Try[];
};

/** What happened in one drawing: the run's own, or one that a step starts. */
export type ChartProgress = {
  readonly actor: RunActor;
  readonly drawing: RunDrawing;
  readonly active: readonly ActiveState[];
  readonly moves: readonly Move[];
  /** How often it came to each step that it has been on. */
  readonly visits: ReadonlyMap<string, number>;
  /** It works for the `nth` of so many entries of a list. */
  readonly place?: { readonly nth: number; readonly most: number };
};

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The steps that a run is on once it enters one: also those inside, if they are all active at once. */
function listEntered(blueprint: Blueprint, id: string): readonly string[] {
  const entry = resolveEntry(blueprint, id);
  const { isParallel } = findState(blueprint, entry);
  const inside = isParallel ? getChildren(blueprint, entry) : [];
  return [entry, ...inside.flatMap(({ id }) => listEntered(blueprint, id))];
}

/** The steps that a saved state is on, each with its data, by id. */
function readActive(blueprint: Blueprint, saved: Schema.Json) {
  const active = new Map<string, JsonObject>();
  const locate = (parent: string | null, name: unknown): string | undefined => {
    for (const state of getChildren(blueprint, parent)) {
      if (state.name === name) return state.id;
      const inside = state.isParallel ? undefined : locate(state.id, name);
      if (inside !== undefined) return inside;
    }
    return undefined;
  };
  const visit = (value: Schema.Json, id: string | undefined) => {
    if (id === undefined || !isObject(value)) return;
    const { fields, isParallel } = findState(blueprint, id);
    active.set(id, Object.fromEntries(fields.map(({ name }) => [name, value[name] ?? null])));
    if (!isParallel) return;
    for (const region of getChildren(blueprint, id)) {
      const inner = value[region.name] ?? null;
      const name = isObject(inner) ? inner._tag : undefined;
      visit(inner, name === region.name ? region.id : locate(region.id, name));
    }
  };
  if (isObject(saved)) visit(saved, locate(null, saved._tag));
  return active;
}

/** The arrows that a message takes, as the engine picks them: inner steps before those around them. */
function findTaken(
  blueprint: Blueprint,
  active: ReadonlyMap<string, unknown>,
  tag: string,
): readonly BlueprintTransition[] {
  const [program] = tag.split(".");
  for (const name of [tag, `${program}.Stopped`]) {
    const matching = blueprint.transitions.filter(
      ({ from, all = [], on }) =>
        getTag(on) === name && active.has(from) && all.every((id) => active.has(id)),
    );
    const joins = matching.filter(({ all }) => all !== undefined);
    if (joins.length > 0) return joins;
    const inner = matching.filter(({ from }) => findState(blueprint, from).parent !== null);
    if (inner.length > 0) return inner;
    if (matching.length > 0) return matching;
    if (!tag.includes(".")) return [];
  }
  return [];
}

const readError = (tag: string, payload: Schema.Json) => {
  if (tag.endsWith(".Failed") && isObject(payload)) return String(payload.error ?? "");
  if (tag.endsWith(".Lost"))
    return isObject(payload) && typeof payload.reason === "string"
      ? payload.reason
      : "it was cut off before it was done.";
  return tag.endsWith(".Ended") ? "it ended without an answer." : "it was stopped.";
};

const getEach = ({ programs }: Blueprint, program: string | undefined) => {
  const work = programs.find(({ name }) => name === program)?.implementation;
  return work?.type === "statechart" ? work.each : undefined;
};
const getStarter = ({ id }: RunActor) => id.slice(0, Math.max(0, id.lastIndexOf("/")));

/** What `actor` went through, an entry after the other. */
function listTries(actor: RunActor, { as }: Each, actors: readonly RunActor[]): readonly Try[] {
  const accepted = actor.log.filter(({ refusal }) => refusal === null);
  return actors
    .filter((one) => getStarter(one) === actor.id)
    .map((one) => {
      const start = accepted.find(({ seq }) => one.id.startsWith(`${actor.id}/${seq}.`));
      const end = accepted.find(({ sender }) => sender === one.id);
      return {
        actor: one,
        entry: isObject(start?.state) ? (start.state[as] ?? null) : null,
        answer: end && (end.tag.includes(".") ? null : end.tag),
      };
    });
}

function readProgress(
  drawing: RunDrawing,
  actor: RunActor,
  actors: readonly RunActor[],
): ChartProgress {
  const { blueprint } = drawing;
  const runsProgram = (state: string, program: string) =>
    getProgramsOf(blueprint, state).some(({ name }) => name === program);
  const entered = new Map<string, number>();
  const failures = new Map<string, NonNullable<ActiveState["failure"]>>();
  const moves: Move[] = [];
  const visits = new Map<string, number>();
  const enter = (id: string, at: number) => {
    for (const state of listEntered(blueprint, id)) {
      entered.set(state, at);
      visits.set(state, (visits.get(state) ?? 0) + 1);
    }
  };
  enter(blueprint.initial, actor.startedAt);
  let before = new Map<string, JsonObject>([...visits.keys()].map((state) => [state, {}]));

  const accepted = actor.log.filter(({ refusal }) => refusal === null);
  for (const command of accepted) {
    const { seq, at, sender, tag, payload } = command;
    const after = readActive(blueprint, command.state);
    const stuckPage = actors.find(({ id }) => id === sender)?.stuckPage ?? null;
    const move = { seq, at, tag, payload, stuckPage };
    const findStarted = (program: string | undefined): Pick<Move, "started" | "tries"> => {
      const started =
        actors.find((one) => one.program === program && one.id.startsWith(`${actor.id}/${seq}.`)) ??
        null;
      const each = started && getEach(blueprint, program);
      if (!each) return { started };
      const tries = listTries(started, each, actors);
      return { started: tries.at(-1)?.actor ?? null, tries };
    };
    const again = blueprint.programs.find(({ name }) => getTryAgainTag(name) === tag)?.name;
    if (again !== undefined) {
      for (const [state, data] of after) {
        if (!runsProgram(state, again)) continue;
        moves.push({
          ...move,
          from: state,
          to: state,
          transition: null,
          branches: [],
          isUpdate: false,
          data,
          ...findStarted(again),
        });
        failures.delete(state);
        entered.set(state, at);
      }
    }
    const taken = again === undefined ? findTaken(blueprint, before, tag) : [];
    for (const { id, from, on, branches } of taken) {
      const possible = branches.filter(({ to }) => after.has(resolveEntry(blueprint, to)));
      const [first] = possible;
      if (first === undefined) continue;
      const to = resolveEntry(blueprint, first.to);
      const isUpdate = from === to && possible.every(({ starts }) => starts === undefined);
      moves.push({
        ...move,
        from,
        to,
        transition: id,
        branches: possible,
        isUpdate,
        data: after.get(to)!,
        ...findStarted(first.starts),
      });
      if (on.type === "stop" && isUpdate && !isDone(blueprint, on.program, tag))
        failures.set(to, { program: on.program, error: readError(tag, payload) });
      if (!isUpdate) {
        failures.delete(from);
        failures.delete(to);
        enter(first.to, at);
      }
    }
    for (const state of failures.keys()) if (!after.has(state)) failures.delete(state);
    before = after;
  }

  const active = [...readActive(blueprint, actor.state)].map(([state, data]): ActiveState => {
    const run = actor.runs.find(({ program }) => runsProgram(state, program));
    const failure = failures.get(state);
    const entries = getEach(blueprint, run?.program)
      ? actors.filter((one) => getStarter(one) === run?.id)
      : [];
    return {
      state,
      data,
      enteredAt: entered.get(state) ?? actor.startedAt,
      ...(run && { working: { program: run.program, run: entries.at(-1)?.id ?? run.id } }),
      ...(failure && !run && { failure }),
    };
  });
  return { actor, drawing, active, moves, visits };
}

/** Whether work ended as it should: without an answer, if it has none to give. */
const isDone = ({ programs }: Blueprint, program: string, tag: string) =>
  tag === `${program}.Ended` && programs.find(({ name }) => name === program)?.emits.length === 0;

/**
 * The drawings of a run with what happened in each, by the id of its actor. The run's own comes
 * first, and each before those that its steps started.
 */
export function readRun(drawing: RunDrawing, actors: readonly RunActor[]) {
  const charts = new Map<string, ChartProgress>();
  /** The actors that go through a list, which have no drawing: those that work for an entry do. */
  const lists = new Map<string, { readonly drawing: RunDrawing; readonly count: number }>();
  for (const actor of actors) {
    const starter = getStarter(actor);
    const parent = charts.get(starter);
    const list = lists.get(starter);
    if (list) {
      const nth = actors.filter((one) => getStarter(one) === starter).indexOf(actor) + 1;
      const place = { nth, most: list.count };
      charts.set(actor.id, { ...readProgress(list.drawing, actor, actors), place });
      continue;
    }
    const name = actor.program ?? undefined;
    const own = name === undefined ? drawing : getDrawing(parent?.drawing.programs[name]);
    if (!own) continue;
    const each = parent && getEach(parent.drawing.blueprint, name);
    if (each) lists.set(actor.id, { drawing: own, count: countEntries(actor, each) });
    else charts.set(actor.id, readProgress(own, actor, actors));
  }
  return charts;
}
/** How many entries it goes through at most, by what it was started with. */
function countEntries({ log }: RunActor, { of, atMost }: Each) {
  const input = log[0]?.payload;
  const entries = isObject(input) ? input[of] : undefined;
  return Math.min(atMost, Array.isArray(entries) ? entries.length : 0);
}
const getDrawing = (program: RunProgram | undefined) =>
  program?.type === "statechart" ? program.drawing : undefined;

/** Whether something is so of the step itself, not only of the steps at the same time inside it. */
export const hasOwnNews = (
  { drawing }: ChartProgress,
  { state, working, failure }: ActiveState,
): boolean =>
  working !== undefined || failure !== undefined || !findState(drawing.blueprint, state).isParallel;

/** The messages from outside that lead on from an active step, or from one around it. */
export function listAwaited(progress: ChartProgress, state: string): readonly BlueprintMessage[] {
  const { blueprint } = progress.drawing;
  const steps = progress.active.filter((step) => hasOwnNews(progress, step));
  const findActive = (id: string) =>
    steps.find((step) => getAround(blueprint, step.state).includes(id))?.state;
  const awaited = new Set(
    blueprint.transitions.flatMap(({ from, all = [], on }) =>
      on.type === "message" &&
      on.after === undefined &&
      !isAnswer(blueprint, from, on.message) &&
      all.every((id) => findActive(id) !== undefined) &&
      // Of steps at the same time, the first asks for what leads on from all of them.
      findActive(from) === state
        ? [on.message]
        : [],
    ),
  );
  return blueprint.messages.filter(({ name }) => awaited.has(name));
}
const getAround = (blueprint: Blueprint, id: string | null): readonly string[] =>
  id === null ? [] : [id, ...getAround(blueprint, findState(blueprint, id).parent)];

/** How a run stands, from what happened in its drawings. */
export function getRunStatus(charts: ReadonlyMap<string, ChartProgress>): ChartRunStatus {
  const [root] = charts.values();
  if (!root) return "running";
  const { stop, isAtEnd } = root.actor;
  if (stop !== null && stop._tag !== "Ended") return stop._tag === "Failed" ? "failed" : "stopped";
  if (isAtEnd) return "completed";
  const open = [...charts.values()].filter(({ actor }) => actor.stop === null && !actor.isAtEnd);
  const steps = open.flatMap((progress) => progress.active.map((step) => ({ progress, step })));
  if (steps.some(({ step }) => step.failure !== undefined)) return "stuck";
  const isAt = (
    { progress, step }: (typeof steps)[number],
    ...types: readonly RunProgram["type"][]
  ) =>
    types.some(
      (type) => type === (step.working && progress.drawing.programs[step.working.program]?.type),
    );
  if (steps.some((one) => isAt(one, "code", "agent", "browser"))) return "running";
  // Where only time has to pass, nobody is asked for anything.
  return steps.some(
    (one) => isAt(one, "user") || listAwaited(one.progress, one.step.state).length > 0,
  )
    ? "waiting"
    : "running";
}
