/**
 * Handles one command, and everything it causes in the charts under the actor and above it, as a
 * plain function: the host saves what it returns, then does the work.
 */
import type * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  Accepted,
  Cancelled,
  Ended,
  Failed,
  isAtEnd,
  isInstruction,
  type ProgramEvent,
  reaches,
  Refused,
  type Reply,
  type State,
  type Statechart,
  stateConstructor,
  stopTag,
} from "./core.ts";
import { errorText } from "./guest.ts";
import type { Programs, StartedRun } from "./programs.ts";
import {
  decodeJson,
  encodeActor,
  encodeJson,
  encodeState,
  type LiveActor,
  parentOf,
  type SavedCommand,
  type SavedStop,
} from "./saved.ts";
import {
  checkDeclared,
  declares,
  initialSnapshot,
  type Run,
  type Sender,
  step,
  type Step,
  stopOf,
} from "./step.ts";

/**
 * Thrown by a reducer whose code runs elsewhere, as long as its answer isn't here. Nothing is kept of
 * the command, which is handled again once `decide` is done.
 */
export class Undecided extends Error {
  readonly decide: Effect.Effect<void>;
  constructor(decide: Effect.Effect<void>) {
    super("The next state isn't decided yet.");
    this.decide = decide;
  }
}

/** An accepted command, or one the chart crashed on, as `save` sees it. */
export type SavedChange = {
  readonly actor: string;
  readonly chart: string;
  readonly version: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly tag: string;
  readonly payload: unknown;
  /** The chart threw this. The actor has failed, and `after` is `before`. */
  readonly crash?: string;
  /** No command: the chart that started this one left it, or it was stopped. `after` is `before`. */
  readonly isCancelled?: true;
};

export type Work =
  | { readonly type: "start"; readonly run: StartedRun }
  | {
      readonly type: "send";
      readonly run: string;
      readonly message: Parameters<Programs["send"]>[1];
    }
  | { readonly type: "stop"; readonly run: string };

/** What whoever watches the actor sees of a command: the state after it, or the chart's crash. */
export type Seen = {
  readonly actor: string;
  readonly seq: number;
  readonly state: unknown;
  readonly crash?: string | undefined;
};

export type Pending = {
  readonly actor: string;
  readonly id: string;
  readonly version: string;
  readonly tag: string;
  readonly sender: Sender;
  /** Of a program's message: the last message the program had received. */
  readonly after?: string | undefined;
} & ({ readonly json: Schema.Json } | { readonly payload: unknown });

export function programOf({ programs }: Statechart, id: string) {
  return (programs as Readonly<Record<string, unknown>> | undefined)?.[id];
}
const isChart = (implementation: unknown): implementation is Statechart =>
  typeof implementation === "object" && implementation !== null && "reduce" in implementation;

/** The engine's own command ids have a slash, so nobody else's can take one of them. */
export const startIdOf = (actor: string) => `${actor}/start`;

export const newActor = (
  { id, name, version }: Pick<LiveActor, "id" | "name" | "version">,
  chart: Statechart,
  state: unknown,
  now: number,
): LiveActor => ({
  id,
  name,
  version,
  chart,
  seq: 0,
  commits: 0,
  stop: null,
  snapshot: initialSnapshot(chart, state, now),
});

/**
 * Whose message it is. What a remote program says right after it received an instruction is that
 * instruction's answer, if the instruction declares it. Anything else is the program's own.
 */
function senderOf({ chart, snapshot }: LiveActor, { sender, after, tag }: Pending): Sender {
  if (sender.type !== "run" || sender.hasStopped || after === undefined) return sender;
  // Only instructions have the id of a run. What a chart passes on has the number of a command.
  if (!/\.\d+$/.test(after)) return sender;
  const remote = snapshot.runs.find(({ id }) => id === sender.id)?.program.definition.id;
  const named = snapshot.runs.find(({ id }) => id === after);
  // The code chose what it names, and it can't speak for another program.
  if (named && named.remote !== sender.id) return sender;
  // One that isn't active was left already, and which one it was isn't known anymore.
  const instructions = named
    ? [named.program]
    : chart.definition.transitions.flatMap(({ triggers }) => {
        if (!triggers) return [];
        const implementation = programOf(chart, triggers.definition.id);
        return isInstruction(implementation) && implementation.remote === remote ? [triggers] : [];
      });
  return instructions.some(({ definition }) => declares(definition.outgoing, tag))
    ? { ...sender, id: after }
    : sender;
}

