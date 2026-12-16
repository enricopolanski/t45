/*
A state machine is a model of how a system changes state in response to events.
It does so by specifying the possible states and which events trigger transitions between them.

A machine by itself is just a specification.

An actor is a message handler with its own identity and state. When it receives a message, it follows rules which can be specified by a state machine, to decide what to do and how to update its state.

Actors communicate with the rest of the system via messages.

A system can be modeled as a group of actors with different responsibilities. The actors coordinate through messages: one actor's response can become another actor's next event.

When modeling state via state machines, the first thing to do is to identify what state the system needs to track. Then decide which actor is responsible for each part of that state.

One actor might be sufficient for a state machine, but more than one might be needed when several things need to progress independently.

In XState, the top-level actor is called the root actor. It's also called a `parent` actor if it starts a child actor.

After modeling the system with a state machine and defining actors, the next step is to define the messages that actors receive.

For each message, specify what the receiving actor should do in each relevant state. It might change state, take an action, or do both. The same message can lead to different behavior depending on the actor's current state.
*/

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

export type State<Id extends string = string> = Schema.Top &
  (abstract new (...args: never[]) => unknown) & {
    readonly definition: { readonly id: Id } & (
      | { readonly type: "atomic" }
      | {
          readonly type: "compound";
          readonly states: States;
          readonly initial: State;
        }
    );
  };

type States = readonly [State, ...State[]];

type DuplicateId<
  TStates extends readonly State[],
  Seen extends string = never,
> = TStates extends readonly [infer First extends State, ...infer Rest extends readonly State[]]
  ? First["definition"]["id"] extends Seen
    ? First["definition"]["id"]
    : DuplicateId<Rest, Seen | First["definition"]["id"]>
  : never;

type UniqueIds<TStates extends States> = [DuplicateId<TStates>] extends [never]
  ? unknown
  : { readonly error: `Duplicate state ID: ${DuplicateId<TStates>}` };

type StateAndDescendants<TState extends State> = TState extends {
  readonly definition: {
    readonly type: "compound";
    readonly states: infer Children extends States;
  };
}
  ? TState | StateAndDescendants<Children[number]>
  : TState;

type CompoundOptions<TStates extends States> = {
  readonly states: TStates & UniqueIds<TStates>;
  readonly initial: NoInfer<StateAndDescendants<TStates[number]>>;
};

function containsState(states: States, target: unknown): boolean {
  return states.some((state) => {
    const { definition } = state;
    return (
      state === target ||
      (definition.type === "compound" && containsState(definition.states, target))
    );
  });
}

export function State<Self>() {
  const taggedClass = <const Id extends string, const Fields extends Schema.Struct.Fields>(
    id: Id,
    fields: Fields,
  ) => Schema.TaggedClass<Self>()(id, fields);

  function defineState<const Id extends string, const Fields extends Schema.Struct.Fields>(
    id: Id,
    fields: Fields,
    options?: undefined,
  ): ReturnType<typeof taggedClass<Id, Fields>> & {
    readonly definition: { readonly id: Id; readonly type: "atomic" };
  };
  function defineState<
    const Id extends string,
    const Fields extends Schema.Struct.Fields,
    const TStates extends States,
  >(
    id: Id,
    fields: Fields,
    options: CompoundOptions<TStates>,
  ): ReturnType<typeof taggedClass<Id, Fields>> & {
    readonly definition: { readonly id: Id; readonly type: "compound" } & CompoundOptions<TStates>;
  };
  function defineState<const Id extends string, const Fields extends Schema.Struct.Fields>(
    id: Id,
    fields: Fields,
    options?: { readonly states: States; readonly initial: State },
  ) {
    if (options !== undefined && !containsState(options.states, options.initial)) {
      throw new Error("The initial state must be a descendant.");
    }

    const definition =
      options === undefined
        ? ({ id, type: "atomic" } as const)
        : ({ id, type: "compound", states: options.states, initial: options.initial } as const);

    return Object.assign(taggedClass(id, fields), { definition });
  }

  return defineState;
}

export type Message<Name extends string = string, Body = never> = {
  readonly type: Name;
} & ([Body] extends [never]
  ? {
      readonly body?: never;
    }
  : { readonly body: Body });

type AnyMessage = Message | Message<string, unknown>;

type MessageDefinition<Name extends string = string, Payload extends Schema.Top = Schema.Top> = {
  readonly type: Name;
  readonly payload: Payload;
};

function makeMessage<const Name extends string>(type: Name): MessageDefinition<Name, Schema.Void>;
function makeMessage<const Name extends string, const Payload extends Schema.Top>(
  type: Name,
  options: { readonly payload: Payload },
): MessageDefinition<Name, Payload>;
function makeMessage<const Name extends string, const Fields extends Schema.Struct.Fields>(
  type: Name,
  options: { readonly payload: Fields },
): MessageDefinition<Name, Schema.Struct<Fields>>;
function makeMessage(
  type: string,
  options?: { readonly payload: Schema.Top | Schema.Struct.Fields },
): MessageDefinition {
  if (options === undefined) {
    return { type, payload: Schema.Void };
  }
  const { payload } = options;
  return { type, payload: Schema.isSchema(payload) ? payload : Schema.Struct(payload) };
}

