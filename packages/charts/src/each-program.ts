/** The work of a step for the entries of a list, one after the other, until one of them fits. */
import type { Each } from "@t45/contracts/models/Blueprint";
import * as Core from "@t45/execution-engine/core";
import { decodeJson, encodeJson } from "@t45/execution-engine/saved";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

type Contract = Pick<Core.ActorOptions, "input" | "outgoing">;
type JsonObject = Readonly<Record<string, Schema.Json>>;

/** What the statechart that does the work for one entry is saved as. */
export const TRY_ENTRY = "TryEntry";

/** Kept beside what the statechart gets, under a name that nobody gives a field. */
const PROGRESS = "$progress";
const Progress = Schema.Struct({
  /** What the program got. */
  input: Schema.Json,
  /** The place of the entry in the list, from 0. */
  index: Schema.Int,
  /** An entry before it was left open. */
  isUnsure: Schema.Boolean,
});
type Progress = typeof Progress.Type;

class Unstarted extends Core.State<Unstarted>()("Unstarted", {}) {}
class Done extends Core.State<Done>()("Done", { answer: Schema.String, data: Schema.Json }) {}

const listEntries = ({ of, atMost }: Each, input: Schema.Json) =>
  ((input as JsonObject)[of] as readonly Schema.Json[]).slice(0, atMost);

/**
 * The chart of the program `name`. `makeEntryProgram` makes the one that does the work for an
 * entry, by the contract that `entry` is.
 */
export function makeEachProgram(
  name: string,
  { input, outgoing }: Contract,
  each: Each,
  entry: Contract,
  makeEntryProgram: (own: {
    readonly name: string;
    readonly contract: Core.Program["definition"];
  }) => Core.Statechart,
): Core.Statechart {
  const answers = outgoing?.messages ?? [];
  const TryEntry = Core.Program()(TRY_ENTRY, entry as never) as unknown as Core.Program & {
    readonly Stopped: object;
  };
  const entryAnswers = entry.outgoing?.messages ?? [];
  const entryInput = entry.input as Schema.Struct<Schema.Struct.Fields>;
  const Trying = Core.State()("Trying", {
    ...entryInput.fields,
    [PROGRESS]: Progress,
  }) as unknown as Core.State & { make: (fields: object) => unknown };
  const EachProgramState = Core.State()("EachProgramState", {}, {
    states: [Unstarted, Trying, Done, Core.Failed],
    initial: Unstarted,
  } as never);

  /** On to the entry at `index`, or the answer that no entry fits. */
  const tryEntry = (progress: Progress) => {
    const entries = listEntries(each, progress.input);
    if (progress.index >= entries.length)
      return new Done({ answer: progress.isUnsure ? each.someUnsure : each.none, data: null });
    const decoded = decodeJson(entryInput, {
      ...(progress.input as JsonObject),
      [each.as]: entries[progress.index]!,
    });
    if (decoded._tag === "Failure")
      return new Core.Failed({
        error: `An entry of "${each.of}" isn't what the statechart needs.`,
      });
    return Trying.make({ ...(decoded.value as object), [PROGRESS]: progress });
  };
  const goOn = (state: unknown, isUnsure: boolean) => {
    const progress = (state as { readonly [PROGRESS]: Progress })[PROGRESS];
    return tryEntry({
      ...progress,
      index: progress.index + 1,
      isUnsure: progress.isUnsure || isUnsure,
    });
  };
  /** Either the next entry, which the work starts for, or the end. */
  const lead = (from: Core.State, on: object) => [
    { from, ...on, to: Trying, triggers: TryEntry },
    { from, ...on, to: [Done, Core.Failed] },
  ];

  const chart = Core.Program()(name, {
    ...(input && { input }),
    ...(outgoing && { outgoing }),
  } as never).statechart({
    state: EachProgramState,
    start: "START",
    transitions: [
      ...lead(Unstarted, { tag: "START" }),
      ...entryAnswers.flatMap(({ type }) => lead(Trying, { tag: type })),
      ...lead(Trying, { when: TryEntry.Stopped }),
    ],
  } as never);
  return chart.implement({
    reducers: {
      START: ({ payload }: { readonly payload: unknown }) =>
        tryEntry({
          input: input ? encodeJson(input, payload) : null,
          index: 0,
          isUnsure: false,
        }),
      ...Object.fromEntries(
        entryAnswers.map(({ type, payload: schema }) => [
          type,
          ({ state, payload }: { readonly state: unknown; readonly payload: unknown }) =>
            each.until.includes(type)
              ? new Done({ answer: type, data: encodeJson(schema, payload) })
              : goOn(state, each.unsure.includes(type)),
        ]),
      ),
      // It went wrong for this entry only.
      [TRY_ENTRY]: { Stopped: ({ state }: { readonly state: unknown }) => goOn(state, true) },
    },
    emit: (state: Unstarted | Done | Core.Failed) => {
      if (state._tag !== "Done") return undefined;
      const answer = answers.find(({ type }) => type === state.answer);
      return (
        answer && {
          tag: state.answer,
          // It comes from a statechart that was checked to answer with this.
          payload: Effect.runSync(decodeJson(answer.payload, state.data)),
        }
      );
    },
    programs: {
      [TRY_ENTRY]: makeEntryProgram({ name: TRY_ENTRY, contract: TryEntry.definition }),
    },
  } as never) as unknown as Core.Statechart;
}