/** The schema of the message, by who sent it. */
function payloadSchema({ chart, snapshot }: LiveActor, tag: string, sender: Sender) {
  const { definition } = chart;
  if (sender.type === "start") return definition.input ?? Schema.Void;
  if (sender.type !== "run")
    return definition.messages.messages.find(({ type }) => type === tag)?.payload;
  const program = snapshot.runs.find(({ id }) => id === sender.id)?.program;
  if (!program) return undefined;
  return sender.hasStopped
    ? stopOf(program, tag)
    : program.definition.outgoing?.messages.find(({ type }) => type === tag)?.payload;
}

type Opened = { readonly run: Run } & (
  | { readonly type: "code"; readonly implementation: unknown; readonly input: unknown }
  | { readonly type: "chart"; readonly child: LiveActor; readonly input: unknown }
  | {
      readonly type: "instruction";
      readonly remote: string | null;
      readonly message: ProgramEvent;
    }
);

/** What a started program is: code, a chart, or an instruction for a program that already runs. */
function open(
  { chart, version }: LiveActor,
  { snapshot }: Step,
  { input, ...run }: Step["started"][number],
  now: number,
): Opened {
  const name = run.program.definition.id;
  const implementation = programOf(chart, name);
  if (isInstruction(implementation)) {
    // Its program belongs to a state around the step, so it stays while the steps change.
    const remote = snapshot.runs.find(
      ({ program, state }) =>
        program.definition.id === implementation.remote && reaches(state, run.state),
    );
    const message = { tag: implementation.tag, payload: input };
    checkDeclared(remote?.program.definition.incoming, message, "instruction");
    return { type: "instruction", run, remote: remote?.id ?? null, message };
  }
  if (!isChart(implementation)) return { type: "code", run, implementation, input };
  const child = newActor(
    { id: run.id, name, version },
    implementation,
    implementation.definition.initial.make({}),
    now,
  );
  return { type: "chart", run, child, input };
}

/** The actors of a tree as they change, with what that leaves to do. */
function trackChanges(actors: Map<string, LiveActor>) {
  const changes: SavedChange[] = [];
  const work: Work[] = [];
  const changed = new Set<string>();
  const put = (actor: LiveActor) => {
    actors.set(actor.id, actor);
    changed.add(actor.id);
  };

  /** Stops a run: a chart takes its own programs with it. */
  const stopRun = ({ id, remote }: Pick<Run, "id" | "remote">, stop: SavedStop) => {
    if (remote !== undefined) return;
    const child = actors.get(id);
    if (!child) return void work.push({ type: "stop", run: id });
    if (child.stop) return;
    const { name, version, snapshot } = child;
    for (const run of snapshot.runs) stopRun(run, { _tag: "Cancelled" });
    put({ ...child, stop, snapshot: { ...snapshot, runs: [], timers: [] } });
    if (stop._tag !== "Cancelled") return;
    changes.push({
      actor: id,
      chart: name,
      version,
      before: snapshot.state,
      after: snapshot.state,
      tag: stopTag(name, Cancelled),
      payload: undefined,
      isCancelled: true,
    });
  };

  const encodeChanged = () => [...changed].map((id) => encodeActor(actors.get(id)!));
  return { changes, work, put, stopRun, encodeChanged };
}

/** Stops an actor from outside, with all that works for it. */
export function cancel(actors: Map<string, LiveActor>, id: string) {
  const { changes, work, stopRun, encodeChanged } = trackChanges(actors);
  stopRun({ id }, { _tag: "Cancelled" });
  return { actors: encodeChanged(), changes, work };
}

