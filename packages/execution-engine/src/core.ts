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
      | { readonly type: "parallel"; readonly states: States; readonly onDone: readonly [] }
      | {
          readonly type: "compound";
          readonly states: States;
          readonly initial: State;
          readonly onDone: readonly State[];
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

export type StateAndDescendants<TState extends State> = TState extends {
  readonly definition: {
    readonly states: infer Children extends States;
  };
}
  ? TState | StateAndDescendants<Children[number]>
  : TState;

// A parallel state is one snapshot. Its regions each hold their own active state.
type SnapshotState<TState extends State> = TState extends {
  readonly definition: {
    readonly type: "compound";
    readonly states: infer Children extends States;
  };
}
  ? TState | SnapshotState<Children[number]>
  : TState;

type RegionFields<Regions extends States> = {
  readonly [Region in Regions[number] as Region["definition"]["id"]]: Schema.withConstructorDefault<
    Schema.Union<readonly SnapshotState<Region>[]>
  >;
};

type CompletedState<S extends State> = S["definition"] extends {
  readonly type: "parallel";
  readonly states: infer Regions extends States;
}
  ? S["Type"] & {
      readonly [R in Regions[number] as R["definition"]["id"]]: R["definition"] extends {
        readonly onDone: infer Finals extends readonly State[];
      }
        ? Finals[number]["Type"]
        : never;
    }
  : S["Type"];

type CompoundOptions<TStates extends States, Finals extends readonly TStates[number][]> = {
  readonly states: TStates & UniqueIds<TStates>;
  readonly initial: NoInfer<SnapshotState<TStates[number]>>;
  readonly onDone?: Finals;
  readonly parallel?: never;
};

function containsState(states: States, target: unknown, includeRegions = true): boolean {
  return states.some((state) => {
    const { definition } = state;
    return (
      state === target ||
      (definition.type !== "atomic" &&
        (includeRegions || definition.type === "compound") &&
        containsState(definition.states, target, includeRegions))
    );
  });
}

function snapshotStates(state: State): State[] {
  return state.definition.type === "compound"
    ? [state, ...state.definition.states.flatMap(snapshotStates)]
    : [state];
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
    const Regions extends States,
  >(
    id: Id,
    fields: Fields,
    options: {
      readonly parallel: Regions & UniqueIds<Regions>;
      readonly states?: never;
      readonly initial?: never;
      readonly onDone?: never;
    },
  ): ReturnType<typeof taggedClass<Id, Fields & RegionFields<Regions>>> & {
    readonly definition: {
      readonly id: Id;
      readonly type: "parallel";
      readonly states: Regions;
      readonly onDone: readonly [];
    };
  };
  function defineState<
    const Id extends string,
    const Fields extends Schema.Struct.Fields,
    const TStates extends States,
    const Finals extends readonly NoInfer<TStates[number]>[] = readonly [],
  >(
    id: Id,
    fields: Fields,
    options: CompoundOptions<TStates, Finals>,
  ): ReturnType<typeof taggedClass<Id, Fields>> & {
    readonly definition: {
      readonly id: Id;
      readonly type: "compound";
      readonly states: TStates;
      readonly initial: SnapshotState<TStates[number]>;
      readonly onDone: Finals;
    };
  };
  function defineState<const Id extends string, const Fields extends Schema.Struct.Fields>(
    id: Id,
    fields: Fields,
    options?:
      | {
          readonly states: States;
          readonly initial: State;
          readonly onDone?: readonly State[];
        }
      | { readonly parallel: States },
  ) {
    if (options && "parallel" in options) {
      const regions = options.parallel;
      if (
        !regions.length ||
        new Set(regions.map((region) => region.definition.id)).size !== regions.length
      )
        throw new Error("Parallel regions must have distinct IDs and cannot be empty.");
      const regionFields = Object.fromEntries(
        regions.map((region) => {
          const key = region.definition.id;
          if (key in fields || key === "_tag")
            throw new Error(`Region "${key}" conflicts with a state field.`);
          const initial = resolveInitial(region);
          const schema = Schema.Union(snapshotStates(region));
          return [
            key,
            schema.pipe(Schema.withConstructorDefault(Effect.sync(() => initial.make({})))),
          ];
        }),
      );
      return Object.assign(taggedClass(id, { ...fields, ...regionFields }), {
        definition: { id, type: "parallel", states: regions, onDone: [] } as const,
      });
    }
    if (options !== undefined && !containsState(options.states, options.initial, false)) {
      throw new Error("The initial state must be a descendant.");
    }

    if (options?.onDone?.some((child) => !options.states.includes(child))) {
      throw new Error("A compound state can only declare its own children as final.");
    }

    const definition =
      options === undefined
        ? ({ id, type: "atomic" } as const)
        : ({
            id,
            type: "compound",
            states: options.states,
            initial: options.initial,
            onDone: options.onDone ?? [],
          } as const);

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

export type ActorState<Root extends State> = SnapshotState<Root>["Type"];

type MessageName<Messages extends MessageGroup> = Messages["messages"][number]["type"];

export type ProgramOptions = {
  readonly input?: Schema.Top;
  readonly incoming?: MessageGroup;
  readonly outgoing?: MessageGroup;
  readonly onDone?: States;
  readonly onError?: Schema.Top;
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
type Terminal<C extends Contract> = C extends { onDone: States } ? C["onDone"][number] : never;
type Output<C extends Contract> = [Terminal<C>] extends [never] ? void : Terminal<C>["Type"];
type ProgramError<C extends Contract> = ProgramField<C["onError"], never>;

export function Program<Self>() {
  return <const Id extends string, const Options extends ProgramOptions>(
    id: Id,
    options: Options &
      Record<Exclude<keyof Options, keyof ProgramOptions>, never> &
      (Options extends { onDone: States } ? UniqueIds<Options["onDone"]> : unknown) &
      (Options extends { onError: State } ? never : unknown),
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
  readonly onDone?: Readonly<Record<string, Member>>;
  readonly onError?: Member;
  readonly forward?: readonly string[];
};

type DoneTargets<C extends Contract> = Record<Terminal<C>["definition"]["id"], State>;

export function invoke<
  const P extends Program,
  const Options extends {
    readonly onDone?: P["definition"] extends { onDone: States }
      ? DoneTargets<P["definition"]>
      : never;
    readonly onError?: P["definition"] extends { onError: Schema.Top } ? State : never;
    readonly forward?: readonly MessageName<Incoming<P["definition"]>>[];
  },
>(
  program: P,
  options: Options &
    Record<Exclude<keyof Options, "onDone" | "onError" | "forward">, never> & {
      readonly onDone?: Record<
        Exclude<keyof Options["onDone"], keyof DoneTargets<P["definition"]>>,
        never
      >;
    },
) {
  return { definition: program.definition as P["definition"], ...options };
}

type Delay = number | Extract<Duration.Input, `${number} ${string}`>;
type ScheduledTag<Messages extends MessageGroup> = Extract<
  Messages["messages"][number],
  { readonly payload: Schema.Void }
>["type"];

type CompletionTransition<Member extends State> = Member extends State
  ? {
      readonly from: Member;
      readonly onDone: Extract<Member["definition"], { type: "compound" }>["onDone"][number];
      readonly tag?: never;
      readonly after?: never;
    }
  : never;

/** An `after` message fires once per state entry and remains manually sendable. */
export type Transition<
  Member extends State = State,
  Tag extends string = string,
  Scheduled extends string = Tag,
> = {
  readonly to: Member | readonly [Member, ...Member[]];
  readonly triggers?: Invocation<Member>;
} & (
  | { readonly from: Member; readonly tag: Tag; readonly after?: never; readonly onDone?: never }
  | {
      readonly from: Member;
      readonly tag: Scheduled;
      readonly after: Delay;
      readonly onDone?: never;
    }
  | CompletionTransition<Member>
);

// The runtime and graph each consume one edge per possible destination.
export type TransitionEdge<Rule extends Transition = Transition> = {
  readonly from: State;
  readonly to: State;
  readonly tag: string;
  readonly onDone?: State;
  readonly triggers?: Invocation;
  readonly after?: Extract<Rule, { readonly after: Delay }>["after"];
};

export function transition<const Rule extends Transition>(
  rule: Rule &
    Record<Exclude<keyof Rule, keyof Transition>, never> &
    (Rule extends { onDone: State } ? CompletionTransition<Rule["from"]> : unknown),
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
type OutcomeRule<T extends Rules, Id extends string, Key extends "onDone" | "onError"> = Extract<
  T[number],
  { triggers: { definition: { id: Id } } & Required<Pick<Invocation, Key>> }
>;

type OutcomeReducers<T extends Rules, C extends Contract> = {
  readonly [
    Key in "onDone" | "onError" as OutcomeRule<T, C["id"], Key> extends never ? never : Key
  ]: Key extends "onDone"
    ? {
        readonly [S in Terminal<C> as S["definition"]["id"]]: Reducer<
          Destination<OutcomeRule<T, C["id"], "onDone">["to"]>["Type"],
          S["Type"],
          OutcomeRule<T, C["id"], "onDone">["triggers"]["onDone"][S["definition"]["id"]]["Type"]
        >;
      }
    : Reducer<
        Destination<OutcomeRule<T, C["id"], "onError">["to"]>["Type"],
        ProgramError<C>,
        OutcomeRule<T, C["id"], "onError">["triggers"]["onError"]["Type"]
      >;
};

export function outcomeTag(id: string, terminal?: string) {
  return terminal === undefined ? `${id}.onError` : `${id}.onDone.${terminal}`;
}

type CompletionRules<T extends Rules> = Extract<T[number], { onDone: State }>;
type CompletionReducers<T extends Rules> = {
  readonly [From in CompletionRules<T>["from"] as From["definition"]["id"]]: {
    readonly onDone: {
      readonly [
        R in Extract<CompletionRules<T>, { from: From }> as R["onDone"]["definition"]["id"]
      ]: Reducer<
        CompletedState<R["onDone"]>,
        CompletedState<R["onDone"]>,
        Destination<R["to"]>["Type"]
      >;
    };
  };
};

type ReducersFor<Messages extends MessageGroup, T extends Rules> = CompletionReducers<T> & {
  readonly [M in Messages["messages"][number] as M["type"]]: ReducerFor<
    Extract<T[number], { tag: M["type"] }>,
    M["payload"]["Type"]
  >;
} & {
  readonly [
    P in TriggeredProgram<T> as P extends { onDone: unknown } | { onError: State }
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
}) => Effect.Effect<Output<C>, ProgramError<C>, unknown>;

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
  return containsState([root], stateConstructor(value), false);
}

function resolveInitial(state: State): State {
  return state.definition.type === "compound" ? resolveInitial(state.definition.initial) : state;
}

function startsIn(root: State, source: State): boolean {
  const initial = resolveInitial(root);
  return (
    initial === source ||
    (initial.definition.type === "parallel" &&
      initial.definition.states.some((region) => startsIn(region, source)))
  );
}

function regionValue(current: unknown, region: State) {
  return (current as Readonly<Record<string, unknown>>)[region.definition.id];
}

/** Includes the parallel parent as well as each independently active region value. */
export function* activeStates(current: unknown): Generator<{ state: State; value: unknown }> {
  const state = stateConstructor(current) as State;
  yield { state, value: current };
  if (state.definition.type === "parallel") {
    for (const region of state.definition.states) yield* activeStates(regionValue(current, region));
  }
}

// A declared parallel final is reached only once every region has reached its own final.
export function isComplete(state: State, value: unknown): boolean {
  if (state.definition.type !== "parallel") return true;
  return state.definition.states.every((region) => {
    const child = regionValue(value, region);
    const terminal = stateConstructor(child) as State;
    return (
      region.definition.type === "compound" &&
      region.definition.onDone.includes(terminal) &&
      isComplete(terminal, child)
    );
  });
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

type ChartOptions<Root extends State, T extends Rules, Start extends string> = {
  readonly state: Root;
  readonly initial?: NoInfer<SnapshotState<Root>>;
  readonly transitions: T;
  readonly start?: Start;
};

export type Statechart<C extends Contract = Contract> = {
  readonly definition: C & {
    readonly state: State;
    readonly initial: State;
    readonly transitions: readonly TransitionEdge[];
    readonly messages: MessageGroup;
    readonly start?: string;
  };
  readonly programs?: Readonly<Record<string, unknown>>;
  readonly reduce: (
    state: unknown,
    tag: string,
    payload: unknown,
    source?: State,
  ) =>
    | {
        readonly next: unknown;
        /** The first selected rule, in region declaration order. */
        readonly rule: TransitionEdge;
        readonly steps: readonly { readonly rule: TransitionEdge; readonly next: unknown }[];
        readonly emitted: ProgramEvent | undefined;
      }
    | undefined;
};

function compileTransitions(
  contract: Contract,
  messages: MessageGroup,
  options: ChartOptions<State, Rules, string>,
) {
  const { state, start } = options;
  const terminals = new Set<State>(contract.onDone);
  const initial = options.initial ?? state;

  const tags = new Set<string>(messages.messages.map(({ type }) => type));
  if (start !== undefined) {
    if (tags.has(start)) throw new Error("The start event must be private to the statechart.");
    tags.add(start);
  }
  if (
    start !== undefined &&
    !options.transitions.some((rule) => rule.tag === start && startsIn(initial, rule.from))
  ) {
    throw new Error("The start event must have a transition from the initial state.");
  }
  for (const member of [initial, ...terminals]) {
    if (!containsState([state], member, false)) {
      throw new Error("Initial and terminal states must belong to the state tree.");
    }
  }

  const regions = new Map<State, State | undefined>();
  function indexState(parent: State, region?: State) {
    if (regions.has(parent) && regions.get(parent) !== region) {
      throw new Error(
        `State "${parent.definition.id}" cannot belong to multiple parallel regions.`,
      );
    }
    regions.set(parent, region);
    if (parent.definition.type === "atomic") return;
    for (const child of parent.definition.onDone) terminals.add(child);
    for (const child of parent.definition.states) {
      indexState(child, parent.definition.type === "parallel" ? child : region);
    }
  }
  indexState(state);

  // Expand invocation outcomes for graph consumers without exposing them as public messages.
  const transitions: TransitionEdge[] = [];
  const outcomes = new Map<string, { id: string; terminal: string | undefined }>();
  function registerOutcome(id: string, terminal?: string) {
    const name = outcomeTag(id, terminal);
    if (tags.has(name) || tags.has(id)) throw new Error(`Ambiguous outcome "${name}".`);
    outcomes.set(name, { id, terminal });
    return name;
  }

  for (const rule of options.transitions) {
    const { from, to, triggers, onDone } = rule;
    let tag: string;
    if (onDone) {
      if (from.definition.type !== "compound" || !from.definition.onDone.includes(onDone)) {
        throw new Error("Completion transitions require a declared final child.");
      }
      tag = registerOutcome(from.definition.id, onDone.definition.id);
    } else {
      tag = rule.tag;
      if (!tags.has(tag)) throw new Error(`Transition uses an undeclared message "${tag}".`);
    }
    if (rule.after !== undefined) {
      const delay = Duration.toMillis(rule.after);
      if (!Number.isFinite(delay) || delay < 0)
        throw new Error("Delays must be finite and non-negative.");
      const message = messages.messages.find(({ type }) => type === tag);
      if (message?.payload !== Schema.Void)
        throw new Error(`Scheduled message "${tag}" cannot require a payload.`);
    }
    const destinations = typeof to === "function" ? [to] : to;
    for (const target of destinations) transitions.push({ ...rule, tag, to: target });
    if (!triggers) continue;
    const { id } = triggers.definition;
    for (const name of triggers.forward ?? []) {
      if (!messages.messages.some(({ type }) => type === name)) {
        throw new Error(`Cannot forward an undeclared message "${name}".`);
      }
    }
    function addOutcome(target: State, terminal?: string) {
      const name = registerOutcome(id, terminal);
      for (const from of destinations) {
        if (
          !transitions.some((edge) => edge.from === from && edge.to === target && edge.tag === name)
        ) {
          transitions.push({ from, to: target, tag: name });
        }
      }
    }
    for (const [terminal, target] of Object.entries(triggers.onDone ?? {})) {
      addOutcome(target, terminal);
    }
    if (triggers.onError) addOutcome(triggers.onError);
  }
  for (const { from, to, tag, triggers } of transitions) {
    if (!regions.has(from) || !regions.has(to)) {
      throw new Error(`Transition for "${tag}" must connect states in the actor's tree.`);
    }
    const region = regions.get(to);
    if (region && !containsState([region], from)) {
      throw new Error(`Transition for "${tag}" must enter the whole parallel state.`);
    }
    if (terminals.has(from) || (triggers && terminals.has(to))) {
      throw new Error("Terminal states cannot start work or have outgoing transitions.");
    }
  }

  return { initial: resolveInitial(initial), transitions, outcomes };
}

function statechart<const C extends Contract>(contract: C) {
  return <
    const Root extends State,
    const Start extends string = never,
    const T extends readonly Transition<
      NoInfer<StateAndDescendants<Root>>,
      NoInfer<MessageName<Incoming<C>> | Start>,
      NoInfer<ScheduledTag<Incoming<C>>>
    >[] = [],
  >(
    options: ChartOptions<Root, T, Start> &
      ([Terminal<C>] extends [NoInfer<SnapshotState<Root>>] ? unknown : never),
  ) => {
    const messages = (contract.incoming ?? MessageGroup.make()) as Incoming<C>;
    const { initial, transitions, outcomes } = compileTransitions(contract, messages, options);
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
      } & ProgramBindings<T, CheckedPrograms<Implementations>>,
    ) {
      const handlers = new Map<string, Reducer<unknown, unknown, unknown>>();
      const binding = options.reducers as Record<string, unknown>;
      for (const { tag } of transitions) {
        const lifecycle = outcomes.get(tag);
        let handler = binding[tag];
        if (lifecycle) {
          const handlersForOutcome = binding[lifecycle.id] as {
            onDone: Record<string, unknown>;
            onError: unknown;
          };
          handler =
            lifecycle.terminal === undefined
              ? handlersForOutcome.onError
              : handlersForOutcome.onDone[lifecycle.terminal];
        }
        handlers.set(tag, handler as Reducer<unknown, unknown, unknown>);
      }

      function reduce(current: unknown, tag: string, payload: unknown, source?: State) {
        const handler = handlers.get(tag);
        if (!handler) return undefined;
        const candidates = transitions.filter((rule) => rule.tag === tag);
        type Step = { readonly rule: TransitionEdge; readonly next: unknown };
        type Result = { readonly next: unknown; readonly steps: Step[] };

        const visit = (value: unknown): Result | undefined => {
          const state = stateConstructor(value) as State;
          if (state.definition.type === "parallel") {
            const steps: Step[] = [];
            const updates: Record<string, unknown> = {};
            for (const region of state.definition.states) {
              const result = visit(regionValue(value, region));
              if (!result) continue;
              // Leaving the parallel state preempts updates in its other regions.
              if (!containsState([region], stateConstructor(result.next), false)) return result;
              updates[region.definition.id] = result.next;
              steps.push(...result.steps);
            }
            if (steps.length)
              return { next: state.make({ ...(value as object), ...updates }), steps };
          }
          if (source && source !== state) return undefined;
          const allowed = candidates.filter((rule) => (rule.onDone ?? rule.from) === state);
          if (!allowed.length) return undefined;
          const next = handler({ state: value, payload });
          const rule = allowed.find(({ to }) => to === stateConstructor(next));
          if (!rule) throw new Error(`Message "${tag}" attempted an undeclared transition.`);
          return { next, steps: [{ rule, next }] };
        };

        const result = visit(current);
        if (!result) return undefined;
        return {
          ...result,
          rule: result.steps[0]!.rule,
          emitted: options.emit?.(result.next as ActorState<Root>),
        };
      }

      return { definition, ...options, reduce };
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
      readonly initial?: NoInfer<SnapshotState<Root>>;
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
  const completions = new Map<State, string>();
  for (const { onDone, tag } of implementation.definition.transitions) {
    if (onDone) completions.set(onDone, tag);
  }
  function settle(state: Current): Current {
    while (completions.size > 0) {
      const completion = [...activeStates(state)].find(
        ({ state, value }) => completions.has(state) && isComplete(state, value),
      );
      if (!completion) break;
      const tag = completions.get(completion.state)!;
      const result = implementation.reduce(state, tag, completion.value, completion.state);
      if (!result) throw new Error(`Missing completion transition for "${tag}".`);
      state = result.next as Current;
    }
    return state;
  }
  const current = Ref.makeUnsafe<Current>(
    settle(initialActorState(implementation.definition, options?.initial)),
  );
  return createActorHandle(
    implementation.definition.messages as Chart["definition"]["messages"],
    () => Ref.get(current),
    (tag, payload) =>
      Ref.update(current, (state) =>
        settle((implementation.reduce(state, tag, payload)?.next as Current) ?? state),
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
