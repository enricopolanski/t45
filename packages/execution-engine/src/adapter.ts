import {
  createEffectActor,
  createEffectLogic,
  sendAndAwait,
  setupEffect,
  snapshots,
  waitFor,
} from "@xstate/effect";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Inspectable from "effect/Inspectable";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { types } from "xstate";

import {
  activeStates,
  type ActorState,
  Cancelled,
  createActorHandle,
  Ended,
  Failed,
  initialActorState,
  isAtEnd,
  type MessageGroup,
  type ProgramEvent,
  type State,
  type StateAndDescendants,
  type Statechart,
  stateConstructor,
  stopTag,
  type TransitionEdge,
} from "./core.ts";

type Execution = {
  readonly state: State;
  readonly program: NonNullable<TransitionEdge["triggers"]>;
  readonly inbox: Queue.Queue<ProgramEvent>;
  readonly input: unknown;
};

type MachineContext = {
  readonly current: { readonly value: unknown };
  readonly executions: ReadonlyMap<State, Execution>;
};

type Message = ProgramEvent & {
  readonly source?: Execution;
  readonly receiver?: State;
  /** The engine reports that the program behind `source` stopped. */
  readonly hasStopped?: boolean;
};

type Invocation = {
  readonly execution: Execution;
  readonly send: (event: Message) => void;
};

type Move = {
  readonly from: State;
  readonly target: string;
  readonly reenter: boolean;
};

function invocationInput(state: State) {
  return ({
    context,
    self,
  }: {
    context: MachineContext;
    self: { send: (event: Message & { type: "process" }) => void };
  }): Invocation | undefined => {
    const execution = context.executions.get(state);
    // A transition may also enter the same state without triggering a program.
    if (!execution) return undefined;
    return { execution, send: (event) => self.send({ type: "process", ...event }) };
  };
}

type EventHandler = (
  args: { context: MachineContext },
  enqueue: { raise: (event: Message & { type: "process" }) => void },
) => void;

function scheduledMessages(state: State, transitions: readonly TransitionEdge[]) {
  // A branching reducer has several edges but must run only once per deadline.
  const deadlines = new Map<number, Set<string>>();
  for (const { from, all, tag, after } of transitions) {
    if (!(all ?? [from]).includes(state) || after === undefined) continue;
    const delay = Duration.toMillis(after);
    const tags = deadlines.get(delay) ?? new Set<string>();
    tags.add(tag);
    deadlines.set(delay, tags);
  }
  const timers: Record<number, EventHandler> = {};
  for (const [delay, tags] of deadlines) {
    timers[delay] = (_, enqueue) => {
      for (const tag of tags) {
        enqueue.raise({ type: "process", tag, payload: undefined, receiver: state });
      }
    };
  }
  return timers;
}

type StateNode = {
  readonly id: string;
  readonly meta: { readonly stateId: string };
  readonly initial?: string;
  readonly always?: (args: { context: MachineContext }) => { target: string };
  readonly type?: "parallel";
  readonly on?: {
    readonly move: (args: { event: Move }) => { target: string; reenter: boolean } | undefined;
  };
  readonly after?: Record<number, EventHandler>;
  readonly states?: Record<string, StateNode>;
  readonly invoke?: { readonly src: "run"; readonly input: ReturnType<typeof invocationInput> };
};

