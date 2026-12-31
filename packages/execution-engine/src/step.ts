/**
 * What one command does to one actor, as a plain function: the state after it, the programs to start
 * or stop, the timers that wait and the messages to pass on. It does none of it. Every host, in
 * memory or saved, decides here and only here, so a chart means the same in all of them.
 */
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";

import {
  activeStates,
  Cancelled,
  Ended,
  Failed,
  Lost,
  type MessageGroup,
  noTransition,
  type ProgramEvent,
  type State,
  type Statechart,
  stateConstructor,
  stopTag,
  type TransitionEdge,
} from "./core.ts";

type Invocation = NonNullable<TransitionEdge["triggers"]>;

/** A started program. It belongs to an active state, and leaving that state stops it. */
export type Run = {
  readonly id: string;
  readonly state: State;
  readonly program: Invocation;
  /** Of an instruction: the run of the program it was given to, or null if there is none. */
  readonly remote?: string | null;
  /** Of a program written as a chart: the last message it took. */
  readonly after?: string;
};
/** A message its state waits for. Leaving the state forgets it. */
export type Timer = { readonly state: State; readonly tag: string; readonly dueAt: number };

/** All of an actor that has to survive a restart. */
export type Snapshot = {
  readonly state: unknown;
  readonly runs: readonly Run[];
  readonly timers: readonly Timer[];
};

export type Sender =
  /** A person, a webhook or another chart: only the messages the actor declares. */
  | { readonly type: "outside" }
  /** The engine, with the input: a chart's private start message. */
  | { readonly type: "start" }
  | { readonly type: "timer"; readonly timer: Timer }
  /** The program, or the engine telling how it stopped. */
  | { readonly type: "run"; readonly id: string; readonly hasStopped: boolean };

export type Step = {
  /** Why the command was refused. The state is unchanged then. */
  readonly refusal: string | undefined;
  readonly snapshot: Snapshot;
  readonly started: readonly (Run & { readonly input: unknown })[];
  readonly stopped: readonly Run[];
  readonly forwarded: readonly { readonly run: Run; readonly message: ProgramEvent }[];
  readonly emitted: ProgramEvent | undefined;
};

export const declares = (group: MessageGroup | undefined, tag: string) =>
  group?.messages.some(({ type }) => type === tag) ?? false;

/** The way of stopping that this message reports. */
export const stopOf = (program: Invocation, tag: string) =>
  [Ended, Failed, Cancelled, Lost].find((state) => stopTag(program.definition.id, state) === tag);

/** Whether the group has this message. One with the wrong payload is its sender's own failure. */
export function checkDeclared(
  group: MessageGroup | undefined,
  { tag, payload }: ProgramEvent,
  what: string,
) {
  const message = group?.messages.find(({ type }) => type === tag);
  if (message && !Schema.is(message.payload)(payload))
    throw new Error(`Invalid ${what} message "${tag}".`);
  return message !== undefined;
}

/** Only what the program declares, not everything its state has. */
function inputOf({ definition: { input } }: Invocation, state: unknown) {
  if (!input) return undefined;
  return Schema.decodeUnknownSync(Schema.toType(input) as Schema.Codec<unknown>)(state);
}

/** The regions whose state differs between two values of the same parallel state. */
function* movedRegions(before: unknown, after: unknown): Generator<unknown> {
  const from = stateConstructor(before) as State;
  if (from !== stateConstructor(after)) yield after;
  else if (from.definition.type === "parallel") {
    for (const { definition } of from.definition.states) {
      const region = (value: unknown) => (value as Record<string, unknown>)[definition.id];
      yield* movedRegions(region(before), region(after));
    }
  }
}

/** The timers that start when `value` is entered. A branching reducer still gets one message. */
function timersOf({ definition }: Statechart, value: unknown, now: number): Timer[] {
  return [...activeStates(value)].flatMap(({ state }) => {
    const waits = new Map<string, Timer>();
    for (const { from, all, tag, after } of definition.transitions) {
      if (after === undefined || !(all ?? [from]).includes(state)) continue;
      // The clock reads whole milliseconds: a deadline between two would never be reached exactly.
      const dueAt = Math.ceil(now + Duration.toMillis(after));
      waits.set(`${dueAt} ${tag}`, { state, tag, dueAt });
    }
    return [...waits.values()];
  });
}

