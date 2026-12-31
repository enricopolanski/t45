/**
 * A `Blueprint` is a statechart as plain data: what people draw, before it becomes code. The names
 * in it end up in that code. A drawing may be unfinished, but never points at something it lacks.
 */
import * as Schema from "effect/Schema";

import { BrowserStep } from "./BrowserStep.ts";

/** Words a class can't be called, then the names the code made from a drawing takes for itself. */
const reservedNames = new Set(
  (
    "arguments await break case catch class const continue debugger default delete do else enum eval " +
    "export extends false finally for function if implements import in instanceof interface let new " +
    "null package private protected public return static super switch this throw true try typeof var " +
    "void while with yield " +
    "Core Effect Schema chart doneElsewhere machine messages program"
  ).split(" "),
);

export const isIdentifier = (name: string) => /^[A-Za-z_$][\w$]*$/.test(name);
/** Whether a state, a program or the chart itself can have this name: each becomes a class. */
export const isClassName = (name: string) => isIdentifier(name) && !reservedNames.has(name);

const Identifier = Schema.String.check(
  Schema.makeFilter(isIdentifier, { expected: "a name that's valid in code" }),
);
export const ClassName = Schema.String.check(
  Schema.makeFilter(isClassName, { expected: "a name that's valid for a class" }),
);

/** A date is a text such as "2026-12-31", a file the id of an uploaded one, and a url a web address. */
const SimpleType = Schema.Literals([
  "string",
  "number",
  "boolean",
  "date",
  "file",
  "url",
  "unknown",
]);
export type SimpleType = typeof SimpleType.Type;

/** What a value is. People read a group as one thing with several details, such as a supplier. */
export type FieldType =
  | SimpleType
  /** One of these texts. */
  | { readonly type: "choice"; readonly options: readonly string[] }
  /** A record of a collection, by its primary key. */
  | {
      readonly type: "link";
      readonly collectionId: string;
      /** What describes a record that the collection doesn't have yet, when it can also be one. */
      readonly orNew?: FieldType;
    }
  | { readonly type: "list"; readonly of: FieldType }
  | {
      readonly type: "group";
      readonly fields: readonly Field[];
      /** The data type that the fields are from, as it was when it came into the drawing. */
      readonly dataType?: string;
    };
export type Field = {
  readonly name: string;
  readonly type: FieldType;
  /** What people call it, when its name in code doesn't say so, such as "Fälligkeit". */
  readonly label?: string;
};

const FieldType = Schema.Union([
  SimpleType,
  Schema.Struct({ type: Schema.Literal("choice"), options: Schema.Array(Schema.String) }),
  Schema.Struct({
    type: Schema.Literal("link"),
    collectionId: Schema.String,
    orNew: Schema.optionalKey(Schema.suspend((): Schema.Codec<FieldType> => FieldType)),
  }),
  Schema.Struct({
    type: Schema.Literal("list"),
    of: Schema.suspend((): Schema.Codec<FieldType> => FieldType),
  }),
  Schema.Struct({
    type: Schema.Literal("group"),
    fields: Schema.Array(Schema.suspend((): Schema.Codec<Field> => Field)),
    dataType: Schema.optionalKey(ClassName),
  }),
]).annotate({ identifier: "FieldType" });
export const Field = Schema.Struct({
  name: Identifier,
  type: FieldType,
  label: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Field" });

/** One value, or named fields. No fields means the message carries nothing. */
const Payload = Schema.Union([FieldType, Schema.Array(Field)]);
export type Payload = typeof Payload.Type;

const BlueprintState = Schema.Struct({
  id: Schema.String,
  name: ClassName,
  parent: Schema.NullOr(Schema.String),
  /** What an actor has there: what the state needs, and what else is passed to it. */
  fields: Schema.Array(Field),
  /** What has to be there for an actor to be in it, whether or not anything passes it yet. */
  needs: Schema.optionalKey(Schema.Array(Field)),
  /** What people say about it, in words. */
  description: Schema.optionalKey(Schema.String),
  /** Where an actor starts inside this state. */
  initial: Schema.optionalKey(Schema.String),
  /** The states inside are all active at once. */
  isParallel: Schema.optionalKey(Schema.Boolean),
});
export type BlueprintState = typeof BlueprintState.Type;

/** Sent to the actor from outside, or by the programs that have it in `emits`. */
const BlueprintMessage = Schema.Struct({ name: Identifier, payload: Payload });
export type BlueprintMessage = typeof BlueprintMessage.Type;

/**
 * Has a statechart do its work for one entry of a list after the other, until it ends in a way that
 * is an answer of the program too.
 */
export const Each = Schema.Struct({
  /** The list, among what the program gets. */
  of: Schema.String,
  /** What the statechart calls an entry, among what it gets. The rest it gets by the same names. */
  as: Schema.String,
  /** How many entries it tries. */
  atMost: Schema.Int.check(Schema.isGreaterThan(0)),
  /** Its ends that are the answer. */
  until: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  /** Its ends that leave open whether the entry fits, such as a page that didn't open. Going wrong does too. */
  unsure: Schema.Array(Schema.String),
  /** The program's answer when no entry fits. */
  none: Schema.String,
  /** Its answer when no entry fits, but one of them was left open. */
  someUnsure: Schema.String,
});
export type Each = typeof Each.Type;

/**
 * How a program does its work. The chart that starts it sees none of this, only what it gets and
 * answers with, so any chart can use the same statechart or agent.
 */
const ProgramImplementation = Schema.Union([
  /** Another statechart: what sets it off is what the program gets, and its ends are the answers. */
  Schema.Struct({
    type: Schema.Literal("statechart"),
    id: Schema.String,
    each: Schema.optionalKey(Each),
  }),
  Schema.Struct({ type: Schema.Literal("agent"), id: Schema.String }),
  /** Commands to the browser of the run. The pages that the step knows are the answers. */
  Schema.Struct({ type: Schema.Literal("browser"), step: BrowserStep }),
  /** TypeScript that belongs to the drawing it is in. */
  Schema.Struct({ type: Schema.Literal("code") }),
  /** A person, who is sent what the program gets and whose reply is its answer. */
  Schema.Struct({ type: Schema.Literal("user") }),
]);
export type ProgramImplementation = typeof ProgramImplementation.Type;

const BlueprintProgram = Schema.Struct({
  name: ClassName,
  input: Schema.Array(Field),
  /** Messages of the chart forwarded to the running program. */
  accepts: Schema.Array(Schema.String),
  /** Messages the program sends to the chart. */
  emits: Schema.Array(Schema.String),
  /** Left out as long as nobody has decided. */
  implementation: Schema.optionalKey(ProgramImplementation),
});
export type BlueprintProgram = typeof BlueprintProgram.Type;

/** How the engine says a program stopped. `Stopped` is any way without a wire of its own. */
export const stops = ["Ended", "Failed", "Cancelled", "Lost", "Stopped"] as const;
export type Stop = (typeof stops)[number];

const Trigger = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("message"),
    message: Schema.String,
    /** Sent by itself once the actor is in the state for this long, such as "2 days". */
    after: Schema.optionalKey(
      Schema.String.check(
        Schema.isPattern(/^\d+(\.\d+)? (nano|micro|milli|second|minute|hour|day|week)s?$/),
      ),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("stop"),
    program: Schema.String,
    stop: Schema.Literals(stops),
  }),
]);
export type Trigger = typeof Trigger.Type;

