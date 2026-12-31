// @effect-diagnostics anyUnknownInErrorContext:off - What a program or a tool fails with is its own.
/** Bundled into each program: runs its code against a place, which knows nothing of Effect. */
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Inspectable from "effect/Inspectable";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  Cancelled,
  type Code,
  Ended,
  Failed,
  Lost,
  type MessageGroup,
  type State,
  stateConstructor,
  type Statechart,
  type Tool,
} from "./core.ts";
import { encodeJson, withNulls } from "./saved.ts";

/** What a place gives the code it loaded. Everything that crosses is plain JSON. */
export type PlaceHost = {
  readonly input: unknown;
  readonly signal: AbortSignal;
  /** The next message. Once `signal` aborts, the message stays for the next call. */
  readonly receive: (
    signal: AbortSignal,
  ) => Promise<{ readonly tag: string; readonly payload: unknown }>;
  readonly emit: (tag: string, payload: unknown) => Promise<void>;
  readonly call: (capability: string, tool: string, input: unknown) => Promise<Answer>;
};
type Answer = { readonly output: unknown } | { readonly error: unknown };

/** How the code stopped. Neither field: it ended. `isCancelled`: it interrupted itself. */
type Stopped = { readonly error?: string; readonly isCancelled?: true };

export function errorText(error: unknown): string {
  // `Effect.try` and `Effect.tryPromise` wrap what was thrown.
  if (Cause.isUnknownError(error)) return errorText(error.cause);
  if (error instanceof Error) return error.message || error.name;
  return typeof error === "string" ? error : Inspectable.toStringUnknown(error);
}

const jsonOf = (schema: Schema.Top) =>
  Schema.toCodecJson(schema) as unknown as Schema.Codec<unknown, Schema.Json>;
const encode = (schema: Schema.Top, value: unknown) =>
  Schema.encodeEffect(jsonOf(schema))(value).pipe(Effect.orDie);
const decode = (schema: Schema.Top, value: unknown) =>
  Schema.decodeUnknownEffect(jsonOf(schema))(value).pipe(Effect.orDie);
const decodeSync = (schema: Schema.Top, value: Schema.Json) =>
  Schema.decodeSync(jsonOf(schema))(value);

/** The tools of a capability, for whoever has their work done elsewhere: `call` crosses as JSON. */
export const makeTools = (
  tools: Readonly<Record<string, Tool>>,
  call: (tool: string, input: Schema.Json) => Effect.Effect<Answer>,
) =>
  Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [
      name,
      (input: unknown) =>
        Effect.gen(function* () {
          const answer = yield* call(name, yield* encode(tool.input, input));
          if ("error" in answer) return yield* Effect.fail(yield* decode(tool.error, answer.error));
          return yield* decode(tool.output, answer.output);
        }),
    ]),
  );

const emitTo = ({ messages }: MessageGroup, host: PlaceHost) =>
  Object.fromEntries(
    messages.map(({ type, payload: schema }) => [
      type,
      (payload: unknown) =>
        Schema.encodeEffect(jsonOf(schema))(payload).pipe(
          Effect.mapError(() => new Error(`Invalid program message "${type}".`)),
          Effect.orDie,
          Effect.flatMap((encoded) => Effect.promise(() => host.emit(type, encoded))),
        ),
    ]),
  );

/** The code of a program as a function a place can call. */
export const serve =
  ({ definition: { input, incoming, outgoing }, capabilities, run }: Code) =>
  async (host: PlaceHost): Promise<Stopped> => {
    const payloads = new Map(incoming?.messages.map(({ type, payload }) => [type, payload]));
    const receive = Effect.promise((signal) => host.receive(signal)).pipe(
      Effect.flatMap(({ tag, payload }) =>
        Effect.map(decode(payloads.get(tag) ?? Schema.Never, payload), (decoded) => ({
          tag,
          payload: decoded,
        })),
      ),
    );
    const work = Effect.gen(function* () {
      yield* (
        run as (args: {
          readonly input: unknown;
          readonly receive: typeof receive;
          readonly emit: ReturnType<typeof emitTo> | undefined;
        }) => Effect.Effect<void, unknown>
      )({
        input: input && (yield* decode(input, host.input)),
        receive,
        emit: outgoing && emitTo(outgoing, host),
      });
    }).pipe(
      Effect.provideContext(
        Context.makeUnsafe(
          new Map(
            capabilities.map(
              ({ key, tools }) =>
                [
                  key,
                  makeTools(tools, (tool, input) =>
                    Effect.promise(() => host.call(key, tool, input)),
                  ),
                ] as const,
            ),
          ),
        ),
      ),
    );
    const exit = await Effect.runPromiseExit(work, { signal: host.signal });
    if (Exit.isSuccess(exit)) return {};
    return Cause.hasInterruptsOnly(exit.cause)
      ? { isCancelled: true }
      : { error: errorText(Cause.squash(exit.cause)) };
  };