export const Message = { make: makeMessage };

export type MessageGroup = {
  readonly messages: readonly MessageDefinition[];
};

export const MessageGroup = {
  make<const Messages extends readonly MessageDefinition[]>(...messages: Messages) {
    if (new Set(messages.map((message) => message.type)).size !== messages.length) {
      throw new Error("Message names must be unique within a group.");
    }

    // oxlint-disable-next-line typescript/no-extraneous-class -- Message groups are extended as classes.
    return class {
      static readonly messages = messages;
    };
  },
};

export type ActorState<Root extends State> = StateAndDescendants<Root>["Type"];

type MessageName<Messages extends MessageGroup> = Messages["messages"][number]["type"];

export type Transition<
  From extends State = State,
  Name extends string = string,
  To extends State = State,
> = {
  readonly from: From;
  readonly message: Name;
  readonly to: To;
};

export function transition<From extends State, const Name extends string, To extends State>(
  from: From,
  message: Name,
  to: To,
): Transition<From, Name, To> {
  return { from, message, to };
}

type TransitionInput<Root extends State, Rule extends Transition> = [Rule] extends [never]
  ? { readonly state: ActorState<Root> }
  : {
      readonly state: Rule["from"]["Type"];
      readonly updateState: (
        reduce: (state: Rule["from"]["Type"]) => Rule["to"]["Type"],
      ) => Effect.Effect<void>;
    };

type HandlersFor<
  Root extends State,
  Messages extends MessageGroup,
  Transitions extends readonly Transition[] | undefined,
> = {
  readonly [M in Messages["messages"][number] as M["type"]]: (
    input: { readonly payload: M["payload"]["Type"] } & (Transitions extends readonly Transition[]
      ? TransitionInput<Root, Extract<Transitions[number], { readonly message: M["type"] }>>
      : { readonly state: ActorState<Root> }),
  ) => Effect.Effect<
    Transitions extends undefined ? ActorState<Root> | void : void,
    unknown,
    unknown
  >;
};

export type ActorHandlers<Messages extends MessageGroup> = {
  readonly [M in Messages["messages"][number] as M["type"]]: (
    input: never,
  ) => Effect.Effect<unknown, unknown, unknown>;
};

type ActorDefinition<Root extends State, Messages extends MessageGroup> = {
  readonly id: string;
  readonly state: Root;
  readonly initial: State;
  readonly messages: Messages;
  readonly transitions: readonly Transition[] | undefined;
};

export type ActorImplementation<
  Root extends State,
  Messages extends MessageGroup,
  Handlers extends ActorHandlers<Messages>,
> = {
  readonly definition: ActorDefinition<Root, Messages>;
  readonly handlers: Handlers;
};

type HandlerResult<Handler> = Handler extends (input: never) => infer Result ? Result : never;

type VoidHandlers<Handlers> = {
  readonly [Name in keyof Handlers]: [Effect.Success<HandlerResult<Handlers[Name]>>] extends [void]
    ? unknown
    : never;
};

type ActorSend<Messages extends MessageGroup, Handlers extends ActorHandlers<Messages>> = {
  readonly [M in Messages["messages"][number] as M["type"]]: (
    payload: M["payload"]["Encoded"],
  ) => Effect.Effect<
    void,
    Schema.SchemaError | Effect.Error<HandlerResult<Handlers[M["type"]]>>,
    M["payload"]["DecodingServices"] | Effect.Services<HandlerResult<Handlers[M["type"]]>>
  >;
};

export function stateConstructor(value: unknown): unknown {
  return typeof value === "object" && value !== null ? value.constructor : undefined;
}

function isActorState<Root extends State>(root: Root, value: unknown): value is ActorState<Root> {
  return containsState([root], stateConstructor(value));
}

function resolveInitial(state: State): State {
  return state.definition.type === "compound" ? resolveInitial(state.definition.initial) : state;
}

export function Actor<Self>() {
  return <
    const Id extends string,
    const Fields extends Schema.Struct.Fields,
    const Root extends State,
    const Messages extends MessageGroup,
    const Transitions extends
      | readonly Transition<
          NoInfer<StateAndDescendants<Root>>,
          NoInfer<MessageName<Messages>>,
          NoInfer<StateAndDescendants<Root>>
        >[]
      | undefined = undefined,
  >(
    id: Id,
    fields: Fields,
    options: {
      readonly state: Root;
      readonly initial?: NoInfer<StateAndDescendants<Root>>;
      readonly messages: Messages;
      readonly transitions?: Transitions;
    },
  ) => {
    const { state, messages, transitions } = options;
    const initial = options.initial ?? state;

    if (!containsState([state], initial)) {
      throw new Error("The actor's initial state must belong to its state tree.");
    }

    for (const { from, message, to } of transitions ?? []) {
      if (!containsState([state], from) || !containsState([state], to)) {
        throw new Error(`Transition for "${message}" must connect states in the actor's tree.`);
      }
      if (!messages.messages.some(({ type }) => type === message)) {
        throw new Error(`Transition uses an undeclared message "${message}".`);
      }
    }

    const definition = {
      id,
      state,
      initial: resolveInitial(initial),
      messages,
      transitions,
    } as const;

    function implement<const Handlers extends HandlersFor<Root, Messages, Transitions>>(
      handlers: Handlers &
        Record<Exclude<keyof Handlers, MessageName<Messages>>, never> &
        (Transitions extends readonly Transition[] ? VoidHandlers<Handlers> : unknown),
    ) {
      return { definition, handlers };
    }

    return Object.assign(Schema.TaggedClass<Self>()(id, fields), { definition, implement });
  };
}

