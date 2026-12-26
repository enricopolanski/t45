// @effect-diagnostics anyUnknownInErrorContext:off - What a program or a tool fails with is its own.
/** Bundled into each program: runs its code against a place, which knows nothing of Effect. */
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Inspectable from "effect/Inspectable";
import * as Schema from "effect/Schema";

import type { Code, MessageGroup, Tool } from "./core.ts";

/** What a place gives the code it loaded. Everything that crosses is plain JSON. */
export type PlaceHost = {
  readonly input: unknown;
  readonly signal: AbortSignal;
  /** The next message. Once `signal` aborts, the message stays for the next call. */
  readonly receive: (
    signal: AbortSignal,
  ) => Promise<{ readonly tag: string; readonly payload: unknown }>;
  readonly emit: (tag: string, payload: unknown) => Promise<void>;
  readonly call: (
    capability: string,
    tool: string,
    input: unknown,
  ) => Promise<{ readonly output: unknown } | { readonly error: unknown }>;
};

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

/** The tools of a capability, each a call to the runner, which does the work. */
const toolsOf = (
  { key, tools }: { readonly key: string; readonly tools: Readonly<Record<string, Tool>> },
  host: PlaceHost,
) =>
  Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [
      name,
      (input: unknown) =>
        Effect.gen(function* () {
          const encoded = yield* encode(tool.input, input);
          const answer = yield* Effect.promise(() => host.call(key, name, encoded));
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
            capabilities.map((capability) => [capability.key, toolsOf(capability, host)] as const),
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