export function settle(actors: Map<string, LiveActor>, first: Pending, now: number) {
  const { changes, work, put, stopRun, encodeChanged } = trackChanges(actors);
  const queue: Pending[] = [first];
  const commands: SavedCommand[] = [];
  const seen: Seen[] = [];

  const tellStopped = (
    actor: string,
    run: string,
    program: string,
    version: string,
    stop: object,
  ) =>
    queue.push({
      actor,
      id: `${run}/stopped`,
      version,
      tag: stopTag(program, stateConstructor(stop) as State),
      payload: stop,
      sender: { type: "run", id: run, hasStopped: true },
    });

  /** Ends an actor, and tells the chart that started it. */
  const finish = ({ id, name, version }: LiveActor, stop: Ended | Failed) => {
    stopRun(
      { id },
      stop._tag === "Failed" ? { _tag: "Failed", error: stop.error } : { _tag: stop._tag },
    );
    const parent = parentOf(id);
    if (parent !== undefined) tellStopped(parent, id, name, version, stop);
  };

  /** A chart that another one started stops where nothing can happen anymore. */
  const finishIfAtEnd = (id: string) => {
    const actor = actors.get(id)!;
    const { state, runs } = actor.snapshot;
    const programs = runs.map(({ program }) => program);
    if (actor.stop || !isAtEnd(actor.chart.definition, state, programs)) return;
    // A program written as a chart fails by going to `Failed`, as code does by failing.
    finish(actor, stateConstructor(state) === Failed ? (state as Failed) : new Ended());
  };

  const handle = (command: Pending): { readonly reply: Reply; readonly crash?: string } => {
    const actor = actors.get(command.actor)!;
    const { chart, name, version, snapshot } = actor;
    const { tag } = command;
    const seq = actor.seq + 1;
    const parent = parentOf(actor.id);
    const sender = senderOf(actor, command);
    const schema = payloadSchema(actor, tag, sender);
    const json =
      "json" in command ? command.json : schema ? encodeJson(schema, command.payload) : null;
    const record = (state: Schema.Json, refusal: string | undefined) =>
      commands.push({
        actor: actor.id,
        seq,
        id: command.id,
        sender: sender.type === "run" ? sender.id : sender.type,
        version: command.version,
        tag,
        payload: json,
        refusal: refusal ?? null,
        state,
        at: now,
      });
    const refuse = (reason: string) => {
      put({ ...actor, seq });
      record(encodeState(chart, snapshot.state), reason);
      return { reply: new Refused({ reason }) };
    };

    if (actor.stop) return refuse(`"${name}" has stopped.`);
    if (command.version !== version)
      return refuse(`The message is from version "${command.version}", not "${version}".`);
    let payload = "payload" in command ? command.payload : undefined;
    if ("json" in command && schema) {
      const decoded = decodeJson(schema, json);
      if (decoded._tag === "Failure") return refuse("The data doesn't fit the message.");
      payload = decoded.value;
    }

    // All that the chart's own code can break is done here, before anything is kept.
    const decided = Result.try({
      try: () => {
        const runId = (index: number) => `${actor.id}/${seq}.${index}`;
        const next = step(chart, snapshot, { tag, payload, sender }, { now, runId });
        const isHeard =
          parent !== undefined &&
          next.emitted !== undefined &&
          checkDeclared(chart.definition.outgoing, next.emitted, "program");
        return {
          next,
          state: encodeState(chart, next.snapshot.state),
          emitted: isHeard ? next.emitted : undefined,
          started: next.started.map((run) => open(actor, next, run, now)),
        };
      },
      catch: (error) => {
        if (error instanceof Undecided) throw error;
        return errorText(error);
      },
    });
    const change = { actor: actor.id, chart: name, version, before: snapshot.state, tag, payload };
    if (Result.isFailure(decided)) {
      // A chart that breaks its own rules has failed, like a program that throws.
      const crash = decided.failure;
      const { reply } = refuse(crash);
      changes.push({ ...change, after: snapshot.state, crash });
      seen.push({ actor: actor.id, seq, state: snapshot.state, crash });
      finish(actors.get(actor.id)!, new Failed({ error: crash }));
      return { reply, crash };
    }

    const { next, state, emitted, started } = decided.success;
    const remotes = new Map(
      started.flatMap((one) => (one.type === "instruction" ? [[one.run.id, one.remote]] : [])),
    );
    const runs = next.snapshot.runs.map((run) => {
      const remote = remotes.get(run.id);
      return remote === undefined ? run : { ...run, remote };
    });
    put({ ...actor, seq, snapshot: { ...next.snapshot, runs } });
    record(state, next.refusal);
    if (next.refusal === undefined) {
      changes.push({ ...change, after: next.snapshot.state });
      seen.push({ actor: actor.id, seq, state: next.snapshot.state });
    }

    const own =
      parent === undefined
        ? undefined
        : actors.get(parent)?.snapshot.runs.find(({ id }) => id === actor.id);
    // Its answers belong to the last message it took, also those it gives later.
    const after = sender.type === "outside" ? command.id : own?.after;
    if (own && parent !== undefined && sender.type === "outside") {
      const giver = actors.get(parent)!;
      const { runs } = giver.snapshot;
      if (next.refusal === undefined) {
        const heard = runs.map((run) => (run === own ? { ...own, after: command.id } : run));
        put({ ...giver, snapshot: { ...giver.snapshot, runs: heard } });
      } else {
        const instruction = runs.find(({ id, remote }) => id === command.id && remote === own.id);
        const error = next.refusal;
        if (instruction)
          tellStopped(
            parent,
            command.id,
            instruction.program.definition.id,
            version,
            new Failed({ error }),
          );
      }
    }

    /** Passes a message on to a program that runs. */
    const pass = (run: string, id: string, message: ProgramEvent) => {
      if (actors.has(run))
        queue.push({ ...message, actor: run, id, version, sender: { type: "outside" } });
      else work.push({ type: "send", run, message: { ...message, id } });
    };
    for (const { run, message } of next.forwarded) pass(run.id, `${actor.id}/${seq}`, message);
    if (emitted && parent !== undefined)
      queue.push({
        ...emitted,
        actor: parent,
        id: `${actor.id}/${seq}`,
        version,
        sender: { type: "run", id: actor.id, hasStopped: false },
        after,
      });
    for (const run of next.stopped) stopRun(run, { _tag: "Cancelled" });
    for (const one of started) {
      const { id, program } = one.run;
      if (one.type === "code") {
        const { implementation, input } = one;
        work.push({
          type: "start",
          run: {
            id,
            actor: actor.id,
            chart: name,
            version,
            definition: program.definition,
            implementation,
            input,
          },
        });
      } else if (one.type === "chart") {
        put(one.child);
        const { start } = one.child.chart.definition;
        if (start === undefined) finishIfAtEnd(id);
        else
          queue.push({
            actor: id,
            id: startIdOf(id),
            version,
            tag: start,
            payload: one.input,
            sender: { type: "start" },
          });
      } else if (one.remote !== null) pass(one.remote, id, one.message);
      else {
        const error = `"${program.definition.id}" has no program around it to instruct.`;
        tellStopped(actor.id, id, program.definition.id, version, new Failed({ error }));
      }
    }
    if (sender.type === "run") {
      for (const { id, program, remote } of runs) {
        // Its first answer ends an instruction, and so does the end of the program it was given to.
        const isAnswered = id === sender.id && remote !== undefined && !sender.hasStopped;
        if (isAnswered) tellStopped(actor.id, id, program.definition.id, version, new Ended());
        else if (sender.hasStopped && remote === sender.id)
          tellStopped(actor.id, id, program.definition.id, version, payload as object);
      }
    }
    if (parent !== undefined) finishIfAtEnd(actor.id);
    return {
      reply:
        next.refusal === undefined
          ? new Accepted({ state: next.snapshot.state })
          : new Refused({ reason: next.refusal }),
    };
  };

  const result = handle(queue.shift()!);
  for (let next = queue.shift(); next; next = queue.shift()) handle(next);
  return {
    actors: encodeChanged(),
    commands,
    changes,
    work,
    seen,
    ...result,
  };
}