function compileStates(root: State, transitions: readonly TransitionEdge[]) {
  const targets = new Map<unknown, string>();
  const destinations = new Set(transitions.filter((rule) => rule.triggers).map((rule) => rule.to));
  let index = 0;

  function targetOf(value: unknown) {
    const target = targets.get(stateConstructor(value));
    if (!target) throw new Error("The XState adapter received a state outside the actor's tree.");
    return target;
  }

  function compile(state: State, parallelParent?: State): StateNode {
    const id = `state-${index++}`;
    const { definition } = state;
    const meta = { stateId: definition.id };
    const target = definition.type === "compound" ? `${id}-current` : id;
    if (!targets.has(state)) targets.set(state, `#${target}`);

    const after = scheduledMessages(state, transitions);
    const invocation = destinations.has(state)
      ? { invoke: { src: "run" as const, input: invocationInput(state) } }
      : {};
    // The source must be local to the region. A transition from the machine root
    // would exit every sibling and restart its timers and invocations.
    const on = {
      move: ({ event }: { event: Move }) =>
        event.from === state ? { target: event.target, reenter: event.reenter } : undefined,
    };
    if (definition.type === "atomic") return { id, meta, on, after, ...invocation };

    const states: Record<string, StateNode> = {};
    definition.states.forEach((child, index) => {
      states[`child${index}`] = compile(child, definition.type === "parallel" ? state : undefined);
    });
    if (definition.type === "parallel") {
      return {
        id,
        meta,
        type: "parallel",
        on,
        states,
        after,
        ...invocation,
      };
    }
    states.current = { id: target, meta, after, ...invocation };
    if (parallelParent) {
      // An explicit region value may override its default when entering the parallel state.
      states.enter = {
        id: `${id}-enter`,
        meta,
        always: ({ context }) => {
          const parent = [...activeStates(context.current.value)].find(
            ({ state }) => state === parallelParent,
          );
          if (!parent) throw new Error(`Missing parallel parent for "${definition.id}".`);
          const value = (parent.value as Record<string, unknown>)[definition.id];
          return { target: targetOf(value) };
        },
      };
    }
    return {
      id,
      meta,
      on,
      initial: parallelParent ? "enter" : "current",
      states,
    };
  }

  return { tree: compile(root), targetOf };
}

type Requirements<Implementation> = Implementation extends (args: never) => infer Result
  ? Effect.Services<Result>
  : Implementation extends { readonly run: infer Run }
    ? Requirements<Run>
    : Implementation extends { readonly programs: infer Bindings }
      ? Requirements<Bindings[keyof Bindings]>
      : never;

type ProgramArgs = {
  input: unknown;
  receive: Effect.Effect<ProgramEvent>;
  emit: Record<string, (payload: unknown) => Effect.Effect<void>> | undefined;
};

type Run<E, R> = (args: ProgramArgs) => Effect.Effect<unknown, E, R>;
type Implementation<E, R> = Run<E, R> | { readonly run: Run<E, R> } | Statechart;

/** The regions whose state differs between two values of the same parallel state. */
function* movedRegions(before: unknown, after: unknown): Generator<{ from: State; to: unknown }> {
  const from = stateConstructor(before) as State;
  if (from !== stateConstructor(after)) yield { from, to: after };
  else if (from.definition.type === "parallel") {
    for (const { definition } of from.definition.states) {
      const region = (value: unknown) => (value as Record<string, unknown>)[definition.id];
      yield* movedRegions(region(before), region(after));
    }
  }
}

function payloadChecks(group: MessageGroup) {
  return new Map(group.messages.map(({ type, payload }) => [type, Schema.is(payload)]));
}

/** Whether a program declares this message. One with the wrong payload is its own failure. */
function checkDeclared(declared: ReturnType<typeof payloadChecks>, { tag, payload }: ProgramEvent) {
  const check = declared.get(tag);
  if (check && !check(payload)) throw new Error(`Invalid program message "${tag}".`);
  return check !== undefined;
}

/** Only what the program declares, not everything its state has. */
function inputFrom({ definition: { input } }: Execution["program"], state: unknown) {
  if (!input) return undefined;
  const declared = Schema.toType(input) as Schema.Codec<unknown>;
  return Schema.decodeUnknownSync(declared)(state);
}

function errorText(error: unknown): string {
  // `Effect.try` and `Effect.tryPromise` wrap what was thrown.
  if (Cause.isUnknownError(error)) return errorText(error.cause);
  if (error instanceof Error) return error.message || error.name;
  return typeof error === "string" ? error : Inspectable.toStringUnknown(error);
}

