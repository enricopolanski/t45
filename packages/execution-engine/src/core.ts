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

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Ref from "effect/Ref";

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

export type ProgramOptions = {
  readonly input?: Schema.Top;
  readonly incoming?: MessageGroup;
  readonly outgoing?: MessageGroup;
  readonly output?: Schema.Top;
  readonly failure?: Schema.Top;
};

export type Program = {
  readonly definition: ProgramOptions & {
    readonly id: string;
    readonly type: "program";
  };
};

type Contract = Program["definition"];
type ProgramField<Field, Default> = Field extends Schema.Top ? Field["Type"] : Default;
type Input<C extends Contract> = ProgramField<C["input"], void>;
type Output<C extends Contract> = ProgramField<C["output"], void>;
type Failure<C extends Contract> = ProgramField<C["failure"], never>;

export function Program<Self>() {
  return <const Id extends string, const Options extends ProgramOptions>(
    id: Id,
    options: Options & Record<Exclude<keyof Options, keyof ProgramOptions>, never>,
  ) => {
    const definition = { ...options, id, type: "program" } as const;

    return class {
      declare readonly Type: Self;

      static readonly definition = definition;
      static readonly statechart = statechart(definition);
    };
  };
}

type Invocation<Member extends State = State> = Program & {
  readonly onDone?: Member;
  readonly onFailure?: Member;
  readonly forward?: readonly string[];
};

export function invoke<
  const P extends Program,
  const Options extends {
    readonly onDone?: State;
    readonly forward?: readonly MessageName<Incoming<P["definition"]>>[];
    readonly onFailure?: P["definition"]["failure"] extends Schema.Top ? State : never;
  },
>(
  program: P,
  options: Options & Record<Exclude<keyof Options, "onDone" | "onFailure" | "forward">, never>,
) {
  return { definition: program.definition as P["definition"], ...options };
}

type Delay = number | Extract<Duration.Input, `${number} ${string}`>;
type ScheduledTag<Messages extends MessageGroup> = Extract<
  Messages["messages"][number],
  { readonly payload: Schema.Void }
>["type"];

/** An `after` message fires once per state entry and remains manually sendable. */
export type Transition<
  Member extends State = State,
  Tag extends string = string,
  Scheduled extends string = Tag,
> = {
  readonly from: Member;
  readonly to: Member | readonly [Member, ...Member[]];
  readonly triggers?: Invocation<Member>;
} & (
  | { readonly tag: Tag; readonly after?: never }
  | { readonly tag: Scheduled; readonly after: Delay }
);

// The runtime and graph each consume one edge per possible destination.
export type TransitionEdge<Rule extends Transition = Transition> = Omit<
  Transition,
  "to" | "after"
> & {
  readonly to: State;
  readonly after?: Extract<Rule, { readonly after: Delay }>["after"];
};

export function transition<const Rule extends Transition>(
  rule: Rule & Record<Exclude<keyof Rule, keyof Transition>, never>,
): Rule {
  return rule;
}

type Destination<To> = To extends readonly State[] ? To[number] : To;

type Reducer<From, Payload, To> = (input: {
  readonly state: From;
  readonly payload: Payload;
}) => To;

type ReducerFor<Rule extends Transition, Payload> = Reducer<
  Rule["from"]["Type"],
  Payload,
  Destination<Rule["to"]>["Type"]
>;

type Rules = readonly Transition[];
type TriggeredProgram<T extends Rules> = Extract<T[number], { triggers: Program }>["triggers"];
type Outcome = "done" | "failed";
export type ProgramResult = { readonly outcome: Outcome; readonly payload: unknown };
type OutcomeRule<T extends Rules, Id extends string, Key extends "onDone" | "onFailure"> = Extract<
  T[number],
  { triggers: { definition: { id: Id } } & Record<Key, State> }
>;

type OutcomeReducers<T extends Rules, C extends Contract> = {
  readonly [
    Key in "onDone" | "onFailure" as OutcomeRule<T, C["id"], Key> extends never
      ? never
      : Key extends "onDone"
        ? "done"
        : "failed"
  ]: Reducer<
    Destination<OutcomeRule<T, C["id"], Key>["to"]>["Type"],
    Key extends "onDone" ? Output<C> : Failure<C>,
    OutcomeRule<T, C["id"], Key>["triggers"][Key]["Type"]
  >;
};