const Branch = Schema.Struct({
  to: Schema.String,
  /** Why the reducer goes this way: the questions on the way, in order, each with the answer taken. A target can have several. */
  path: Schema.optionalKey(
    Schema.Array(Schema.Struct({ question: Schema.String, answer: Schema.String })),
  ),
  /**
   * The data handed to the target by name, from what the trigger carries or else from the state it
   * leaves: the target has nothing else. A chart read from code doesn't say, so there it's inferred.
   */
  passes: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Expressions over `state` and `payload`, per target field. Missing ones are inferred. */
  values: Schema.Record(Schema.String, Schema.String),
  /** The program that runs while the actor stays in the target state. */
  starts: Schema.optionalKey(Schema.String),
});
export type Branch = typeof Branch.Type;

const BlueprintTransition = Schema.Struct({
  id: Schema.String,
  from: Schema.String,
  /** States inside a parallel `from` that must all be active. */
  all: Schema.optionalKey(Schema.Array(Schema.String)),
  on: Trigger,
  branches: Schema.Array(Branch).check(Schema.isMinLength(1)),
});
export type BlueprintTransition = typeof BlueprintTransition.Type;

const Drawing = Schema.Struct({
  name: ClassName,
  rootName: ClassName,
  /** Parents come before their children. */
  states: Schema.Array(BlueprintState),
  /** The state the actor starts in: a top-level state or one of its descendants. */
  initial: Schema.String,
  messages: Schema.Array(BlueprintMessage),
  programs: Schema.Array(BlueprintProgram),
  transitions: Schema.Array(BlueprintTransition),
});

/** What the drawing points at but doesn't have, or undefined when it's whole. */
function findBrokenReference({
  states,
  initial,
  messages,
  programs,
  transitions,
}: typeof Drawing.Type) {
  /** The states around each state, itself included. */
  const around = new Map<string, readonly string[]>();
  for (const { id, parent } of states) {
    if (around.has(id)) return `two states with the id "${id}"`;
    const outer = parent === null ? [] : around.get(parent);
    if (!outer) return `a state inside "${parent}", which doesn't come before it`;
    around.set(id, [id, ...outer]);
  }
  if (!around.has(initial)) return "no state to start in";
  for (const { id, name, initial } of states)
    if (initial !== undefined && (initial === id || !around.get(initial)?.includes(id)))
      return `${name} starting in a state that isn't inside it`;

  const messageNames = new Set(messages.map(({ name }) => name));
  const programNames = new Set(programs.map(({ name }) => name));
  for (const { name, accepts, emits } of programs)
    for (const message of [...accepts, ...emits])
      if (!messageNames.has(message)) return `${name} using the unknown message "${message}"`;

  if (new Set(transitions.map(({ id }) => id)).size !== transitions.length)
    return "two transitions with the same id";
  for (const { from, all = [], on, branches } of transitions) {
    const state = [from, ...all, ...branches.map(({ to }) => to)].find((id) => !around.has(id));
    if (state !== undefined) return `a transition with the unknown state "${state}"`;
    if (on.type === "message" && !messageNames.has(on.message))
      return `a transition on the unknown message "${on.message}"`;
    const program = [
      ...(on.type === "stop" ? [on.program] : []),
      ...branches.flatMap(({ starts }) => starts ?? []),
    ].find((name) => !programNames.has(name));
    if (program !== undefined) return `a transition with the unknown program "${program}"`;
  }
  return undefined;
}

export const Blueprint = Drawing.check(
  Schema.makeFilter((drawing: typeof Drawing.Type) => {
    const broken = findBrokenReference(drawing);
    return broken === undefined || `The drawing has ${broken}.`;
  }),
);
export type Blueprint = typeof Blueprint.Type;