function runProgram<E, R>(
  implementation: Implementation<E, R> | undefined,
  { execution, send }: Invocation,
) {
  const { program, input, inbox } = execution;
  const { id, outgoing } = program.definition;
  if (!implementation) return Effect.die(`Missing implementation for program "${id}".`);
  const receive = Queue.take(inbox);
  // The parent only hears the messages this program declares, and how it stopped.
  const declared = payloadChecks(outgoing ?? { messages: [] });
  const publish = (event: ProgramEvent) => {
    if (checkDeclared(declared, event)) send({ ...event, source: execution });
  };
  const emit =
    outgoing &&
    Object.fromEntries(
      outgoing.messages.map(({ type }) => [
        type,
        (payload: unknown) => Effect.sync(() => publish({ tag: type, payload })),
      ]),
    );

  const report = (state: State, payload: unknown) =>
    Effect.sync(() =>
      send({
        tag: stopTag(id, state),
        payload,
        source: execution,
        receiver: execution.state,
        hasStopped: true,
      }),
    );
  const work = Effect.suspend((): Effect.Effect<unknown, E | string, R> => {
    if (typeof implementation === "function") return implementation({ input, receive, emit });
    if ("run" in implementation) return implementation.run({ input, receive, emit });
    return runStatechart<R>(implementation, input, receive, { declared, publish });
  });
  return work.pipe(
    Effect.matchCauseEffect({
      onSuccess: () => report(Ended, new Ended()),
      onFailure: (cause) => {
        if (Cause.hasInterruptsOnly(cause)) return report(Cancelled, new Cancelled());
        return report(Failed, new Failed({ error: errorText(Cause.squash(cause)) }));
      },
    }),
  );
}

type Parent = {
  readonly declared: ReturnType<typeof payloadChecks>;
  readonly publish: (event: ProgramEvent) => void;
};

function startActor<R, Current = unknown>(
  chart: Statechart,
  initial: unknown,
  input: unknown,
  parent?: Parent,
) {
  return Effect.gen(function* () {
    const { definition, reduce } = chart;
    const declared = parent?.declared;
    const runSync = Effect.runSyncWith(yield* Effect.context());
    const forwarded = new Map<Execution["program"], ReturnType<typeof payloadChecks>>();
    for (const { triggers } of definition.transitions) {
      if (triggers?.forward && triggers.definition.incoming) {
        forwarded.set(triggers, payloadChecks(triggers.definition.incoming));
      }
    }
    const { tree, targetOf } = compileStates(definition.state, definition.transitions);
    const programs = chart.programs as
      | Readonly<Record<string, Implementation<unknown, R>>>
      | undefined;
    const run = createEffectLogic<void, never, Invocation | undefined, R>(({ input }) =>
      input ? runProgram(programs?.[input.execution.program.definition.id], input) : Effect.void,
    );
    const machine = setupEffect({
      schemas: {
        context: types<MachineContext>(),
        meta: types<StateNode["meta"]>(),
        events: { process: types<Message>(), move: types<Move>() },
        emitted: {
          publish: types<ProgramEvent>(),
          forward: types<{ inbox: Queue.Queue<ProgramEvent>; message: ProgramEvent }>(),
        },
      },
      actors: { run },
    }).createMachine({
      context: { current: { value: initial }, executions: new Map<State, Execution>() },
      initial: "starting",
      states: {
        starting: { always: { target: targetOf(initial) } },
        domain: tree,
      },
      on: {
        process: ({ context, event }, enqueue) => {
          const { source, tag, payload } = event;
          // A queued emission belongs to the execution that produced it, even after a retry.
          if (source && context.executions.get(source.state) !== source) return;
          for (const execution of context.executions.values()) {
            if (source || !execution.program.forward?.includes(tag)) continue;
            if (event.receiver && event.receiver !== execution.state) continue;
            if (!forwarded.get(execution.program)?.get(tag)?.(payload)) {
              throw new Error(`Invalid forwarded message "${tag}".`);
            }
            enqueue.emit({ type: "forward", inbox: execution.inbox, message: { tag, payload } });
          }
          const { value } = context.current;
          const result = reduce(value, tag, payload, event.receiver);
          if (!result) return;
          const { next, steps, emitted } = result;
          if (emitted && declared) {
            checkDeclared(declared, emitted);
            enqueue.emit({ type: "publish", ...emitted });
          }
          const executions = new Map(context.executions);
          if (source && event.hasStopped) executions.delete(source.state);
          for (const { rule, next: destination } of steps) {
            // A data update keeps the existing invocation alive, except in regions it moves.
            if (rule.from === rule.to && !rule.triggers) {
              const before = [...activeStates(value)].find(({ state }) => state === rule.from);
              for (const { from, to } of movedRegions(before?.value, destination)) {
                enqueue.raise({ type: "move", from, target: targetOf(to), reenter: false });
              }
              continue;
            }
            executions.delete(rule.from);
            executions.delete(rule.to);
            const program = rule.triggers;
            if (program) {
              executions.set(rule.to, {
                state: rule.to,
                program,
                input: inputFrom(program, destination),
                inbox: runSync(Queue.unbounded<ProgramEvent>()),
              });
            }
            enqueue.raise({
              type: "move",
              from: rule.from,
              target: targetOf(destination),
              reenter: rule.from === rule.to,
            });
          }
          if (executions.size) {
            const active = new Set([...activeStates(next)].map(({ state }) => state));
            for (const state of executions.keys()) if (!active.has(state)) executions.delete(state);
          }
          return { context: { current: { value: next }, executions } };
        },
      },
    });

    const actor = yield* createEffectActor(machine);
    actor.on("forward", ({ inbox, message }) => Queue.offerUnsafe(inbox, message));
    if (parent) actor.on("publish", ({ tag, payload }) => parent.publish({ tag, payload }));
    const dispatch = (tag: string, payload: unknown) =>
      sendAndAwait(actor, { type: "process", tag, payload }).pipe(Effect.orDie, Effect.asVoid);
    if (definition.start !== undefined && actor.getSnapshot().status === "active") {
      yield* dispatch(definition.start, input);
    }
    return {
      getState: () => Effect.sync(() => actor.getSnapshot().context.current.value as Current),
      changes: snapshots(actor).pipe(
        Stream.map((snapshot) => snapshot.context.current.value as Current),
        Stream.changes,
      ),
      waitForState: <Targets extends readonly State[]>(targets: Targets) => {
        function match({ context }: { context: MachineContext }) {
          for (const { state, value } of activeStates(context.current.value)) {
            if (targets.includes(state)) return value;
          }
        }
        return waitFor(actor, (snapshot) => match(snapshot) !== undefined).pipe(
          Effect.map((snapshot) => match(snapshot) as Targets[number]["Type"]),
        );
      },
      dispatch,
      ended: waitFor(
        actor,
        ({ context, status }) =>
          // A crashed chart keeps its last state, which may look like an end.
          status === "active" &&
          isAtEnd(
            definition,
            context.current.value,
            [...context.executions.values()].map(({ program }) => program),
          ),
      ).pipe(
        Effect.catch((error) =>
          Effect.die(error.snapshot.status === "error" ? error.snapshot.error : error),
        ),
      ),
    };
  });
}

