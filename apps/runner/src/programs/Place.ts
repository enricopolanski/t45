import type {
  ExecutionFailed,
  ExecutionRequest,
  ExecutionUpdate,
  ScriptOutputs,
  ScriptRequest,
} from "@t45/contracts/resources/Runner";
import type { Need } from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/** What a capability's implementation works on, beside or around the program's code. */
export type Machine = {
  readonly runScript: (
    request: ScriptRequest,
  ) => Effect.Effect<typeof ScriptOutputs.Type, ExecutionFailed>;
  /** Absent where no agent can run, such as Docker without a network. */
  readonly execute?: (request: ExecutionRequest) => Stream.Stream<ExecutionUpdate, ExecutionFailed>;
};

export class PlaceError extends Schema.TaggedError<PlaceError>()("PlaceError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** Where a program's code runs. */
export type Place = {
  readonly name: string;
  readonly offer: readonly Need[];
  /** Closing the scope frees everything. `lines` ends when the place dies. */
  readonly open: (run: { readonly runId: string }) => Effect.Effect<
    {
      readonly lines: Stream.Stream<string>;
      /** One line, without its line feed. */
      readonly write: (line: string) => Effect.Effect<void>;
      readonly machine?: Machine;
    },
    PlaceError,
    Scope.Scope
  >;
};

/** The isolate, with a machine beside it. */
export const withMachine = (
  isolate: Place,
  { machine, ...place }: Pick<Place, "name" | "offer"> & { readonly machine: Machine },
): Place => ({
  ...place,
  open: (run) => Effect.map(isolate.open(run), (opened) => ({ ...opened, machine })),
});

/** Longer than any message or call needs. Reading a line holds up every other run of the runner. */
export const MAX_LINE_LENGTH = 4 * 1024 * 1024;

/** Complete lines, and the start of one that gets too long. What a dying place was still writing isn't one. */
export const linesOf = <E>(output: Stream.Stream<Uint8Array, E>): Stream.Stream<string> =>
  output.pipe(
    Stream.catch(() => Stream.empty),
    Stream.decodeText,
    Stream.mapAccum(
      () => "",
      (rest, text: string) => {
        const lines = text.split("\n");
        lines[0] = rest + lines[0]!;
        const last = lines.pop()!;
        return last.length > MAX_LINE_LENGTH ? ["", [...lines, last]] : [last, lines];
      },
    ),
  );
