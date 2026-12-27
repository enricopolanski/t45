/** What is saved of an actor, how it's written and read back, and what a place to save it must do. */
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { isAtEnd, type State, type Statechart, stateConstructor } from "./core.ts";
import type { Snapshot } from "./step.ts";

/** How an actor stopped: one of the four ways a program can. */
export type SavedStop = { readonly _tag: string; readonly error?: string };
/** `region` leads from the actor's state to the active state it belongs to. */
type SavedRun = {
  readonly id: string;
  readonly region: readonly string[];
  readonly program: string;
  /** Two transitions may start the same program and pass on different messages. */
  readonly forward?: readonly string[];
  readonly remote?: string | null;
  readonly after?: string;
};
type SavedTimer = {
  readonly region: readonly string[];
  readonly tag: string;
  readonly dueAt: number;
};

export type SavedActor = {
  /** A chart that another one started has the id of its run: its parent's id, then `/<seq>.<n>`. */
  readonly id: string;
  /** The chart's id. Of one that another chart started, the program it implements. */
  readonly chart: string;
  readonly version: string;
  readonly state: Schema.Json;
  readonly runs: readonly SavedRun[];
  readonly timers: readonly SavedTimer[];
  /** How many commands it has received. */
  readonly seq: number;
  /** On the root: how many times its tree was saved. Orders the work after the commits. */
  readonly commits: number;
  /** Nothing can happen to it anymore. */
  readonly isAtEnd: boolean;
  readonly stop: SavedStop | null;
};

export type SavedCommand = {
  readonly actor: string;
  readonly seq: number;
  readonly id: string;
  /** `outside`, `start`, `timer`, or the id of the run that sent it. */
  readonly sender: string;
  readonly version: string;
  readonly tag: string;
  readonly payload: Schema.Json;
  /** Why it wasn't accepted. */
  readonly refusal: string | null;
  /** The state after it. */
  readonly state: Schema.Json;
  readonly at: number;
};

export interface ActorStorage<R = never> {
  /**
   * Alone with this tree: reads it, saves all that `change` returns or nothing, then runs `after`,
   * also when the caller is interrupted meanwhile. The tree is the root and the charts under it.
   * Those that stopped may be left out, except the root, the actor the command is for and those
   * between them.
   * Inside a caller's transaction, `after` waits for the caller's commit and is dropped on its rollback.
   */
  readonly commit: <A, R2>(
    root: string,
    command: { readonly actor: string; readonly id: string } | undefined,
    change: (saved: {
      readonly actors: readonly SavedActor[];
      readonly handled: SavedCommand | undefined;
    }) => Effect.Effect<
      {
        /** The root comes first. */
        readonly actors: readonly SavedActor[];
        readonly commands: readonly SavedCommand[];
        readonly result: A;
      },
      never,
      R2
    >,
    /** Runs after the rows are written, in the same transaction. */
    save: (result: A) => Effect.Effect<void, never, R2>,
    after: (result: A) => Effect.Effect<void, never, R2>,
  ) => Effect.Effect<A, never, R | R2>;
  readonly get: (actor: string) => Effect.Effect<SavedActor | undefined, never, R>;
  readonly history: (actor: string) => Effect.Effect<readonly SavedCommand[], never, R>;
  /** Actors of a chart that can still do something, oldest first. */
  readonly listOpen: (chart: string) => Effect.Effect<readonly SavedActor[], never, R>;
  /** Actors that haven't stopped with a timer due by then, earliest first. */
  readonly listDue: (by: number) => Effect.Effect<readonly SavedActor[], never, R>;
  /** Actors that haven't stopped with a program running. */
  readonly listRunning: Effect.Effect<readonly SavedActor[], never, R>;
  /** The earliest timer of the actors that haven't stopped, without those in `except`. */
  readonly nextTimerAt: (except: readonly string[]) => Effect.Effect<number | undefined, never, R>;
  /** Stops the open actors of another build; their state, runs and timers stay as saved. */
  readonly stopOtherCode: (code: string) => Effect.Effect<void, never, R>;
}

/** The version of an actor: that of the code, and of what was edited in T45 if the chart reads it. */
export const versionOf = (code: string, definition?: string) =>
  definition === undefined ? code : `${code}/${definition}`;
export const isOfCode = (version: string, code: string) =>
  version === code || version.startsWith(`${code}/`);

export const parentOf = (id: string) =>
  id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : undefined;
export const rootOf = (id: string) => id.split("/", 1)[0]!;

