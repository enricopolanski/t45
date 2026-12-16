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
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { types } from "xstate";

import {
  activeStates,
  type ActorState,
  createActorHandle,
  initialActorState,
  isComplete,
  type MessageGroup,
  type ProgramEvent,
  outcomeTag,
  type State,
  type StateAndDescendants,
  type Statechart,
  stateConstructor,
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
  readonly outcomeTarget?: State;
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
  for (const { from, tag, after } of transitions) {
    if (from !== state || after === undefined) continue;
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
  readonly type?: "final" | "parallel";
  readonly on?: {
    readonly move: (args: { event: Move }) => { target: string; reenter: boolean } | undefined;
  };
  readonly onDone?: EventHandler;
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

  function compile(state: State, isLocalFinal = false, parallelParent?: State): StateNode {
    const id = `state-${index++}`;
    const { definition } = state;
    const meta = { stateId: definition.id };
    const target = definition.type === "compound" && !isLocalFinal ? `${id}-current` : id;
    if (!targets.has(state)) targets.set(state, `#${target}`);
    if (isLocalFinal && definition.type !== "parallel") return { id, meta, type: "final" };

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
      states[`child${index}`] = compile(
        child,
        definition.type === "compound" && definition.onDone.includes(child),
        definition.type === "parallel" ? state : undefined,
      );
    });
    const onDone: EventHandler = ({ context }, enqueue) => {
      for (const active of activeStates(context.current.value)) {
        const rule = transitions.find(
          (edge) =>
            edge.onDone === active.state &&
            (definition.type === "parallel" ? edge.onDone === state : edge.from === state),
        );
        if (rule) {
          enqueue.raise({
            type: "process",
            tag: rule.tag,
            payload: active.value,
            receiver: active.state,
          });
          return;
        }
      }
    };
    if (definition.type === "parallel") {
      return {
        id,
        meta,
        type: "parallel",
        on,
        states,
        after,
        ...invocation,
        ...(isLocalFinal && { onDone }),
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
      ...(definition.onDone.length > 0 && { onDone }),
    };
  }

  return { tree: compile(root), targetOf };
}

type Requirements<Implementation> = Implementation extends (args: never) => infer Result
  ? Effect.Services<Result>
  : Implementation extends { readonly programs: infer Bindings }
    ? Requirements<Bindings[keyof Bindings]>
    : never;

type ProgramArgs = {
  input: unknown;
  receive: Effect.Effect<ProgramEvent>;
  emit: Record<string, (payload: unknown) => Effect.Effect<void>> | undefined;
};

type Run<E, R> = (args: ProgramArgs) => Effect.Effect<unknown, E, R>;

function payloadChecks(group: MessageGroup) {
  return new Map(group.messages.map(({ type, payload }) => [type, Schema.is(payload)]));
}

function runProgram<E, R>(
  implementation: Run<E, R> | Statechart | undefined,
  accepts: ReturnType<typeof payloadChecks>,
  { execution, send }: Invocation,
) {
  const { program, input, inbox } = execution;
  const { id, outgoing } = program.definition;
  if (!implementation) return Effect.die(`Missing implementation for program "${id}".`);
  const receive = Queue.take(inbox);
  const publish = ({ tag, payload }: ProgramEvent) => {
    // Program emissions may only address the parent's declared messages.
    const check = accepts.get(tag);
    if (!check) return;
    if (!check(payload)) throw new Error(`Invalid program message "${tag}".`);
    send({ tag, payload, source: execution });
  };
  const emit =
    outgoing &&
    Object.fromEntries(
      outgoing.messages.map(({ type }) => [
        type,
        (payload: unknown) => Effect.sync(() => publish({ tag: type, payload })),
      ]),
    );

  return Effect.suspend(() =>
    typeof implementation === "function"
      ? implementation({ input, receive, emit })
      : runStatechart<R>(implementation, input, receive, publish),
  ).pipe(
    Effect.matchCauseEffect({
      onSuccess: (payload) =>
        Effect.sync(() => {
          if (!program.onDone) return;
          const terminal = program.definition.onDone?.find(
            (state) => state === stateConstructor(payload),
          );
          if (!terminal) throw new Error(`Program "${id}" returned an undeclared terminal state.`);
          const key = terminal.definition.id;
          const outcomeTarget = program.onDone[key];
          if (outcomeTarget)
            send({ tag: outcomeTag(id, key), payload, source: execution, outcomeTarget });
        }),
      onFailure: (cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const payload = Cause.squash(cause);
        const { onError } = program.definition;
        if (!onError || !Schema.is(onError)(payload)) return Effect.die(payload);
        const outcomeTarget = program.onError;
        return Effect.sync(() => {
          if (outcomeTarget)
            send({ tag: outcomeTag(id), payload, source: execution, outcomeTarget });
        });
      },
    }),
    Effect.ensuring(Queue.shutdown(inbox)),
  );
}