type ReducersFor<Messages extends MessageGroup, T extends Rules> = {
  readonly [M in Messages["messages"][number] as M["type"]]: ReducerFor<
    Extract<T[number], { tag: M["type"] }>,
    M["payload"]["Type"]
  >;
} & {
  readonly [
    P in TriggeredProgram<T> as P extends { onDone: State } | { onFailure: State }
      ? P["definition"]["id"]
      : never
  ]: OutcomeReducers<T, P["definition"]>;
};

export type ProgramEvent = { readonly tag: string; readonly payload: unknown };
type EventOf<Group> = Group extends MessageGroup
  ? {
      [M in Group["messages"][number] as M["type"]]: {
        readonly tag: M["type"];
        readonly payload: M["payload"]["Type"];
      };
    }[MessageName<Group>]
  : never;

type ProgramEffect<C extends Contract> = (args: {
  readonly input: Input<C>;
  readonly receive: Effect.Effect<EventOf<C["incoming"]>>;
  readonly emit: C["outgoing"] extends MessageGroup
    ? {
        readonly [M in C["outgoing"]["messages"][number] as M["type"]]: (
          payload: M["payload"]["Type"],
        ) => Effect.Effect<void>;
      }
    : undefined;
}) => Effect.Effect<Output<C>, Failure<C>, unknown>;

type ProgramOutput<Run> = Run extends (args: never) => infer Result
  ? Effect.Success<Result>
  : never;

type ProgramsFor<T extends Rules> = {
  readonly [P in TriggeredProgram<T> as P["definition"]["id"]]:
    | ProgramEffect<P["definition"]>
    | Statechart<P["definition"]>;
};

type ProgramBindings<T extends Rules, Programs> = [TriggeredProgram<T>] extends [never]
  ? { readonly programs?: never }
  : { readonly programs: Programs };

