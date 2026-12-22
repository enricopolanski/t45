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

import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

export type State<Id extends string = string> = Schema.Top &
  (abstract new (...args: never[]) => unknown) & {
    readonly definition: { readonly id: Id; readonly description?: string } & (
      | { readonly type: "atomic" }
      | { readonly type: "parallel"; readonly states: States }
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

/** What a drawing says about the state, in words. */
type StateWords = { readonly description?: string };

type CompoundOptions<TStates extends States> = StateWords & {
  readonly states: TStates & UniqueIds<TStates>;
  readonly initial: NoInfer<SnapshotState<TStates[number]>>;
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
    options?: StateWords & {
      readonly states?: never;
      readonly initial?: never;
      readonly parallel?: never;
    },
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
    options: StateWords & {
      readonly parallel: Regions & UniqueIds<Regions>;
      readonly states?: never;
      readonly initial?: never;
    },
  ): ReturnType<typeof taggedClass<Id, Fields & RegionFields<Regions>>> & {
    readonly definition: {
      readonly id: Id;
      readonly type: "parallel";
      readonly states: Regions;
    };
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
    readonly definition: {
      readonly id: Id;
      readonly type: "compound";
      readonly states: TStates;
      readonly initial: SnapshotState<TStates[number]>;
    };
  };
  function defineState<const Id extends string, const Fields extends Schema.Struct.Fields>(
    id: Id,
    fields: Fields,
    {
      description,
      ...options
    }: StateWords & {
      readonly states?: States | undefined;
      readonly initial?: State | undefined;
      readonly parallel?: States | undefined;
    } = {},
  ) {
    const words = description === undefined ? {} : { description };
    if (options.parallel) {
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
        definition: { id, ...words, type: "parallel", states: regions } as const,
      });
    }
    const { states, initial } = options;
    if (states && !containsState(states, initial, false)) {
      throw new Error("The initial state must be a descendant.");
    }

    const definition =
      states && initial
        ? ({ id, ...words, type: "compound", states, initial } as const)
        : ({ id, ...words, type: "atomic" } as const);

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

export type ActorOptions = {
  readonly input?: Schema.Top;
  readonly incoming?: MessageGroup;
  readonly outgoing?: MessageGroup;
};

export type Actor = {
  readonly definition: ActorOptions & {
    readonly id: string;
    readonly type: "actor" | "program";
  };
};

export type Need = "shell" | "browser";

export type Tool = {
  readonly input: Schema.Top;
  readonly output: Schema.Top;
  readonly error: Schema.Top;
};
export type Tools = { readonly [name: string]: Tool };
/** Each tool is a function of one input: its call crosses to another process. */
export type ToolsOf<T extends Tools> = {
  readonly [K in keyof T]: (
    input: T[K]["input"]["Type"],
  ) => Effect.Effect<T[K]["output"]["Type"], T[K]["error"]["Type"]>;
};

/** Tools a program can use, as an Effect service, and what the place it runs in must have. */
export function Capability<Self>() {
  return <const Id extends string, const T extends Tools>(
    id: Id,
    options: { readonly needs: readonly Need[]; readonly tools: T },
  ) =>
    class extends Context.Service<Self, ToolsOf<T>>()(id) {
      static readonly needs = options.needs;
      static readonly tools = options.tools;
    };
}

type Capabilities = readonly {
  readonly key: string;
  readonly needs: readonly Need[];
  readonly tools: Tools;
}[];

/** What an implementation needs, read without running it. */
export function needsOf(
  capabilities: readonly { readonly needs: readonly Need[] }[],
): readonly Need[] {
  return [...new Set(capabilities.flatMap(({ needs }) => needs))];
}

/**
 * An actor that another one starts. Its parent sees the messages in `outgoing` and how it stopped,
 * nothing else: whether it's code or a chart, and which capabilities it uses, belongs to its
 * implementation.
 */
export type Program = Actor & { readonly definition: { readonly type: "program" } };

type Contract = Actor["definition"];
type Input<C extends Contract> = C["input"] extends Schema.Top ? C["input"]["Type"] : void;

// How a program stopped. The engine reports it, since it outlives the program.
export class Ended extends State<Ended>()("Ended", {}) {}
export class Failed extends State<Failed>()("Failed", { error: Schema.String }) {}
export class Cancelled extends State<Cancelled>()("Cancelled", {}) {}
export class Lost extends State<Lost>()("Lost", {
  /** What died, if the place could still say it. Without one, it's the runner that went away. */
  reason: Schema.optionalKey(Schema.String),
}) {}
class Stopped extends State<Stopped>()(
  "Stopped",
  {},
  { states: [Ended, Failed, Cancelled, Lost], initial: Ended },
) {}

/** How one program stopped, such as `CheckLinks.Failed`. `CheckLinks.Stopped` is any of them. */
type Stop<Id extends string = string, S extends State = State> = {
  readonly program: Id;
  readonly state: S;
};
export function stopTag(program: string, state: State) {
  return `${program}.${state.definition.id}`;
}

export function Actor<Self>() {
  return <const Id extends string, const Options extends ActorOptions>(
    id: Id,
    options: Options & Record<Exclude<keyof Options, keyof ActorOptions>, never>,
  ) => {
    const definition = { ...options, id, type: "actor" } as const;

    return class {
      declare readonly Type: Self;

      static readonly definition = definition;
      static readonly statechart = statechart(definition);
    };
  };
}

export function Program<Self>() {
  return <const Id extends string, const Options extends ActorOptions>(
    id: Id,
    options: Options & Record<Exclude<keyof Options, keyof ActorOptions>, never>,
  ) => {
    const definition = { ...options, id, type: "program" } as const;

    /** Writes the program as code. `statechart` writes it as a chart. */
    function implement<const Listed extends Capabilities = [], Answer = void>(
      code: {
        readonly capabilities?: Listed;
        readonly run: (
          args: RunArgs<typeof definition>,
        ) => Effect.Effect<Answer, unknown, Context.Service.Identifier<Listed[number]>>;
      } & ([Answer] extends [void] ? unknown : { readonly error: "Answers are messages" }),
    ) {
      return { definition, capabilities: [] as Capabilities, ...code };
    }

    return class {
      declare readonly Type: Self;

      static readonly implement = implement;
      static readonly definition = definition;
      static readonly statechart = statechart(definition);
      static readonly Stopped = { program: id, state: Stopped };
      static readonly Ended = { program: id, state: Ended };
      static readonly Failed = { program: id, state: Failed };
      static readonly Cancelled = { program: id, state: Cancelled };
      static readonly Lost = { program: id, state: Lost };
    };
  };
}

type Invocation = Program & { readonly forward?: readonly string[] };

export function invoke<
  const P extends Program,
  const Options extends { readonly forward?: readonly MessageName<Incoming<P["definition"]>>[] },
>(program: P, options: Options & Record<Exclude<keyof Options, "forward">, never>) {
  return { definition: program.definition as P["definition"], ...options };
}

/** A program that gives `remote`, which the chart already runs, one message, and ends with its first answer. */
export type Instruction = {
  readonly type: "instruction";
  readonly remote: string;
  readonly tag: string;
};

export function instruct<const P extends Program, const Tag extends string>(
  remote: P,
  tag: Tag,
): Instruction {
  return { type: "instruction", remote: remote.definition.id, tag };
}

export function isInstruction(implementation: unknown): implementation is Instruction {
  return Predicate.hasProperty(implementation, "type") && implementation.type === "instruction";
}

/** One state, or states of different regions: then the transition applies while all are active. */
type From<Member extends State> = Member | readonly [Member, Member, ...Member[]];
type FromValue<F> = F extends readonly State[]
  ? { readonly [K in keyof F]: F[K] extends State ? F[K]["Type"] : never }
  : F extends State
    ? F["Type"]
    : never;

type Delay = number | Extract<Duration.Input, `${number} ${string}`>;
type ScheduledTag<Messages extends MessageGroup> = Extract<
  Messages["messages"][number],
  { readonly payload: Schema.Void }
>["type"];

/** The questions on the way to a state, in order, each with the answer that leads on. */
export type Answers = { readonly [question: string]: string };
/** The answers that lead to a state, or a list of them when more than one way leads there. */
export type Reasons = Answers | readonly [Answers, ...Answers[]];
/** A question, and the answer taken. */
export type Step = { readonly question: string; readonly answer: string };
/** One way to a state: its questions and answers in order. */
export type Path = readonly Step[];

/**
 * An `after` message fires once per state entry and remains manually sendable. `when` says how
 * the program of `from` stopped. `description` says in words why the reducer picks each target: the
 * questions on the way, each with its answer. The reducer still decides; a drawing makes a diamond
 * of each question, with a line for each answer.
 */
export type Transition<
  Member extends State = State,
  Tag extends string = string,
  Scheduled extends string = Tag,
> = {
  readonly to: Member | readonly [Member, ...Member[]];
  readonly triggers?: Invocation;
  readonly description?: { readonly [Id in Member["definition"]["id"]]?: Reasons };
} & (
  | {
      readonly from: From<Member>;
      readonly tag: Tag;
      readonly after?: never;
      readonly when?: never;
    }
  | {
      readonly from: From<Member>;
      readonly tag: Scheduled;
      readonly after: Delay;
      readonly when?: never;
    }
  | {
      readonly from: From<Member>;
      readonly when: Stop;
      readonly tag?: never;
      readonly after?: never;
    }
);

// The runtime and graph each consume one edge per possible destination.
export type TransitionEdge<Rule extends Transition = Transition> = {
  readonly from: State;
  /** States of `from`'s regions that must all be active. */
  readonly all?: readonly State[];
  readonly to: State;
  readonly tag: string;
  readonly when?: Stop;
  readonly triggers?: Invocation;
  readonly after?: Extract<Rule, { readonly after: Delay }>["after"];
  /** Why this target, as paths. */
  readonly description?: readonly Path[];
};

const toPaths = (reasons: Reasons): readonly Path[] =>
  (Array.isArray(reasons) ? (reasons as readonly Answers[]) : [reasons as Answers]).map((answers) =>
    Object.entries(answers).map(([question, answer]) => ({ question, answer })),
  );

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
  FromValue<Rule["from"]>,
  Payload,
  Destination<Rule["to"]>["Type"]
>;

type Rules = readonly Transition[];
type TriggeredProgram<T extends Rules> = Extract<T[number], { triggers: Program }>["triggers"];
type ProgramMessage<T extends Rules> = Extract<
  TriggeredProgram<T>["definition"],
  { outgoing: MessageGroup }
>["outgoing"]["messages"][number];
type TagOf<T extends Rules> = Extract<T[number], { tag: string }>["tag"];
type StopRule<T extends Rules> = Extract<T[number], { when: Stop }>;

/** The ways a program can stop that the chart has no transition for. */
type Unhandled<T extends Rules, P = TriggeredProgram<T>> = P extends Program
  ? UnhandledStop<
      P["definition"]["id"],
      Extract<StopRule<T>["when"], { program: P["definition"]["id"] }>["state"]
    >
  : never;
type UnhandledStop<Id extends string, Handled extends State> = typeof Stopped extends Handled
  ? never
  : `${Id}.${Exclude<(typeof Stopped.definition.states)[number], Handled>["definition"]["id"]}`;

/** A program gets its input from the state it starts in. */
type MissingInput<Rule> = Rule extends {
  readonly to: infer To;
  readonly triggers: {
    readonly definition: {
      readonly id: infer Id extends string;
      readonly input: infer I extends Schema.Top;
    };
  };
}
  ? MissingIn<Destination<To>, I["Type"], Id>
  : never;
type MissingIn<S, Required, Id extends string> = S extends State
  ? S["Type"] extends Required
    ? never
    : `${S["definition"]["id"]} doesn't have the input of ${Id}`
  : never;

type IdOf<S> = S extends State ? S["definition"]["id"] : never;
/** A description names only states the transition can go to. */
type Undescribed<Rule> = Rule extends {
  readonly to: infer To;
  readonly description: infer Words;
}
  ? Exclude<keyof Words, IdOf<Destination<To>>> extends infer Id extends string
    ? `${Id} is described but isn't a target`
    : never
  : never;

type CheckedTransitions<T extends Rules, Own extends string> = [Unhandled<T>] extends [never]
  ? [Exclude<TagOf<T>, Own | ProgramMessage<T>["type"]>] extends [never]
    ? [MissingInput<T[number]>] extends [never]
      ? [Undescribed<T[number]>] extends [never]
        ? unknown
        : { readonly error: Undescribed<T[number]> }
      : { readonly error: MissingInput<T[number]> }
    : { readonly error: `Undeclared message ${Exclude<TagOf<T>, Own | ProgramMessage<T>["type"]>}` }
  : { readonly error: `Missing a transition for ${Unhandled<T>}` };

type ReducersFor<Messages extends MessageGroup, T extends Rules> = {
  readonly [Tag in TagOf<T>]: ReducerFor<
    Extract<T[number], { tag: Tag }>,
    Extract<Messages["messages"][number] | ProgramMessage<T>, { type: Tag }>["payload"]["Type"]
  >;
} & {
  readonly [Id in StopRule<T>["when"]["program"]]: {
    readonly [
      S in Extract<StopRule<T>["when"], { program: Id }>["state"] as S["definition"]["id"]
    ]: ReducerFor<
      Extract<T[number], { when: Stop<Id, S> }>,
      S["definition"] extends { readonly states: infer Children extends States }
        ? Children[number]["Type"]
        : S["Type"]
    >;
  };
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

type RunArgs<C extends Contract> = {
  readonly input: Input<C>;
  readonly receive: Effect.Effect<EventOf<C["incoming"]>>;
  readonly emit: C["outgoing"] extends MessageGroup
    ? {
        readonly [M in C["outgoing"]["messages"][number] as M["type"]]: (
          payload: M["payload"]["Type"],
        ) => Effect.Effect<void>;
      }
    : undefined;
};

/** A program written as code. The runner starts it in a place that has what its capabilities need. */
export type Code<C extends Contract = Contract, Requirements = unknown> = {
  readonly definition: C;
  readonly capabilities: Capabilities;
  readonly run: (args: RunArgs<C>) => Effect.Effect<void, unknown, Requirements>;
};

// TypeScript allows returning a value for void, but nobody would receive it.
type ReturnsNothing<Implementation> = Implementation extends (args: never) => infer Result
  ? [Effect.Success<Result>] extends [void]
    ? unknown
    : { readonly error: "Answers are messages" }
  : unknown;

type ProgramsFor<T extends Rules> = {
  readonly [P in TriggeredProgram<T> as P["definition"]["id"]]:
    | Code<P["definition"]>
    | Statechart<P["definition"]>
    | Instruction
    // A program without capabilities may be written in place.
    | ((args: RunArgs<P["definition"]>) => Effect.Effect<void, unknown>);
};

type ProgramBindings<T extends Rules, Programs> = [TriggeredProgram<T>] extends [never]
  ? { readonly programs?: never }
  : { readonly programs: Programs };

/** A command's reply: accepted, with the state after it, or refused, and why. */
export class Accepted<Current = unknown> extends Data.TaggedClass("Accepted")<{
  readonly state: Current;
}> {}
export class Refused extends Data.TaggedClass("Refused")<{ readonly reason: string }> {}
export type Reply<Current = unknown> = Accepted<Current> | Refused;

/** Why a command the current state has no transition for is refused. */
export function noTransition(tag: string, current: unknown) {
  const { id } = (stateConstructor(current) as State).definition;
  return new Refused({ reason: `"${id}" has no transition for "${tag}".` });
}

/** The command's id, chosen by its sender, and the version its sender worked with. */
export type SendOptions = { readonly id?: string; readonly version?: string };

type ActorSend<Messages extends MessageGroup, Current, Options extends readonly unknown[]> = {
  readonly [M in Messages["messages"][number] as M["type"]]: (
    payload: M["payload"]["Encoded"],
    ...options: Options
  ) => Effect.Effect<Reply<Current>, never, M["payload"]["DecodingServices"]>;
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

/**
 * A chart ends in a state where nothing can happen anymore: no message from outside has a transition
 * there, and none of the programs still `running` can cause one.
 */
export function isAtEnd(
  { messages, transitions }: Statechart["definition"],
  current: unknown,
  running: readonly Program[],
): boolean {
  const active = new Set([...activeStates(current)].map(({ state }) => state));
  const outside = new Set(messages.messages.map(({ type }) => type));
  return !transitions.some(
    ({ from, all = [from], tag, when }) =>
      all.every((state) => active.has(state)) &&
      (outside.has(tag) ||
        running.some(
          ({ definition: { id, outgoing } }) =>
            when?.program === id || outgoing?.messages.some(({ type }) => type === tag),
        )),
  );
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

/** A transition applies in its own state, or in every region if that state is parallel. */
export function reaches(from: State, state: State) {
  return from === state || (from.definition.type === "parallel" && containsState([from], state));
}

/** The parallel state whose regions hold these states, one each. */
function joinOf(root: State, all: readonly State[]): { from: State; all: readonly State[] } {
  const find = (state: State): State | undefined => {
    const { definition } = state;
    if (definition.type === "atomic") return undefined;
    for (const child of definition.states) {
      const found = find(child);
      if (found) return found;
    }
    if (definition.type !== "parallel") return undefined;
    const held = definition.states.map((region) =>
      all.filter((one) => containsState([region], one)),
    );
    return held.flat().length === all.length && held.every(({ length }) => length < 2)
      ? state
      : undefined;
  };
  const from = find(root);
  if (from) return { from, all };
  const names = all.map(({ definition }) => `"${definition.id}"`).join(" and ");
  throw new Error(`${names} can't be active together.`);
}

function compileTransitions(
  { type }: Contract,
  messages: MessageGroup,
  options: ChartOptions<State, Rules, string>,
) {
  const { state, start } = options;
  const initial = options.initial ?? state;

  const tags = new Set<string>(messages.messages.map(({ type }) => type));
  if (start !== undefined) {
    if (tags.has(start)) throw new Error("The start event must be private to the statechart.");
    tags.add(start);
  }
  if (
    start !== undefined &&
    !options.transitions.some(
      ({ tag, from }) => tag === start && typeof from === "function" && startsIn(initial, from),
    )
  ) {
    throw new Error("The start event must have a transition from the initial state.");
  }
  if (!containsState([state], initial, false)) {
    throw new Error("The initial state must belong to the state tree.");
  }

  const regions = new Map<State, State | undefined>();
  function indexState(parent: State, region?: State) {
    if (regions.has(parent) && regions.get(parent) !== region) {
      throw new Error(
        `State "${parent.definition.id}" cannot belong to multiple parallel regions.`,
      );
    }
    regions.set(parent, region);
    if (containsState([Stopped], parent) && (parent !== Failed || region || type === "actor")) {
      throw new Error(`Only a program can go to "Failed", and the other stops aren't states.`);
    }
    if (parent.definition.type === "atomic") return;
    for (const child of parent.definition.states) {
      indexState(child, parent.definition.type === "parallel" ? child : region);
    }
  }
  indexState(state);

  for (const { triggers } of options.transitions) {
    for (const { type } of triggers?.definition.outgoing?.messages ?? []) {
      if (type === start) throw new Error("The start event must be private to the statechart.");
      tags.add(type);
    }
  }
  for (const { when } of options.transitions) {
    if (when && (tags.has(when.program) || tags.has(stopTag(when.program, when.state)))) {
      throw new Error(`A message has the name of the program "${when.program}".`);
    }
  }
  const transitions: TransitionEdge[] = [];
  for (const { description, ...rule } of options.transitions) {
    const { to, triggers, when } = rule;
    const source: { from: State; all?: readonly State[] } =
      typeof rule.from === "function" ? { from: rule.from } : joinOf(state, rule.from);
    const tag = when ? stopTag(when.program, when.state) : rule.tag;
    if (!when && !tags.has(tag)) {
      throw new Error(`Transition uses an undeclared message "${tag}".`);
    }
    if (rule.after !== undefined) {
      const delay = Duration.toMillis(rule.after);
      if (!Number.isFinite(delay) || delay < 0)
        throw new Error("Delays must be finite and non-negative.");
      if (delay > 0 && typeof rule.from !== "function")
        throw new Error(`Only a single state can have a delay: "${tag}" waits for several.`);
      const message = messages.messages.find(({ type }) => type === tag);
      if (message?.payload !== Schema.Void)
        throw new Error(`Scheduled message "${tag}" cannot require a payload.`);
    }
    const destinations = typeof to === "function" ? [to] : to;
    for (const id of Object.keys(description ?? {}))
      if (!destinations.some(({ definition }) => definition.id === id))
        throw new Error(`"${id}" is described on "${tag}" but isn't one of its targets.`);
    for (const target of destinations) {
      const same = transitions.find(
        (edge) =>
          edge.from === source.from &&
          edge.all === source.all &&
          edge.tag === tag &&
          edge.to === target,
      );
      if (same && same.triggers?.definition.id !== triggers?.definition.id)
        throw new Error(
          `"${source.from.definition.id}" goes to "${target.definition.id}" on "${tag}" with different programs.`,
        );
      const reasons = description?.[target.definition.id as keyof typeof description];
      transitions.push({
        ...rule,
        ...source,
        tag,
        to: target,
        ...(reasons !== undefined && { description: toPaths(reasons) }),
      });
    }
    for (const name of triggers?.forward ?? []) {
      if (!messages.messages.some(({ type }) => type === name)) {
        throw new Error(`Cannot forward an undeclared message "${name}".`);
      }
    }
  }
  for (const { from, to, tag, triggers } of transitions) {
    if (!regions.has(from) || !regions.has(to)) {
      throw new Error(`Transition for "${tag}" must connect states in the actor's tree.`);
    }
    const nested = [from, to].find(({ definition }) => definition.type === "compound");
    if (nested)
      throw new Error(`"${nested.definition.id}" has states of its own: use one of them.`);
    const region = regions.get(to);
    if (region && !containsState([region], from)) {
      throw new Error(`Transition for "${tag}" must enter the whole parallel state.`);
    }
    if (!triggers) continue;
    const { id } = triggers.definition;
    for (const stop of Stopped.definition.states) {
      const handled = [stopTag(id, stop), stopTag(id, Stopped)];
      // One that waits for several states doesn't count: the others may not be active yet.
      if (
        !transitions.some(
          (edge) => !edge.all && handled.includes(edge.tag) && reaches(edge.from, to),
        )
      )
        throw new Error(`"${to.definition.id}" must say what happens on "${handled[0]}".`);
    }
  }
  for (const { from, when } of transitions) {
    if (
      when &&
      !transitions.some(
        ({ to, triggers }) => triggers?.definition.id === when.program && reaches(from, to),
      )
    )
      throw new Error(`"${from.definition.id}" never runs "${when.program}".`);
  }

  return { initial: resolveInitial(initial), transitions };
}

function checkInstructions(
  transitions: readonly TransitionEdge[],
  implementations: Readonly<Record<string, unknown>> = {},
) {
  const programs = new Map(
    transitions.flatMap(({ triggers }) =>
      triggers ? [[triggers.definition.id, triggers.definition]] : [],
    ),
  );
  const declares = (group: MessageGroup | undefined, tag: string) =>
    group?.messages.some(({ type }) => type === tag) ?? false;
  for (const [id, { outgoing }] of programs) {
    const instruction = implementations[id];
    if (!isInstruction(instruction)) continue;
    const { remote, tag } = instruction;
    const definition = programs.get(remote);
    if (!definition) throw new Error(`"${id}" instructs "${remote}", which the chart never runs.`);
    if (!declares(definition.incoming, tag))
      throw new Error(`"${id}" gives "${remote}" the message "${tag}", which it doesn't take.`);
    for (const { type } of outgoing?.messages ?? [])
      if (!declares(definition.outgoing, type))
        throw new Error(`"${id}" declares "${type}", which "${remote}" never sends.`);
  }
}

function statechart<const C extends Contract>(contract: C) {
  return <
    const Root extends State,
    const Start extends string = never,
    const T extends readonly Transition<
      NoInfer<StateAndDescendants<Root>>,
      string,
      NoInfer<ScheduledTag<Incoming<C>>>
    >[] = [],
  >(
    options: ChartOptions<Root, T, Start> &
      CheckedTransitions<T, NoInfer<MessageName<Incoming<C>> | Start>>,
  ) => {
    const messages = (contract.incoming ?? MessageGroup.make()) as Incoming<C>;
    const { initial, transitions } = compileTransitions(contract, messages, options);
    const definition = {
      ...contract,
      ...options,
      initial,
      messages,
      transitions: transitions as readonly TransitionEdge<T[number]>[],
    } as const;

    type Reducers = ReducersFor<ChartMessages<C, Start>, T>;
    type Programs = ProgramsFor<T>;
    type CheckedPrograms<Implementations extends Programs> = Implementations &
      Record<Exclude<keyof Implementations, keyof Programs>, never> & {
        readonly [K in keyof Programs]: ReturnsNothing<Implementations[K]>;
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
      checkInstructions(transitions, options.programs);
      const handlers = new Map<string, Reducer<unknown, unknown, unknown>>();
      const binding = options.reducers as Record<string, unknown>;
      // A program that stopped matches its own state first, then `Stopped`.
      const groups = new Map<string, string>();
      for (const { tag, when } of transitions) {
        const reducer = when
          ? (binding[when.program] as Record<string, unknown>)[when.state.definition.id]
          : binding[tag];
        handlers.set(tag, reducer as Reducer<unknown, unknown, unknown>);
        if (when?.state !== Stopped) continue;
        for (const stop of Stopped.definition.states) groups.set(stopTag(when.program, stop), tag);
      }

      function reduce(current: unknown, tag: string, payload: unknown, source?: State) {
        const group = groups.get(tag);
        const names = (group ? [tag, group] : [tag]).filter((name) => handlers.has(name));
        if (!names.length) return undefined;
        // The state a timer or a program belongs to may have been left in the meantime.
        if (source && ![...activeStates(current)].some(({ state }) => state === source))
          return undefined;
        type Step = { readonly rule: TransitionEdge; readonly next: unknown };
        type Result = { readonly next: unknown; readonly steps: Step[] };

        const visit = (value: unknown, name: string): Result | undefined => {
          const state = stateConstructor(value) as State;
          const active = new Map(
            [...activeStates(value)].map(({ state, value }) => [state, value]),
          );
          const take = (allowed: readonly TransitionEdge[]): Result | undefined => {
            // A timer or a program concerns the state it belongs to, or a parallel state around it.
            if (!allowed.length || (source && !reaches(state, source))) return undefined;
            const { all } = allowed[0]!;
            const next = handlers.get(name)!({
              state: all ? all.map((one) => active.get(one)) : value,
              payload,
            });
            const returned = stateConstructor(next) as State | undefined;
            const rule = allowed.find(({ to }) => to === returned);
            if (!rule) {
              const what = returned?.definition?.id ?? "a plain object";
              throw new Error(
                `"${name}" returned ${what}, which isn't one of its states: make it with the state's class.`,
              );
            }
            return { next, steps: [{ rule, next }] };
          };

          const rules = transitions.filter((rule) => rule.tag === name && rule.from === state);
          const joined = take(rules.filter(({ all }) => all?.every((one) => active.has(one))));
          if (joined) return joined;
          if (state.definition.type === "parallel") {
            const steps: Step[] = [];
            const updates: Record<string, unknown> = {};
            for (const region of state.definition.states) {
              const result = visit(regionValue(value, region), name);
              if (!result) continue;
              // Leaving the parallel state preempts updates in its other regions.
              if (!containsState([region], stateConstructor(result.next), false)) return result;
              updates[region.definition.id] = result.next;
              steps.push(...result.steps);
            }
            if (steps.length)
              return { next: state.make({ ...(value as object), ...updates }), steps };
          }
          return take(rules.filter(({ all }) => !all));
        };

        let result: Result | undefined;
        for (const name of names) if ((result = visit(current, name))) break;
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

/**
 * Everything reaches an actor through its mailbox. Commands are `send`, and every actor answers
 * the same two queries: its current `state`, and its `states` as they change.
 */
export function createActorHandle<
  Messages extends MessageGroup,
  Current,
  Options extends readonly unknown[] = [],
>(
  messages: Messages,
  queries: { readonly state: Effect.Effect<Current>; readonly states: Stream.Stream<Current> },
  command: (tag: string, payload: unknown, ...options: Options) => Effect.Effect<Reply<Current>>,
) {
  const send = Object.fromEntries(
    messages.messages.map(({ type, payload }: Messages["messages"][number]) => {
      const decode = Schema.decodeUnknownEffect<Messages["messages"][number]["payload"]>(payload);
      return [
        type,
        (input: unknown, ...options: Options) =>
          decode(input).pipe(
            Effect.matchEffect({
              onFailure: (error) => Effect.succeed(new Refused({ reason: error.message })),
              onSuccess: (value) => command(type, value, ...options),
            }),
          ),
      ];
    }),
  ) as ActorSend<Messages, Current, Options>;

  return { send, ...queries };
}

/** Waits in a stream of states for one of `targets`, also inside a parallel state. */
export function waitFor<const Targets extends readonly [State, ...State[]]>(...targets: Targets) {
  const match = (current: unknown) =>
    [...activeStates(current)].find(({ state }) => targets.includes(state))?.value as
      | Targets[number]["Type"]
      | undefined;
  const names = targets.map(({ definition }) => `"${definition.id}"`).join(" or ");
  return <E, R>(states: Stream.Stream<unknown, E, R>) =>
    states.pipe(
      Stream.map(match),
      Stream.filter(Predicate.isNotUndefined),
      Stream.runHead,
      Effect.flatMap((found) =>
        Option.isSome(found)
          ? Effect.succeed(found.value)
          : Effect.die(new Error(`The actor stopped before reaching ${names}.`)),
      ),
    );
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
  const current = Effect.runSync(
    SubscriptionRef.make<Current>(initialActorState(implementation.definition, options?.initial)),
  );
  return createActorHandle(
    implementation.definition.messages as Chart["definition"]["messages"],
    {
      state: SubscriptionRef.get(current),
      states: Stream.changes(SubscriptionRef.changes(current)),
    },
    (tag, payload) =>
      SubscriptionRef.modify(current, (state): [Reply<Current>, Current] => {
        const next = implementation.reduce(state, tag, payload)?.next as Current | undefined;
        if (next === undefined) return [noTransition(tag, state), state];
        return [new Accepted({ state: next }), next];
      }),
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