// A child chart owns its descendants for exactly the lifetime of the invocation.
function runStatechart<R>(
  chart: Statechart,
  input: unknown,
  receive: Effect.Effect<ProgramEvent>,
  parent: Parent,
): Effect.Effect<unknown, string, R> {
  return Effect.scoped(
    Effect.gen(function* () {
      const actor = yield* startActor<R>(chart, initialActorState(chart.definition), input, parent);
      const deliver = Effect.flatMap(receive, ({ tag, payload }) => actor.dispatch(tag, payload));
      yield* Effect.raceFirst(actor.ended, Effect.forever(deliver));
      // A program written as a chart fails by going to `Failed`, as code does by failing.
      const last = yield* actor.getState();
      if (stateConstructor(last) === Failed) return yield* Effect.fail((last as Failed).error);
    }),
  );
}

type ActorOptions<Chart extends Statechart> = {
  readonly initial?: ActorState<Chart["definition"]["state"]>;
};

export function createActor<const Chart extends Statechart>(
  implementation: Chart,
  ...[options]: Chart["definition"] extends { readonly input: infer Input extends Schema.Top }
    ? [options: ActorOptions<Chart> & { readonly input: Input["Type"] }]
    : [options?: ActorOptions<Chart> & { readonly input?: never }]
) {
  type Current = ActorState<Chart["definition"]["state"]>;
  type Member = StateAndDescendants<Chart["definition"]["state"]>;
  return Effect.gen(function* () {
    const initial = initialActorState(implementation.definition, options?.initial);
    const actor = yield* startActor<Requirements<Chart>, Current>(
      implementation,
      initial,
      options?.input,
    );
    const handle = createActorHandle(
      implementation.definition.messages as Chart["definition"]["messages"],
      actor.getState,
      actor.dispatch,
    );
    return {
      ...handle,
      /** Emits the current state on subscription, then each change until the actor stops. */
      changes: actor.changes,
      /**
       * For tests and external integrations. Returns the first matching state, including the current one.
       * Use transitions and child invocations for workflow decisions so they remain visible in the chart.
       */
      waitFor<const Targets extends readonly [Member, ...Member[]]>(...targets: Targets) {
        return actor.waitForState(targets);
      },
    };
  });
}