type ActorSend<Messages extends MessageGroup> = {
  readonly [M in Messages["messages"][number] as M["type"]]: (
    payload: M["payload"]["Encoded"],
  ) => Effect.Effect<void, Schema.SchemaError, M["payload"]["DecodingServices"]>;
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

type Incoming<C extends Contract> = C["incoming"] extends MessageGroup
  ? C["incoming"]
  : { readonly messages: readonly [] };
type ChartMessages<C extends Contract, Start extends string> = {
  readonly messages: readonly (
    | Incoming<C>["messages"][number]
    | ([Start] extends [never]
        ? never
        : MessageDefinition<Start, C["input"] extends Schema.Top ? C["input"] : Schema.Void>)
  )[];
};

type ChartOptions<
  Root extends State,
  T extends Rules,
  Start extends string,
  Done extends State,
  Failed extends State,
> = {
  readonly state: Root;
  readonly initial?: NoInfer<StateAndDescendants<Root>>;
  readonly transitions: T;
  readonly start?: Start;
  readonly done?: Done;
  readonly failed?: Failed;
};

type ResultMapper<Key extends string, Terminal extends State, Field> = [Terminal] extends [never]
  ? { readonly [K in Key]?: never }
  : Field extends Schema.Top
    ? { readonly [K in Key]: (state: Terminal["Type"]) => Field["Type"] }
    : { readonly [K in Key]?: never };

export type Statechart<C extends Contract = Contract> = {
  readonly definition: C & {
    readonly state: State;
    readonly initial: State;
    readonly transitions: readonly TransitionEdge[];
    readonly messages: MessageGroup;
    readonly start?: string;
    readonly done?: State;
    readonly failed?: State;
  };
  readonly programs?: Readonly<Record<string, unknown>>;
  readonly reduce: (
    state: unknown,
    tag: string,
    payload: unknown,
  ) =>
    | {
        readonly next: unknown;
        readonly rule: TransitionEdge;
        readonly emitted: ProgramEvent | undefined;
      }
    | undefined;
  readonly result: (state: unknown) => ProgramResult;
};

function compileTransitions(
  contract: Contract,
  messages: MessageGroup,
  options: ChartOptions<State, Rules, string, State, State>,
) {
  const { state, start, done, failed } = options;
  const initial = options.initial ?? state;

  const tags = new Set<string>(messages.messages.map(({ type }) => type));
  if (start !== undefined) {
    if (tags.has(start)) throw new Error("The start event must be private to the statechart.");
    tags.add(start);
  }
  if (
    start !== undefined &&
    !options.transitions.some((rule) => rule.tag === start && rule.from === resolveInitial(initial))
  ) {
    throw new Error("The start event must have a transition from the initial state.");
  }
  for (const member of [initial, done, failed]) {
    if (member && !containsState([state], member)) {
      throw new Error("Initial and terminal states must belong to the state tree.");
    }
  }
  if (failed && (!contract.failure || done === failed)) {
    throw new Error("A failure state needs a failure schema and must be distinct from success.");
  }

  // Expand invocation outcomes for graph consumers without exposing them as public messages.
  const transitions: TransitionEdge[] = [];
  const outcomes = new Map<string, { id: string; outcome: Outcome }>();
  for (const rule of options.transitions) {
    const { to, tag, triggers } = rule;
    if (!tags.has(tag)) throw new Error(`Transition uses an undeclared message "${tag}".`);
    if (rule.after !== undefined) {
      const delay = Duration.toMillis(rule.after);
      if (!Number.isFinite(delay) || delay < 0)
        throw new Error("Delays must be finite and non-negative.");
      const message = messages.messages.find(({ type }) => type === tag);
      if (message?.payload !== Schema.Void)
        throw new Error(`Scheduled message "${tag}" cannot require a payload.`);
    }
    const destinations = typeof to === "function" ? [to] : to;
    for (const target of destinations) transitions.push({ ...rule, to: target });
    if (!triggers) continue;
    const { id } = triggers.definition;
    for (const name of triggers.forward ?? []) {
      if (!messages.messages.some(({ type }) => type === name)) {
        throw new Error(`Cannot forward an undeclared message "${name}".`);
      }
    }
    function addOutcome(outcome: Outcome, target: State) {
      const name = `${id}.${outcome}`;
      if (tags.has(name) || tags.has(id)) throw new Error(`Ambiguous program outcome "${name}".`);
      outcomes.set(name, { id, outcome });
      for (const from of destinations) {
        if (
          !transitions.some((edge) => edge.from === from && edge.to === target && edge.tag === name)
        ) {
          transitions.push({ from, to: target, tag: name });
        }
      }
    }
    if (triggers.onDone) addOutcome("done", triggers.onDone);
    if (triggers.onFailure) addOutcome("failed", triggers.onFailure);
  }
  for (const { from, to, tag, triggers } of transitions) {
    if (!containsState([state], from) || !containsState([state], to)) {
      throw new Error(`Transition for "${tag}" must connect states in the actor's tree.`);
    }
    if (from === done || from === failed || (triggers && (to === done || to === failed))) {
      throw new Error("Terminal states cannot start work or have outgoing transitions.");
    }
  }

  return { initial: resolveInitial(initial), transitions, outcomes };
}

function statechart<const C extends Contract>(contract: C) {
  return <
    const Root extends State,
    const Start extends string = never,
    const Done extends NoInfer<StateAndDescendants<Root>> = never,
    const Failed extends (C["failure"] extends Schema.Top
      ? NoInfer<StateAndDescendants<Root>>
      : never) = never,
    const T extends readonly Transition<
      NoInfer<StateAndDescendants<Root>>,
      NoInfer<MessageName<Incoming<C>> | Start>,
      NoInfer<ScheduledTag<Incoming<C>>>
    >[] = [],
  >(
    options: ChartOptions<Root, T, Start, Done, Failed>,
  ) => {
    const messages = (contract.incoming ?? MessageGroup.make()) as Incoming<C>;
    const { initial, transitions, outcomes } = compileTransitions(contract, messages, options);
    const { done, failed } = options;
    const definition = {
      ...contract,
      ...options,
      initial,
      messages,
      transitions: transitions as readonly TransitionEdge<T[number]>[],
    } as const;

    type Reducers = ReducersFor<ChartMessages<C, Start>, T>;
    type Programs = ProgramsFor<T>;
    // TypeScript allows returning a value for void. A program's declared output is exact.
    type CheckedPrograms<Implementations extends Programs> = Implementations &
      Record<Exclude<keyof Implementations, keyof Programs>, never> & {
        readonly [K in keyof Programs]: [ProgramOutput<Implementations[K]>] extends [
          ProgramOutput<Programs[K]>,
        ]
          ? unknown
          : never;
      };

    function reducers(reducers: Reducers) {
      return reducers;
    }

    function programs<const Implementations extends Programs>(
      implementations: CheckedPrograms<Implementations>,
    ): Implementations {
      return implementations;
    }

    function implement<const Implementations extends Programs>(
      options: {
        readonly reducers: Reducers;
        readonly emit?: (state: ActorState<Root>) => EventOf<C["outgoing"]> | undefined;
      } & ResultMapper<"output", Done, C["output"]> &
        ResultMapper<"failure", Failed, C["failure"]> &
        ProgramBindings<T, CheckedPrograms<Implementations>>,
    ) {
      const handlers = new Map<string, Reducer<unknown, unknown, ActorState<Root>>>();
      const binding = options.reducers as Record<string, unknown>;
      for (const { tag } of transitions) {
        const lifecycle = outcomes.get(tag);
        const handler = lifecycle
          ? (binding[lifecycle.id] as Record<Outcome, unknown>)[lifecycle.outcome]
          : binding[tag];
        handlers.set(tag, handler as Reducer<unknown, unknown, ActorState<Root>>);
      }

      function reduce(current: unknown, tag: string, payload: unknown) {
        const source = stateConstructor(current);
        const allowed = transitions.filter((rule) => rule.tag === tag && rule.from === source);
        const handler = handlers.get(tag);
        if (!handler || allowed.length === 0) return undefined;
        const next = handler({ state: current, payload });
        const target = stateConstructor(next);
        const rule = allowed.find(({ to }) => to === target);
        if (!rule) throw new Error(`Message "${tag}" attempted an undeclared transition.`);
        return { next, rule, emitted: options.emit?.(next) };
      }

      function result(state: unknown): ProgramResult {
        if (failed && stateConstructor(state) === failed && options.failure) {
          return { outcome: "failed", payload: options.failure(state as Failed["Type"]) };
        }
        if (done && stateConstructor(state) === done) {
          return { outcome: "done", payload: options.output?.(state as Done["Type"]) };
        }
        throw new Error("Only a terminal state can produce a program result.");
      }

      return { definition, ...options, reduce, result };
    }

    return { definition, reducers, programs, implement };
  };
}

export function Actor<Self>() {
  return <
    const Id extends string,
    const Fields extends Schema.Struct.Fields,
    const Root extends State,
    const Messages extends MessageGroup,
    const T extends readonly Transition<
      NoInfer<StateAndDescendants<Root>>,
      NoInfer<MessageName<Messages>>,
      NoInfer<ScheduledTag<Messages>>
    >[],
  >(
    id: Id,
    fields: Fields,
    options: {
      readonly state: Root;
      readonly initial?: NoInfer<StateAndDescendants<Root>>;
      readonly messages: Messages;
      readonly transitions: T;
    },
  ) => {
    const contract = { id, type: "program", incoming: options.messages } as const;
    const chart = statechart(contract)(options);
    return Object.assign(Schema.TaggedClass<Self>()(id, fields), chart);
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

export function createActorHandle<Messages extends MessageGroup, Current>(
  messages: Messages,
  getState: () => Effect.Effect<Current>,
  dispatch: (tag: string, payload: unknown) => Effect.Effect<void>,
) {
  const send = Object.fromEntries(
    messages.messages.map(({ type, payload }: Messages["messages"][number]) => {
      const decode = Schema.decodeUnknownEffect<Messages["messages"][number]["payload"]>(payload);
      return [
        type,
        (input: unknown) => Effect.flatMap(decode(input), (value) => dispatch(type, value)),
      ];
    }),
  ) as ActorSend<Messages>;

  return { send, getState };
}

// Timers, programs and private start events need the scoped adapter.
export function createActor<
  const Chart extends Statechart & {
    readonly programs?: never;
    readonly definition: {
      readonly start?: never;
      readonly transitions: readonly { readonly after?: never }[];
    };
  },
>(
  implementation: Chart,
  options?: { readonly initial?: NoInfer<ActorState<Chart["definition"]["state"]>> },
) {
  type Current = ActorState<Chart["definition"]["state"]>;
  const current = Ref.makeUnsafe<Current>(
    initialActorState(implementation.definition, options?.initial),
  );
  return createActorHandle(
    implementation.definition.messages as Chart["definition"]["messages"],
    () => Ref.get(current),
    (tag, payload) =>
      Ref.update(
        current,
        (state) => (implementation.reduce(state, tag, payload)?.next as Current) ?? state,
      ),
  );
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