/**
 * Asks the code that people wrote for a chart for a next state: the input of a run of its bundle.
 * The run answers with one `REDUCED` message. It says what the code threw, so a run that fails has
 * trouble of another kind, which another run may not have.
 */
export type ReduceRequest = {
  /** The program that stopped, in the way that `name` says. Null when `name` is a message. */
  readonly program: string | null;
  readonly name: string;
  /** The state to come from, or all those that the transition waits for, in its order. */
  readonly states: readonly Schema.Json[];
  readonly isJoin: boolean;
  /** As the message's schema encodes it, or the state of the program that stopped. */
  readonly payload: Schema.Json;
};
export const REDUCED = "REDUCED";
export type Reduced = { readonly state: Schema.Json } | { readonly error: string };

/** The bundle of a chart's code, made to run one of its programs instead of a reducer. */
export const selectProgram = (bundle: string, name: string) =>
  `globalThis.T45_PART=${JSON.stringify(name)};\n${bundle}`;

/** What a bundle of a chart's code exports: a program if one is selected, else its reducers. */
export const serveMachine =
  (machine: Statechart) =>
  async (host: PlaceHost): Promise<Stopped> => {
    const { T45_PART: name } = globalThis as { readonly T45_PART?: string };
    if (name !== undefined) return serve(findCode(machine, name))(host);
    await host.emit(REDUCED, answer(machine, host.input as ReduceRequest));
    return {};
  };

function findCode({ definition, programs }: Statechart, name: string): Code {
  const program = programs?.[name];
  if (typeof program === "function") {
    const rule = definition.transitions.find(({ triggers }) => triggers?.definition.id === name);
    return {
      definition: rule!.triggers!.definition,
      capabilities: [],
      run: program as Code["run"],
    };
  }
  if (Predicate.hasProperty(program, "run")) return program as unknown as Code;
  throw new Error(
    `T45 runs "${name}" only as code. Write it with ${name}.implement({ run: ... }), or draw it as a statechart of its own.`,
  );
}

function answer(machine: Statechart, request: ReduceRequest): Reduced {
  try {
    return { state: reduce(machine, request) };
  } catch (error) {
    return { error: errorText(error) };
  }
}

const listStates = (state: State): readonly State[] => [
  state,
  ...(state.definition.type === "atomic" ? [] : state.definition.states.flatMap(listStates)),
];

function reduce(
  machine: Statechart,
  { program, name, states, isJoin, payload }: ReduceRequest,
): Schema.Json {
  const { state, messages, transitions } = machine.definition;
  const all = listStates(state);
  const from = states.map((one) => decodeSync(Schema.Union(all), one));
  const known = [
    ...messages.messages,
    ...transitions.flatMap(({ triggers }) => triggers?.definition.outgoing?.messages ?? []),
  ];
  const schema =
    program === null
      ? known.find(({ type }) => type === name)!.payload
      : Schema.Union([Ended, Failed, Cancelled, Lost]);

  type Reducers = Readonly<Record<string, unknown>>;
  const { reducers } = machine as Statechart & { readonly reducers: Reducers };
  const reducer = (program === null ? reducers : (reducers[program] as Reducers))[name] as (
    given: Readonly<Record<"state" | "payload", unknown>>,
  ) => unknown;
  const next = reducer({ state: isJoin ? from : from[0], payload: decodeSync(schema, payload) });
  const to = all.find((one) => one === stateConstructor(next));
  if (to === undefined)
    throw new Error(`The reducer of "${name}" must return a state, made with the state's class.`);
  return encodeJson(to, withNulls(next));
}