const codecs = new WeakMap<object, Schema.Codec<unknown, Schema.Json>>();
function jsonOf(schema: Schema.Top) {
  const known = codecs.get(schema);
  if (known) return known;
  const codec = Schema.toCodecJson(schema) as unknown as Schema.Codec<unknown, Schema.Json>;
  codecs.set(schema, codec);
  return codec;
}
export const encodeJson = (schema: Schema.Top, value: unknown) =>
  Schema.encodeSync(jsonOf(schema))(value);
export const decodeJson = (schema: Schema.Top, json: Schema.Json) =>
  Schema.decodeExit(jsonOf(schema))(json);

const stateSchemas = new WeakMap<State, Schema.Top>();
/** Saved states are read back by their name, so within one region a name means one state. */
function stateSchema(root: State): Schema.Top {
  const known = stateSchemas.get(root);
  if (known) return known;
  const states = (state: State): State[] =>
    state.definition.type === "compound"
      ? [state, ...state.definition.states.flatMap(states)]
      : [state];
  const all = [...new Set(states(root))];
  const names = all.map(({ definition }) => definition.id);
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice !== undefined) throw new Error(`Two states are called "${twice}": it can't be saved.`);
  const schema = Schema.Union(all);
  stateSchemas.set(root, schema);
  return schema;
}

/** JSON has no `undefined`, so a field of any type that was given nothing holds null. */
export function withNulls(value: unknown): unknown {
  const state = stateConstructor(value) as State & { readonly fields: Schema.Struct.Fields };
  const { definition, fields } = state;
  const held = value as Readonly<Record<string, unknown>>;
  const updates: Record<string, unknown> = {};
  for (const [name, { ast }] of Object.entries(fields))
    if (ast._tag === "Unknown" && name in held && held[name] === undefined) updates[name] = null;
  if (definition.type === "parallel")
    for (const { definition: region } of definition.states) {
      const inner = withNulls(held[region.id]);
      if (inner !== held[region.id]) updates[region.id] = inner;
    }
  return Object.keys(updates).length ? state.make({ ...held, ...updates }) : value;
}
export const encodeState = ({ definition }: Statechart, state: unknown) =>
  encodeJson(stateSchema(definition.state), withNulls(state));
export const decodeState = ({ definition }: Statechart, state: Schema.Json) =>
  Schema.decodeSync(jsonOf(stateSchema(definition.state)))(state);

function regionOf(value: unknown, target: State): readonly string[] | undefined {
  const { definition } = stateConstructor(value) as State;
  if (stateConstructor(value) === target) return [];
  if (definition.type !== "parallel") return undefined;
  for (const { definition: region } of definition.states) {
    const path = regionOf((value as Record<string, unknown>)[region.id], target);
    if (path) return [region.id, ...path];
  }
}
const stateAt = (value: unknown, region: readonly string[]) =>
  stateConstructor(
    region.reduce((inner, id) => (inner as Record<string, unknown>)[id], value),
  ) as State;

/** An actor with its chart, as the engine works with it. */
export type LiveActor = Pick<SavedActor, "id" | "version" | "seq" | "commits" | "stop"> & {
  readonly name: string;
  readonly chart: Statechart;
  readonly snapshot: Snapshot;
};

export function decodeActor(chart: Statechart, saved: SavedActor): LiveActor {
  const { id, version, seq, commits, stop, runs, timers } = saved;
  const state = decodeState(chart, saved.state);
  const programs = new Map(
    chart.definition.transitions.flatMap(({ triggers }) =>
      triggers ? [[triggers.definition.id, triggers.definition] as const] : [],
    ),
  );
  return {
    id,
    name: saved.chart,
    version,
    chart,
    seq,
    commits,
    stop,
    snapshot: {
      state,
      runs: runs.map(({ id, region, program, forward, remote, after }) => ({
        id,
        state: stateAt(state, region),
        program: { definition: programs.get(program)!, ...(forward && { forward }) },
        ...(remote !== undefined && { remote }),
        ...(after !== undefined && { after }),
      })),
      timers: timers.map(({ region, ...timer }) => ({ ...timer, state: stateAt(state, region) })),
    },
  };
}

export function encodeActor({ chart, name, snapshot, ...actor }: LiveActor): SavedActor {
  const { state, runs, timers } = snapshot;
  const programs = runs.map(({ program }) => program);
  return {
    ...actor,
    chart: name,
    state: encodeState(chart, state),
    runs: runs.map(({ id, state: at, program: { definition, forward }, remote, after }) => ({
      id,
      region: regionOf(state, at)!,
      program: definition.id,
      ...(forward && { forward }),
      ...(remote !== undefined && { remote }),
      ...(after !== undefined && { after }),
    })),
    timers: timers.map(({ state: at, ...timer }) => ({ ...timer, region: regionOf(state, at)! })),
    isAtEnd: actor.stop !== null || isAtEnd(chart.definition, state, programs),
  };
}
