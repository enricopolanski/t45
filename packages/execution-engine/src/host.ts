/**
 * Hosts actors: takes their commands one at a time, saves what `settle` decides, and only then
 * starts and stops programs. In memory and on a server it's this same host, with another storage
 * and another place for the programs.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import type * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  Accepted,
  Failed,
  initialActorState,
  Lost,
  Refused,
  type Reply,
  type Statechart,
  stateConstructor,
  stopTag,
} from "./core.ts";
import type { Programs, Report } from "./programs.ts";
import {
  type ActorStorage,
  decodeActor,
  decodeState,
  encodeActor,
  isOfCode,
  type LiveActor,
  parentOf,
  rootOf,
  type SavedActor,
  type SavedCommand,
} from "./saved.ts";
import {
  cancel as cancelActor,
  newActor,
  type Pending,
  programOf,
  type SavedChange,
  type Seen,
  settle,
  startIdOf,
  Undecided,
  type Work,
} from "./settle.ts";
import type { Sender } from "./step.ts";

export type { SavedChange } from "./settle.ts";

type Command = {
  readonly actor: string;
  readonly id: string;
  readonly version: string;
  readonly tag: string;
  readonly payload: Schema.Json;
};

export interface Host<R> {
  /** Starting an actor again finds it started. */
  readonly start: (actor: {
    readonly id: string;
    readonly chart: string;
    readonly version: string;
    /** To start from, with the version that produced it. Only a state of the same version will do. */
    readonly state?: { readonly version: string; readonly value: unknown };
    readonly input?: unknown;
  }) => Effect.Effect<void, never, R>;
  /** Sends a command from outside. A repeated id gets the first reply again. */
  readonly send: (command: Command) => Effect.Effect<Reply, never, R>;
  /** The same for a chart that another one started, on behalf of whoever does its work. */
  readonly sendToProgram: (command: Command) => Effect.Effect<Reply, never, R>;
  /** Stops an actor and all that works for it; false if it has stopped or is at its end. */
  readonly cancel: (actor: string) => Effect.Effect<boolean, never, R>;
  /** The state, or its saved JSON if the actor's build no longer runs. */
  readonly state: (actor: string) => Effect.Effect<unknown, never, R>;
  readonly states: (actor: string) => Stream.Stream<unknown, never, R>;
  /** Also of an actor whose build no longer runs. */
  readonly saved: (actor: string) => Effect.Effect<SavedActor | undefined, never, R>;
  readonly history: ActorStorage<R>["history"];
  /** Sends every timer that is due, earliest first, each as a command of its own. */
  readonly runDue: Effect.Effect<void, never, R>;
  /** Keeps the timers while this process lives. */
  readonly watchTimers: Effect.Effect<never, never, R>;
  /**
   * Once, before anything else is served. Actors of another build stop. Those of this one go on, and
   * hear that the programs they had running died with the server.
   */
  readonly resume: (code: string) => Effect.Effect<void, never, R>;
}

type Settled = {
  readonly actors: readonly SavedActor[];
  readonly commands: readonly SavedCommand[];
  readonly changes: readonly SavedChange[];
  readonly work: readonly Work[];
  readonly seen: readonly Seen[];
  readonly reply: Reply;
  readonly crash?: string | undefined;
};
const settled = (reply: Reply, rest?: Partial<Settled>): Settled => ({
  actors: [],
  commands: [],
  changes: [],
  work: [],
  seen: [],
  reply,
  ...rest,
});

const pauses = Schedule.min([Schedule.exponential("100 millis"), Schedule.spaced("30 seconds")]);

/** Does it until it's done, with growing pauses: the database may be away for a while. */
const untilDone = <A, R>(what: string, effect: Effect.Effect<A, never, R>) =>
  effect.pipe(
    Effect.sandbox,
    Effect.tapError((cause) => Effect.logError(`${what} failed, and is tried again.`, cause)),
    Effect.retry(pauses),
    Effect.orDie,
  );