function startActor<R, Current = unknown>(
  chart: Statechart,
  initial: unknown,
  input: unknown,
  publish?: (event: ProgramEvent) => void,
) {
  return Effect.gen(function* () {
    const { definition, reduce } = chart;
    const runSync = Effect.runSyncWith(yield* Effect.context());
    const accepts = payloadChecks(definition.messages);
    const forwarded = new Map<Execution["program"], ReturnType<typeof payloadChecks>>();
    for (const { triggers } of definition.transitions) {
      if (triggers?.forward && triggers.definition.incoming) {
        forwarded.set(triggers, payloadChecks(triggers.definition.incoming));
      }
    }
    const { tree, targetOf } = compileStates(definition.state, definition.transitions);
    const isFinished = (value: unknown) =>
      definition.onDone?.some(
        (terminal) => terminal === stateConstructor(value) && isComplete(terminal, value),
      );
    const programs = chart.programs as
      | Readonly<Record<string, Run<unknown, R> | Statechart>>
      | undefined;
    const run = createEffectLogic<void, never, Invocation | undefined, R>(({ input }) =>
      input
        ? runProgram(programs?.[input.execution.program.definition.id], accepts, input)
        : Effect.void,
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
        starting: { always: { target: isFinished(initial) ? "#finished" : targetOf(initial) } },
        domain: tree,
        finished: { id: "finished", type: "final" },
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
          const receiver = event.outcomeTarget ? source?.state : event.receiver;
          const result = reduce(context.current.value, tag, payload, receiver);
          if (!result) return;
          const { next, steps, emitted } = result;
          if (event.outcomeTarget && result.rule.to !== event.outcomeTarget) {
            throw new Error(`Unexpected destination for "${tag}".`);
          }
          if (emitted) enqueue.emit({ type: "publish", ...emitted });
          if (isFinished(next)) {
            return {
              target: ".finished",
              context: { current: { value: next }, executions: new Map<State, Execution>() },
            };
          }

          const executions = new Map(context.executions);
          for (const { rule, next: destination } of steps) {
            // A data update keeps the existing invocation alive.
            if (rule.from === rule.to && !rule.triggers && !event.outcomeTarget) continue;
            executions.delete(rule.from);
            const program = rule.triggers;
            if (program) {
              const inputSchema = program.definition.input;
              if (inputSchema && !Schema.is(inputSchema)(destination)) {
                throw new Error(
                  `State "${rule.to.definition.id}" does not satisfy the program input.`,
                );
              }
              executions.set(rule.to, {
                state: rule.to,
                program,
                input: inputSchema ? destination : undefined,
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
    if (publish) actor.on("publish", ({ tag, payload }) => publish({ tag, payload }));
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
      finished: waitFor(actor, (snapshot) => snapshot.status === "done").pipe(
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
  publish: (event: ProgramEvent) => void,
): Effect.Effect<unknown, never, R> {
  return Effect.scoped(
    Effect.gen(function* () {
      const actor = yield* startActor<R>(
        chart,
        initialActorState(chart.definition),
        input,
        publish,
      );
      const deliver = Effect.flatMap(receive, ({ tag, payload }) => actor.dispatch(tag, payload));
      yield* Effect.raceFirst(actor.finished, Effect.forever(deliver));
      return yield* actor.getState();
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