export function initialSnapshot(chart: Statechart, state: unknown, now: number): Snapshot {
  return { state, runs: [], timers: timersOf(chart, state, now) };
}

export function step(
  chart: Statechart,
  snapshot: Snapshot,
  { tag, payload, sender }: ProgramEvent & { readonly sender: Sender },
  { now, runId }: { readonly now: number; readonly runId: (index: number) => string },
): Step {
  const { definition } = chart;
  const run = sender.type === "run" ? snapshot.runs.find(({ id }) => id === sender.id) : undefined;
  const hasStopped = sender.type === "run" && sender.hasStopped;
  const nothing = { snapshot, started: [], stopped: [], forwarded: [], emitted: undefined };

  if (sender.type === "run" && !run)
    return { ...nothing, refusal: `The run "${sender.id}" isn't active.` };
  if (sender.type === "outside" && !declares(definition.messages, tag))
    return { ...nothing, refusal: `"${definition.id}" doesn't take "${tag}" from outside.` };
  // What a program sends comes from code nobody has to trust, so its contract is checked here.
  if (
    run &&
    !(hasStopped ? stopOf(run.program, tag) : declares(run.program.definition.outgoing, tag))
  )
    return { ...nothing, refusal: `"${run.program.definition.id}" doesn't declare "${tag}".` };

  // A timer that went off and a program that stopped are over, whatever the chart does with them.
  const timers = snapshot.timers.filter((one) => sender.type !== "timer" || one !== sender.timer);
  const runs = snapshot.runs.filter((one) => !hasStopped || one !== run);

  const forwarded = snapshot.runs.flatMap((one) => {
    if (sender.type === "run" || !one.program.forward?.includes(tag)) return [];
    if (sender.type === "timer" && sender.timer.state !== one.state) return [];
    const message = { tag, payload };
    checkDeclared(one.program.definition.incoming, message, "forwarded");
    return [{ run: one, message }];
  });

  const source = sender.type === "timer" ? sender.timer.state : hasStopped ? run?.state : undefined;
  const result = chart.reduce(snapshot.state, tag, payload, source);
  if (!result) {
    // Passing a command on to the program that takes it is taking it.
    const refusal = forwarded.length ? undefined : noTransition(tag, snapshot.state).reason;
    return { ...nothing, refusal, forwarded, snapshot: { ...snapshot, timers, runs } };
  }

  const active = new Map(runs.map((one) => [one.state, one]));
  let waiting = timers;
  const started: Step["started"][number][] = [];
  /** Entering a state stops the programs and timers it had, and starts its timers. */
  const enter = (value: unknown) => {
    const entered = new Set([...activeStates(value)].map(({ state }) => state));
    for (const state of entered) active.delete(state);
    waiting = [
      ...waiting.filter(({ state }) => !entered.has(state)),
      ...timersOf(chart, value, now),
    ];
  };
  for (const { rule, next } of result.steps) {
    // Updating a state's data isn't entering it, except in the regions it moves.
    if (rule.from === rule.to && !rule.triggers) {
      const before = [...activeStates(snapshot.state)].find(({ state }) => state === rule.from);
      for (const region of movedRegions(before?.value, next)) enter(region);
      continue;
    }
    enter(next);
    if (!rule.triggers) continue;
    const one: Run = { id: runId(started.length), state: rule.to, program: rule.triggers };
    active.set(rule.to, one);
    started.push({ ...one, input: inputOf(rule.triggers, next) });
  }
  const left = new Set([...activeStates(result.next)].map(({ state }) => state));
  const runsAfter = [...active.values()].filter(({ state }) => left.has(state));
  const ids = new Set(runsAfter.map(({ id }) => id));
  return {
    refusal: undefined,
    snapshot: {
      state: result.next,
      runs: runsAfter,
      timers: waiting.filter(({ state }) => left.has(state)),
    },
    started: started.filter(({ id }) => ids.has(id)),
    stopped: runs.filter(({ id }) => !ids.has(id)),
    forwarded,
    emitted: result.emitted,
  };
}