/** What a commit leaves to do. `open` until its transaction is known to be saved. */
type Attempt = {
  readonly root: string;
  readonly number: number;
  readonly work: Effect.Effect<void>;
  phase: "open" | "saved" | "running";
};

/**
 * Work in the order of its commits, per root. Two commits can finish in the wrong order, and a stop
 * must not overtake its start. None waits: work that comes early is left to whoever does the work
 * before it.
 */
function makeOrder() {
  type Line = { next: number; readonly attempts: Map<number, Attempt> };
  const lines = new Map<string, Line>();
  const remove = (root: string, line: Line, number: number) => {
    line.attempts.delete(number);
    if (!line.attempts.size) lines.delete(root);
  };

  const advance = (root: string, line: Line): Effect.Effect<void> =>
    Effect.suspend(() => {
      const one = line.attempts.get(line.next);
      if (one?.phase !== "saved") return Effect.void;
      one.phase = "running";
      const goOn = Effect.suspend(() => {
        line.next++;
        remove(root, line, one.number);
        return advance(root, line);
      });
      return Effect.andThen(one.work, goOn);
    });

  /** Whether it may still turn out to be saved: no later attempt took its number. */
  const isOpen = (one: Attempt) =>
    one.phase === "open" && lines.get(one.root)?.attempts.get(one.number) === one;

  return {
    /**
     * Called while alone with the tree. An earlier attempt of the same number wasn't saved, or this
     * one would have the next.
     */
    expect: (one: Omit<Attempt, "phase">) => {
      const attempt: Attempt = { ...one, phase: "open" };
      const line = lines.get(one.root) ?? { next: one.number, attempts: new Map() };
      lines.set(one.root, line);
      line.attempts.set(one.number, attempt);
      return attempt;
    },
    isOpen,
    drop: (one: Attempt) => {
      if (isOpen(one)) remove(one.root, lines.get(one.root)!, one.number);
    },
    /**
     * Doing it twice does nothing. It can't be interrupted, because the program that reported may be
     * stopped by this very work.
     */
    complete: (one: Attempt) =>
      Effect.suspend(() => {
        const line = lines.get(one.root);
        if (one.phase !== "open" || !line) return Effect.void;
        one.phase = "saved";
        return advance(one.root, line);
      }).pipe(Effect.uninterruptible),
  };
}

const FIRST_PAUSE = 1000;
const LONGEST_PAUSE = 60 * 60 * 1000;