export function initialActorState<Root extends State>(
  definition: { readonly state: Root; readonly initial: State },
  override?: NoInfer<ActorState<Root>>,
): ActorState<Root> {
  const initial = override ?? definition.initial.make({});
  if (!isActorState(definition.state, initial)) {
    throw new Error("The actor's initial state must belong to its state tree.");
  }
  return initial;
}

export function createActorHandle<
  const Root extends State,
  const Messages extends MessageGroup,
  const Handlers extends ActorHandlers<Messages>,
>(
  implementation: ActorImplementation<Root, Messages, Handlers>,
  stateAccess: {
    readonly get: () => ActorState<Root>;
    readonly update: <Error, Requirements>(
      message: string,
      apply: (state: ActorState<Root>) => Effect.Effect<ActorState<Root>, Error, Requirements>,
    ) => Effect.Effect<void, Error, Requirements>;
  },
) {
  const { definition, handlers } = implementation;
  type Result = HandlerResult<Handlers[keyof Handlers]>;
  type Payload = Messages["messages"][number]["payload"];
  const send = Object.fromEntries(
    definition.messages.messages.map(({ type, payload }: Messages["messages"][number]) => {
      // The message schema and handler share this key in the actor's contract.
      const handle = handlers[type as keyof Handlers] as (input: {
        readonly state: ActorState<Root>;
        readonly payload: Payload["Type"];
        readonly updateState: (
          reduce: (state: ActorState<Root>) => ActorState<Root>,
        ) => Effect.Effect<void>;
      }) => Effect.Effect<ActorState<Root> | void, Effect.Error<Result>, Effect.Services<Result>>;
      const decode = Schema.decodeUnknownEffect<Payload>(payload);
      const transitions = definition.transitions?.filter((rule) => rule.message === type);
      return [
        type,
        (input: unknown) =>
          stateAccess.update(type, (state) =>
            Effect.gen(function* () {
              const payloadValue = yield* decode(input);
              const source = stateConstructor(state);
              const allowed = transitions?.filter(({ from }) => from === source) ?? [];
              if (transitions?.length && allowed.length === 0) return state;

              let next = state;
              let updated = false;
              const returned = yield* handle({
                state,
                payload: payloadValue,
                updateState: (reduce) =>
                  Effect.sync(() => {
                    if (updated) throw new Error(`Message "${type}" already updated its state.`);
                    const target = reduce(state);
                    if (!allowed.some(({ to }) => to === stateConstructor(target))) {
                      throw new Error(`Message "${type}" attempted an undeclared transition.`);
                    }
                    next = target;
                    updated = true;
                  }),
              });

              if (returned === undefined) return next;
              if (transitions !== undefined) {
                throw new Error(`Message "${type}" must update its state through updateState.`);
              }
              if (!isActorState(definition.state, returned)) {
                throw new Error(
                  `Message "${type}" returned a state outside the actor's state tree.`,
                );
              }
              return returned;
            }),
          ),
      ];
    }),
  ) as ActorSend<Messages, Handlers>;

  return { send, getState: stateAccess.get };
}

export function createActor<
  const Root extends State,
  const Messages extends MessageGroup,
  const Handlers extends ActorHandlers<Messages>,
>(
  implementation: ActorImplementation<Root, Messages, Handlers>,
  options?: { readonly initial?: NoInfer<ActorState<Root>> },
) {
  const current = SynchronizedRef.makeUnsafe(
    initialActorState(implementation.definition, options?.initial),
  );
  return createActorHandle(implementation, {
    get: () => SynchronizedRef.getUnsafe(current),
    update: (_message, apply) => SynchronizedRef.updateEffect(current, apply),
  });
}

type Trigger<TMessage extends AnyMessage> =
  | {
      readonly type: "message";
      readonly messageType: TMessage["type"];
    }
  | { readonly type: "after"; readonly delayMs: number };

type MachineTransition<TState extends State, TMessage extends AnyMessage> = {
  readonly from: TState;
  readonly to: TState;
  readonly trigger: Trigger<TMessage>;
};

type StateMachine<
  TState extends State,
  TMessage extends AnyMessage,
  Root extends TState = TState,
> = {
  readonly root: Root;
  readonly messages: Schema.Schema<TMessage>;
  readonly transitions: readonly MachineTransition<TState, TMessage>[];
};

export type { StateMachine };
