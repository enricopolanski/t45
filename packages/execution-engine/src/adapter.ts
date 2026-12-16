import {
  createEffectActor,
  createEffectLogic,
  sendAndAwait,
  setupEffect,
  waitFor,
} from "@xstate/effect";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import { types } from "xstate";

import {
  type ActorHandlers,
  type ActorImplementation,
  type ActorState,
  createActorHandle,
  initialActorState,
  type MessageGroup,
  type State,
  stateConstructor,
  type Transition,
} from "./core.ts";

type StateNode = {
  readonly id: string;
  readonly meta: { readonly stateId: string };
  readonly initial?: string;
  readonly states?: Record<string, StateNode>;
};

function compileStates(root: State) {
  const targets = new Map<unknown, string>();
  let index = 0;

  function compile(state: State): StateNode {
    const id = `state-${index++}`;
    const { definition } = state;
    const meta = { stateId: definition.id };
    const target = definition.type === "compound" ? `${id}-current` : id;
    if (!targets.has(state)) {
      targets.set(state, `#${target}`);
    }

    if (definition.type === "atomic") {
      return { id, meta };
    }

    return {
      id,
      meta,
      initial: "current",
      states: {
        // Core can select a compound state instance directly as an outcome.
        current: { id: target, meta },
        ...Object.fromEntries(
          definition.states.map((child, index) => [`child${index}`, compile(child)]),
        ),
      },
    };
  }

  const tree = compile(root);
  return {
    tree,
    targetOf(stateClass: unknown) {
      const target = targets.get(stateClass);
      if (target === undefined) {
        throw new Error("The XState adapter received a state outside the actor's tree.");
      }
      return target;
    },
  };
}

type Work<StateValue> = {
  readonly id: symbol;
  readonly message: string;
  readonly run: (state: StateValue) => Effect.Effect<StateValue>;
};

type MachineContext<StateValue> = {
  readonly current: { readonly value: StateValue };
  readonly pending: Work<StateValue> | undefined;
  readonly completed: symbol | undefined;
};

function makeMachine<StateValue>(
  definition: { readonly state: State; readonly transitions: readonly Transition[] | undefined },
  initial: StateValue,
) {
  const { tree, targetOf } = compileStates(definition.state);
  const transitions = definition.transitions?.map((rule) => ({
    ...rule,
    target: targetOf(rule.to),
  }));
  const targetOfState = (state: StateValue) => targetOf(stateConstructor(state));

  function targetAfterMessage(state: StateValue, message: string | undefined, next: StateValue) {
    const from = stateConstructor(state);
    const to = stateConstructor(next);
    if (transitions === undefined || from === to) return targetOf(to);

    const rule = transitions.find(
      (rule) => rule.from === from && rule.message === message && rule.to === to,
    );
    if (rule === undefined)
      throw new Error("The XState adapter received an undeclared transition.");
    return rule.target;
  }

  const handle = createEffectLogic<
    StateValue,
    never,
    { readonly work: Work<StateValue>; readonly state: StateValue }
  >(({ input }) => input.work.run(input.state));

  return setupEffect({
    schemas: {
      context: types<MachineContext<StateValue>>(),
      meta: types<StateNode["meta"]>(),
      events: {
        process: types<{ readonly work: Work<StateValue> }>(),
        cancel: types<{ readonly id: symbol }>(),
      },
    },
    actors: { handle },
  }).createMachine({
    context: { current: { value: initial }, pending: undefined, completed: undefined },
    initial: "starting",
    on: {
      process: ({ context, event }) => ({
        target: ".processing",
        context: { ...context, pending: event.work, completed: undefined },
      }),
    },
    states: {
      starting: { always: ({ context }) => ({ target: targetOfState(context.current.value) }) },
      domain: tree,
      processing: {
        invoke: {
          src: "handle",
          input: ({ context }) => {
            if (context.pending === undefined) {
              throw new Error("The XState adapter has no message to process.");
            }
            return { state: context.current.value, work: context.pending };
          },
          onDone: ({ context, event }) => ({
            target: targetAfterMessage(
              context.current.value,
              context.pending?.message,
              event.output,
            ),
            context: {
              current: { value: event.output },
              pending: undefined,
              completed: context.pending?.id,
            },
          }),
        },
        on: {
          cancel: ({ context, event }) => {
            if (context.pending?.id === event.id) {
              return {
                target: targetOfState(context.current.value),
                context: { ...context, pending: undefined },
              };
            }
          },
        },
      },
    },
  });
}

export function createActor<
  const Root extends State,
  const Messages extends MessageGroup,
  const Handlers extends ActorHandlers<Messages>,
>(
  implementation: ActorImplementation<Root, Messages, Handlers>,
  options?: { readonly initial?: NoInfer<ActorState<Root>> },
) {
  type Current = ActorState<Root>;

  return Effect.gen(function* () {
    const { definition } = implementation;
    const initial = initialActorState(definition, options?.initial);
    const actor = yield* createEffectActor(makeMachine(definition, initial));
    const semaphore = yield* Semaphore.make(1);

    function update<Error, Requirements>(
      message: string,
      apply: (state: Current) => Effect.Effect<Current, Error, Requirements>,
    ) {
      return Semaphore.withPermit(
        semaphore,
        Effect.gen(function* () {
          const id = Symbol();
          const services = yield* Effect.context<Requirements>();
          const result = yield* Deferred.make<void, Error>();
          const work: Work<Current> = {
            id,
            message,
            run: (state) =>
              Effect.suspend(() => apply(state)).pipe(
                Effect.provideContext(services),
                Effect.exit,
                Effect.tap((exit) => Deferred.done(result, Exit.asVoid(exit))),
                Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : state)),
              ),
          };

          yield* Effect.onInterrupt(
            sendAndAwait(actor, { type: "process", work }).pipe(
              Effect.andThen(waitFor(actor, ({ context }) => context.completed === id)),
              Effect.orDie,
            ),
            () => Effect.ignore(sendAndAwait(actor, { type: "cancel", id })),
          );
          yield* Deferred.await(result);
        }),
      );
    }

    return createActorHandle(implementation, {
      get: () => actor.getSnapshot().context.current.value,
      update,
    });
  });
}