export const makeHost = Effect.fnUntraced(function* <R = never>({
  storage,
  programs: makePrograms,
  resolve,
  save,
  wakeBy,
}: {
  readonly storage: ActorStorage<R>;
  readonly programs: (report: Report) => Effect.Effect<Programs, never, Scope.Scope>;
  /** The chart as it was in that version, or nothing if this build can't run that version. */
  readonly resolve: (
    chart: string,
    version: string,
  ) => Effect.Effect<Statechart | undefined, never, R>;
  /**
   * Rows that belong to a change, in the transaction that saves it. If it fails, nothing is saved.
   * It must not send to the actor it was called for before that transaction is over.
   */
  readonly save?: (change: SavedChange) => Effect.Effect<void, never, R>;
  /** Asks for a wake-up by then, for a server that sleeps. */
  readonly wakeBy?: (at: number) => Effect.Effect<void>;
}): Effect.fn.Return<Host<R>, never, Scope.Scope | R> {
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<R>();
  const order = makeOrder();
  const watched = yield* PubSub.unbounded<Seen>();
  const timersChanged = yield* Queue.sliding<void>(1);
  /** Actors whose timers couldn't be handled, and when they're tried again. */
  const postponed = new Map<string, { readonly until: number; readonly pause: number }>();

  const nextTimerAt = Effect.suspend(() => storage.nextTimerAt([...postponed.keys()])).pipe(
    Effect.map((at) => {
      const tries = [...postponed.values()].map(({ until }) => until);
      const next = Math.min(at ?? Number.POSITIVE_INFINITY, ...tries);
      return Number.isFinite(next) ? next : undefined;
    }),
  );
  const askForWakeUp = Effect.gen(function* () {
    if (!wakeBy) return;
    const at = yield* nextTimerAt;
    if (at !== undefined) yield* wakeBy(at);
  });

  /** Never fails: the work after it has to go on. */
  const doWork = (one: Work) =>
    Effect.suspend(() => {
      if (one.type === "start") return programs.start(one.run);
      if (one.type === "send") return programs.send(one.run, one.message);
      return programs.stop(one.run);
    }).pipe(Effect.ignoreCause({ log: "Error", message: `The ${one.type} of a program died.` }));

  const finish = (attempt: Attempt) =>
    Effect.suspend(() => {
      // It can be saved, so its timers can be handled again.
      for (const id of postponed.keys()) if (rootOf(id) === attempt.root) postponed.delete(id);
      return order.complete(attempt);
    }).pipe(
      Effect.andThen(Queue.offer(timersChanged, undefined)),
      // It's saved by now, so the sender gets its reply whatever happens here.
      Effect.andThen(Effect.ignoreCause(askForWakeUp, { log: "Error" })),
    );

  /**
   * Finds out whether an attempt was saved, and finishes it if so. The answer of the database can get
   * lost, and a caller's transaction ends without telling. Either is over once this has the tree for
   * itself.
   */
  const settleOpen = (attempt: Attempt) =>
    storage
      .commit(
        attempt.root,
        undefined,
        ({ actors: saved }) => {
          const commits = saved.find(({ id }) => id === attempt.root)?.commits ?? 0;
          return Effect.succeed({ actors: [], commands: [], result: commits >= attempt.number });
        },
        () => Effect.void,
        () => Effect.void,
      )
      .pipe(
        Effect.flatMap((isNumberSaved) => {
          if (attempt.phase !== "open") return Effect.succeed(true);
          if (isNumberSaved && order.isOpen(attempt)) return Effect.as(finish(attempt), true);
          order.drop(attempt);
          return Effect.succeed(false);
        }),
      );
  /** In the background, and outside the transaction of whoever asks for it. */
  const settleLater = (attempt: Attempt) =>
    Effect.sleep("1 second").pipe(
      Effect.andThen(
        untilDone(
          `Finding out what was saved of "${attempt.root}"`,
          Effect.suspend(() => (order.isOpen(attempt) ? settleOpen(attempt) : Effect.void)),
        ),
      ),
      Effect.updateContext<never, R>(() => context),
      Effect.forkIn(scope),
    );

  type Change = (
    saved: readonly SavedActor[],
    handled: SavedCommand | undefined,
  ) => Effect.Effect<Settled, never, R>;

  /** Saves what `change` decides, then does the work. */
  const commitDecided = (
    root: string,
    command: Pick<Command, "actor" | "id"> | undefined,
    change: Change,
  ) =>
    Effect.suspend(() => {
      let attempt: Attempt | undefined;
      let decided: Settled | undefined;
      return storage
        .commit(
          root,
          command,
          ({ actors: saved, handled }) =>
            Effect.gen(function* () {
              const result = yield* change(saved, handled);
              decided = result;
              const { actors, commands, work, seen } = result;
              if (!actors.length) return { actors, commands, result };
              const before = saved.find(({ id }) => id === root);
              const after = actors.find(({ id }) => id === root) ?? before!;
              const top = { ...after, commits: (before?.commits ?? 0) + 1 };
              const all = Effect.andThen(
                Effect.forEach(work, doWork, { discard: true }),
                PubSub.publishAll(watched, seen),
              );
              attempt = order.expect({ root, number: top.commits, work: Effect.asVoid(all) });
              return { actors: [top, ...actors.filter(({ id }) => id !== root)], commands, result };
            }),
          ({ changes }) => (save ? Effect.forEach(changes, save, { discard: true }) : Effect.void),
          () => (attempt ? finish(attempt) : Effect.void),
        )
        .pipe(
          // In a caller's transaction, it isn't saved yet.
          Effect.tap(() => (attempt?.phase === "open" ? settleLater(attempt) : Effect.void)),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (!attempt || !decided) return yield* Effect.failCause(cause);
              const isSaved = yield* Effect.exit(settleOpen(attempt));
              if (Exit.isFailure(isSaved)) yield* settleLater(attempt);
              else if (isSaved.value) return decided;
              return yield* Effect.failCause(cause);
            }),
          ),
        );
    });

  /** The same, also for a change that has to wait for a reducer whose code runs elsewhere. */
  const commit = (...change: Parameters<typeof commitDecided>): Effect.Effect<Settled, never, R> =>
    commitDecided(...change).pipe(
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause);
        // Not alone with the tree meanwhile, so it may decide on another state then.
        return error instanceof Undecided
          ? Effect.andThen(error.decide, commit(...change))
          : Effect.failCause(cause);
      }),
    );

  /** The actors with their charts, or nothing if this build doesn't run them. */
  const readTree = Effect.fnUntraced(function* (saved: readonly SavedActor[], root: string) {
    const top = saved.find(({ id }) => id === root);
    const chart = top && (yield* resolve(top.chart, top.version));
    if (!chart) return undefined;
    const actors = new Map<string, LiveActor>();
    // Parents first: the chart of a child is the one its parent binds.
    for (const one of [...saved].sort((a, b) => a.id.length - b.id.length)) {
      const parent = parentOf(one.id);
      const own =
        parent === undefined
          ? chart
          : (programOf(actors.get(parent)!.chart, one.chart) as Statechart);
      actors.set(one.id, decodeActor(own, one));
    }
    return actors;
  });

  const handle = (actors: Map<string, LiveActor>, command: Pending) =>
    Effect.map(Clock.currentTimeMillis, (now) => settle(actors, command, now));

  const deliver = (
    { payload: json, ...command }: Command & { readonly after?: string | undefined },
    sender: Sender,
  ) =>
    commit(rootOf(command.actor), command, (saved, handled) =>
      Effect.gen(function* () {
        const known = saved.find(({ id }) => id === command.actor);
        if (!known) return settled(new Refused({ reason: "There is no such actor." }));
        const actors = yield* readTree(saved, rootOf(command.actor));
        const actor = actors?.get(command.actor);
        // Already handled: the same reply, and nothing else.
        if (handled) {
          if (handled.refusal !== null)
            return settled(new Refused({ reason: handled.refusal }), {
              // Only a crash stops an actor with the reason its command was refused for.
              crash: known.stop?.error === handled.refusal ? handled.refusal : undefined,
            });
          const state = actor ? decodeState(actor.chart, handled.state) : handled.state;
          return settled(new Accepted({ state }));
        }
        if (actors) return yield* handle(actors, { ...command, json, sender });
        const seq = known.seq + 1;
        const refusal = `"${known.chart}" is on version "${known.version}", which no longer runs.`;
        const at = yield* Clock.currentTimeMillis;
        return settled(new Refused({ reason: refusal }), {
          actors: [{ ...known, seq }],
          commands: [
            {
              actor: command.actor,
              seq,
              id: command.id,
              sender: sender.type === "run" ? sender.id : sender.type,
              version: command.version,
              tag: command.tag,
              payload: json,
              refusal,
              state: known.state,
              at,
            },
          ],
        });
      }),
    );

  /** One attempt to pass on what a program says, or how it stopped. */
  const tell = (run: string, { hasStopped, ...message }: Parameters<Report>[1]) =>
    deliver({ ...message, actor: parentOf(run)! }, { type: "run", id: run, hasStopped }).pipe(
      Effect.map(({ reply }) => reply),
    );
  const tellUntilSaved = (...[run, message]: Parameters<Report>) =>
    // Between two attempts, the server can stop: after a restart the chart hears that the run is lost.
    untilDone(`Saving how "${run}" stopped`, Effect.uninterruptible(tell(run, message)));

  const programs: Programs = yield* makePrograms((run, message) =>
    // Without its stop, the chart would wait for ever for a program that is over.
    (message.hasStopped ? tellUntilSaved(run, message) : tell(run, message)).pipe(
      Effect.provideContext(context),
    ),
  );

  /** Whoever caused a crash gets a defect. It's saved all the same. */
  const orCrash = ({
    reply,
    crash,
  }: {
    readonly reply: Reply;
    readonly crash?: string | undefined;
  }) => (crash === undefined ? Effect.succeed(reply) : Effect.die(new Error(crash)));

  const refuseId = Effect.succeed(
    new Refused({ reason: `The id of a command or an actor can't contain "/".` }),
  );
  const sendToProgram = (command: Command) =>
    command.id.includes("/")
      ? refuseId
      : Effect.flatMap(deliver(command, { type: "outside" }), orCrash);
  const send = (command: Command) =>
    command.actor.includes("/") ? refuseId : sendToProgram(command);

  const cancel = (id: string) =>
    commit(rootOf(id), undefined, (saved) =>
      Effect.gen(function* () {
        const known = saved.find((one) => one.id === id);
        const actors = yield* readTree(saved, rootOf(id));
        if (!known || known.stop || known.isAtEnd || !actors)
          return settled(new Refused({ reason: "It has stopped." }));
        return settled(new Accepted({ state: known.state }), cancelActor(actors, id));
      }),
    ).pipe(Effect.map(({ reply }) => reply._tag === "Accepted"));

  const start: Host<R>["start"] = ({ id, chart: name, version, state, input }) =>
    id.includes("/")
      ? Effect.die(new Error(`The id of an actor can't contain "/": "${id}".`))
      : commit(id, undefined, (saved) =>
          Effect.gen(function* () {
            if (saved.length) return settled(new Accepted({ state: undefined }));
            const chart = yield* resolve(name, version);
            if (!chart) return yield* Effect.die(new Error(`No "${name}" at "${version}".`));
            // Its data may still fit, but mean something else.
            if (state && state.version !== version)
              return yield* Effect.die(
                new Error(`The state is from version "${state.version}", not "${version}".`),
              );
            const { definition } = chart;
            const now = yield* Clock.currentTimeMillis;
            const initial = initialActorState(definition, state?.value as never);
            const actor = newActor({ id, name, version }, chart, initial, now);
            if (definition.start === undefined)
              return settled(new Accepted({ state: initial }), { actors: [encodeActor(actor)] });
            return yield* handle(new Map([[id, actor]]), {
              actor: id,
              id: startIdOf(id),
              version,
              tag: definition.start,
              payload: input,
              sender: { type: "start" },
            });
          }),
        ).pipe(Effect.flatMap(orCrash), Effect.asVoid);

  /** Sends the actor's earliest timer, if it's due. */
  const fireTimer = (id: string, now: number) =>
    commit(rootOf(id), undefined, (saved) =>
      Effect.gen(function* () {
        const actors = yield* readTree(saved, rootOf(id));
        if (!actors) return yield* Effect.die(new Error("This build doesn't run its chart."));
        const actor = actors.get(id);
        const [timer] = [...(actor?.snapshot.timers ?? [])].sort((a, b) => a.dueAt - b.dueAt);
        if (!actor || !timer || timer.dueAt > now)
          return settled(new Refused({ reason: "Its timer is gone." }));
        return yield* handle(actors, {
          actor: id,
          id: `timer/${actor.seq + 1}`,
          version: actor.version,
          tag: timer.tag,
          payload: undefined,
          sender: { type: "timer", timer },
        });
      }),
    );

  const runDue: Effect.Effect<void, never, R> = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const overdue = yield* storage.listDue(now);
    // One that has no such timer anymore has nothing to try again.
    for (const [id, { until }] of postponed)
      if (until <= now && !overdue.some((actor) => actor.id === id)) postponed.delete(id);
    const due = overdue.filter(({ id }) => (postponed.get(id)?.until ?? now) <= now);
    if (!due.length) return yield* askForWakeUp;
    for (const { id } of due)
      yield* Effect.catchCause(Effect.asVoid(fireTimer(id, now)), (cause) => {
        // At once would be for ever, and hold up the timers of the others.
        const last = postponed.get(id)?.pause;
        const pause = last === undefined ? FIRST_PAUSE : Math.min(last * 2, LONGEST_PAUSE);
        postponed.set(id, { until: now + pause, pause });
        return Effect.logError(`A timer of "${id}" failed, and is tried again.`, cause);
      });
    yield* runDue;
  });

  const watchTimers = Effect.forever(
    untilDone(
      "Watching the timers",
      Effect.gen(function* () {
        yield* runDue;
        const at = yield* nextTimerAt;
        const now = yield* Clock.currentTimeMillis;
        if (at !== undefined && at <= now) return;
        const signal = Queue.take(timersChanged);
        yield* at === undefined ? signal : Effect.timeoutOption(signal, at - now);
      }),
    ),
  );

  const resume = Effect.fnUntraced(function* (code: string) {
    const running = yield* storage.listRunning;
    yield* storage.stopOtherCode(code);
    const lost: Parameters<Report>[] = [];
    for (const { id: actor, version, runs } of running)
      for (const { id, program, remote } of runs) {
        // An instruction hears it from its remote. A chart that another one started was saved: it goes on.
        if (remote !== undefined || (yield* storage.get(id))) continue;
        yield* Effect.ignoreCause(programs.stop(id), {
          log: "Error",
          message: `Stopping "${id}" of "${actor}" failed.`,
        });
        if (!isOfCode(version, code)) continue;
        const stop = { tag: stopTag(program, Lost), payload: { _tag: "Lost" }, hasStopped: true };
        lost.push([id, { ...stop, id: `${id}/stopped`, version }]);
      }
    for (const [run, message] of lost)
      yield* Effect.catchCause(Effect.asVoid(tell(run, message)), (cause) =>
        Effect.gen(function* () {
          yield* Effect.logError(`"${parentOf(run)}" couldn't hear that "${run}" is lost.`, cause);
          // It hears that before its timers go off.
          postponed.set(parentOf(run)!, { until: Number.POSITIVE_INFINITY, pause: FIRST_PAUSE });
          yield* Effect.forkIn(tellUntilSaved(run, message), scope);
        }),
      );
    yield* runDue;
  });

  /** The saved actor with its state decoded, if this build runs its chart. */
  const read = Effect.fnUntraced(function* (id: string) {
    const saved = yield* storage.get(id);
    if (!saved) return undefined;
    const names = id.split("/");
    const top = yield* storage.get(names[0]!);
    let chart = top && (yield* resolve(top.chart, top.version));
    for (let depth = 2; chart && depth <= names.length; depth++) {
      const one = yield* storage.get(names.slice(0, depth).join("/"));
      chart = one && (programOf(chart, one.chart) as Statechart);
    }
    return { ...saved, state: chart ? decodeState(chart, saved.state) : saved.state };
  });

  return {
    start,
    send,
    sendToProgram,
    cancel,
    state: (id) => Effect.map(read(id), (actor) => actor?.state),
    states: (id) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const later = yield* PubSub.subscribe(watched);
          const current = yield* read(id);
          const seq = current?.seq ?? 0;
          const state = current?.state;
          // One that went to `Failed` says so with its state. Any other error is a crash.
          const crash = stateConstructor(state) === Failed ? undefined : current?.stop?.error;
          return Stream.concat(
            Stream.succeed<Seen>({ actor: id, seq, state, crash }),
            Stream.fromSubscription(later).pipe(
              Stream.filter((one) => one.actor === id && one.seq > seq),
            ),
          ).pipe(
            Stream.mapEffect(({ state, crash }) =>
              crash === undefined ? Effect.succeed(state) : Effect.die(new Error(crash)),
            ),
            Stream.changes,
          );
        }),
      ),
    saved: storage.get,
    history: storage.history,
    runDue,
    watchTimers,
    resume,
  };
});
