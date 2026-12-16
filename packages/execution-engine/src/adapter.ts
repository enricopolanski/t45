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
  type ActorState,
  createActorHandle,
  initialActorState,
  type MessageGroup,
  type ProgramEvent,
  outcomeTag,
  type State,
  type Statechart,
  stateConstructor,
  type TransitionEdge,
} from "./core.ts";

type Execution = {
  readonly program: NonNullable<TransitionEdge["triggers"]>;
  readonly inbox: Queue.Queue<ProgramEvent>;
  readonly input: unknown;
};

type MachineContext = {
  readonly current: { readonly value: unknown };
  readonly execution: Execution | undefined;
};

type Message = ProgramEvent & {
  readonly source?: Execution;
  readonly scheduledFrom?: State;
  readonly outcomeTarget?: State;
};

type Invocation = {
  readonly execution: Execution;
  readonly send: (event: Message) => void;
};

function invocationInput({
  context,
  self,
}: {
  context: MachineContext;
  self: { send: (event: Message & { type: "process" }) => void };
}): Invocation {
  if (!context.execution) throw new Error("Missing execution for invoked program.");
  return {
    execution: context.execution,
    send: (event) => self.send({ type: "process", ...event }),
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
        enqueue.raise({ type: "process", tag, payload: undefined, scheduledFrom: state });
      }
    };
  }
  return timers;
}

type StateNode = {
  readonly id: string;
  readonly meta: { readonly stateId: string };
  readonly initial?: string;
  readonly type?: "final";
  readonly onDone?: EventHandler;
  readonly after?: Record<number, EventHandler>;
  readonly states?: Record<string, StateNode>;
  readonly invoke?: { readonly src: "run"; readonly input: typeof invocationInput };
};

function compileStates(root: State, transitions: readonly TransitionEdge[]) {
  const targets = new Map<unknown, string>();
  const destinations = new Set(transitions.filter((rule) => rule.triggers).map((rule) => rule.to));
  let index = 0;

  function compile(state: State, isLocalFinal = false): StateNode {
    const id = `state-${index++}`;
    const { definition } = state;
    const meta = { stateId: definition.id };
    if (isLocalFinal) {
      if (!targets.has(state)) targets.set(state, `#${id}`);
      return { id, meta, type: "final" };
    }
    const hasProgram = destinations.has(state);
    const after = scheduledMessages(state, transitions);
    const isLeaf = definition.type === "atomic" && !hasProgram;
    const target = isLeaf ? id : `${id}-current`;
    if (!targets.has(state)) targets.set(state, `#${target}`);
    if (isLeaf) return { id, meta, after };

    // Different transitions can enter the same domain state with or without a program.
    const states: Record<string, StateNode> = { current: { id: target, meta, after } };
    if (hasProgram) {
      states.running = {
        id: `${target}-running`,
        meta,
        after,
        invoke: { src: "run", input: invocationInput },
      };
    }
    if (definition.type === "compound") {
      definition.states.forEach((child, index) => {
        states[`child${index}`] = compile(child, definition.onDone.includes(child));
      });
      if (definition.onDone.length > 0) {
        return {
          id,
          meta,
          initial: "current",
          states,
          onDone: ({ context }, enqueue) => {
            const payload = context.current.value;
            const terminal = stateConstructor(payload);
            const rule = transitions.find(
              (edge) => edge.from === state && edge.onDone === terminal,
            );
            if (rule) enqueue.raise({ type: "process", tag: rule.tag, payload });
          },
        };
      }
    }
    return { id, meta, initial: "current", states };
  }

  return {
    tree: compile(root),
    targetOf(state: unknown, isRunning = false) {
      const target = targets.get(state);
      if (!target) throw new Error("The XState adapter received a state outside the actor's tree.");
      return isRunning ? `${target}-running` : target;
    },
  };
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
    const target = (state: unknown, running = false) =>
      definition.onDone?.some((terminal) => terminal === state)
        ? "#finished"
        : targetOf(state, running);
    const programs = chart.programs as
      | Readonly<Record<string, Run<unknown, R> | Statechart>>
      | undefined;
    const run = createEffectLogic<void, never, Invocation, R>(({ input }) =>
      runProgram(programs?.[input.execution.program.definition.id], accepts, input),
    );
    const machine = setupEffect({
      schemas: {
        context: types<MachineContext>(),
        meta: types<StateNode["meta"]>(),
        events: { process: types<Message>() },
        emitted: {
          publish: types<ProgramEvent>(),
          forward: types<{ inbox: Queue.Queue<ProgramEvent>; message: ProgramEvent }>(),
        },
      },
      actors: { run },
    }).createMachine({
      context: { current: { value: initial }, execution: undefined },
      initial: "starting",
      states: {
        starting: { always: { target: target(stateConstructor(initial)) } },
        domain: tree,
        finished: { id: "finished", type: "final" },
      },
      on: {
        process: ({ context, event }, enqueue) => {
          const { execution } = context;
          // A queued emission belongs to the execution that produced it, even after a retry.
          if (event.source && event.source !== execution) return;
          if (
            event.scheduledFrom &&
            event.scheduledFrom !== stateConstructor(context.current.value)
          )
            return;
          if (!event.source && execution?.program.forward?.includes(event.tag)) {
            if (!forwarded.get(execution.program)?.get(event.tag)?.(event.payload)) {
              throw new Error(`Invalid forwarded message "${event.tag}".`);
            }
            enqueue.emit({
              type: "forward",
              inbox: execution.inbox,
              message: { tag: event.tag, payload: event.payload },
            });
          }
          const result = reduce(context.current.value, event.tag, event.payload);
          if (!result) return;
          const { next, rule, emitted } = result;
          if (event.outcomeTarget && rule.to !== event.outcomeTarget) {
            throw new Error(`Unexpected destination for "${event.tag}".`);
          }
          if (emitted) enqueue.emit({ type: "publish", ...emitted });
          // A data update keeps the existing invocation alive.
          if (rule.from === rule.to && !rule.triggers && !event.outcomeTarget)
            return { context: { ...context, current: { value: next } } };

          const program = rule.triggers;
          const inputSchema = program?.definition.input;
          if (inputSchema && !Schema.is(inputSchema)(next)) {
            throw new Error(`State "${rule.to.definition.id}" does not satisfy the program input.`);
          }
          return {
            target: target(rule.to, !!program),
            reenter: rule.from === rule.to,
            context: {
              current: { value: next },
              execution: program
                ? {
                    program,
                    input: inputSchema ? next : undefined,
                    inbox: runSync(Queue.unbounded<ProgramEvent>()),
                  }
                : undefined,
            },
          };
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
      waitForState: <Targets extends readonly State[]>(targets: Targets) =>
        waitFor(actor, (snapshot) => {
          const current = stateConstructor(snapshot.context.current.value);
          return targets.some((target) => target === current);
        }).pipe(
          Effect.map((snapshot) => snapshot.context.current.value as Targets[number]["Type"]),
        ),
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
  type Member = State & { readonly Type: Current };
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
