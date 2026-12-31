import {
  type Blueprint,
  type BlueprintState,
  type BlueprintTransition,
  type Branch,
  type Field,
  type FieldType,
  type Payload,
  type SimpleType,
  type Stop,
  stops,
  type Trigger,
} from "@t45/contracts/models/Blueprint";
import type { Path } from "@t45/execution-engine/core";
import type * as Schema from "effect/Schema";

// `readBlueprint` makes a blueprint from an engine definition and `compileBlueprint` goes back.
export { stops };
export type {
  Blueprint,
  BlueprintMessage,
  BlueprintProgram,
  BlueprintState,
  BlueprintTransition,
  Branch,
  Field,
  FieldType,
  Payload,
  ProgramImplementation,
  SimpleType,
  Stop,
  Trigger,
} from "@t45/contracts/models/Blueprint";

export const hasNamedFields = (payload: Payload): payload is readonly Field[] =>
  Array.isArray(payload);
/** The data types used in a drawing, each after those it is made of. */
export function getDataTypes({ states, messages, programs }: Blueprint) {
  const found = new Map<string, readonly Field[]>();
  const visit = (type: FieldType): void => {
    if (typeof type === "string" || type.type === "choice") return;
    if (type.type === "link") return type.orNew && visit(type.orNew);
    if (type.type === "list") return visit(type.of);
    for (const field of type.fields) visit(field.type);
    if (type.dataType !== undefined && !found.has(type.dataType))
      found.set(type.dataType, type.fields);
  };
  const fields = [
    ...states.flatMap(({ fields }) => fields),
    ...messages.flatMap(({ payload }) => getFields(payload)),
    ...programs.flatMap(({ input }) => input),
  ];
  for (const { type } of fields) visit(type);
  return found;
}

/** What a message carries, by name: a value without one is called "value". */
export const getFields = (payload: Payload): readonly Field[] =>
  hasNamedFields(payload) ? payload : [{ name: "value", type: payload }];

export function isSameType(one: FieldType, other: FieldType): boolean {
  if (typeof one === "string" || typeof other === "string") return one === other;
  if (one.type === "choice")
    return (
      other.type === "choice" &&
      one.options.length === other.options.length &&
      one.options.every((option) => other.options.includes(option))
    );
  if (one.type === "link")
    return (
      other.type === "link" &&
      one.collectionId === other.collectionId &&
      (one.orNew && other.orNew ? isSameType(one.orNew, other.orNew) : one.orNew === other.orNew)
    );
  if (one.type === "list") return other.type === "list" && isSameType(one.of, other.of);
  return (
    other.type === "group" &&
    one.fields.length === other.fields.length &&
    one.fields.every(({ name, type }) =>
      other.fields.some((field) => field.name === name && isSameType(type, field.type)),
    )
  );
}

const typeNames = {
  string: { one: "text", many: "texts" },
  number: { one: "number", many: "numbers" },
  boolean: { one: "yes or no", many: "yes or no answers" },
  date: { one: "date", many: "dates" },
  file: { one: "file", many: "files" },
  url: { one: "web address", many: "web addresses" },
  unknown: { one: "anything", many: "anything" },
  choice: { one: "choice", many: "choices" },
  link: { one: "record", many: "records" },
  group: { one: "group", many: "groups" },
  list: { one: "list", many: "lists" },
} satisfies Record<
  SimpleType | "choice" | "link" | "group" | "list",
  { one: string; many: string }
>;

/** A collection that data can link records of. */
export type Linkable = {
  readonly id: string;
  readonly title: string;
  /** The data type that its records are of. */
  readonly dataType?: string | undefined;
};

/** A type as people say it: "number", "list of texts", "record of Suppliers". */
export function describeType(
  type: FieldType,
  collections: readonly Linkable[] = [],
  count: "one" | "many" = "one",
): string {
  if (typeof type === "string") return typeNames[type][count];
  const name = (type.type === "group" && type.dataType) || typeNames[type.type][count];
  if (type.type === "list") return `${name} of ${describeType(type.of, collections, "many")}`;
  const linked =
    type.type === "link" ? collections.find(({ id }) => id === type.collectionId) : undefined;
  const words = linked === undefined ? name : `${name} of ${linked.title}`;
  if (type.type !== "link" || !type.orNew) return words;
  return `${words} or ${count === "one" ? "a new one" : "new ones"}`;
}

/** The group that a type is, or is a list of. */
export function getGroup(type: FieldType): Extract<FieldType, { type: "group" }> | undefined {
  if (typeof type === "string" || type.type === "choice" || type.type === "link") return undefined;
  return type.type === "group" ? type : getGroup(type.of);
}
/** What there is to choose from, when the type is a choice, or a list of them. */
export function getOptions(type: FieldType): readonly string[] | undefined {
  if (typeof type === "string" || type.type === "group" || type.type === "link") return undefined;
  return type.type === "choice" ? type.options : getOptions(type.of);
}
/** Whether it is only named so far, such as an article, and nobody has said yet what it is made of. */
export const isUndescribed = (type: FieldType) => getGroup(type)?.fields.length === 0;

/** A type with what there is to choose from: "choice: new, paid". */
export function describeWhole(type: FieldType, collections: readonly Linkable[]) {
  const options = getOptions(type);
  const words = describeType(type, collections);
  return options ? `${words}: ${options.join(", ")}` : words;
}

/** The question asked at this depth. */
export const getQuestion = (branches: readonly Branch[], depth = 0) =>
  branches.find(({ path }) => path?.[depth])?.path?.[depth]?.question;

/** The branches of each answer to the question at this depth, in order. A branch without an answer here is one of its own. */
export function getCases<Each extends Branch>(branches: readonly Each[], depth = 0) {
  const keyOf = (branch: Each) => branch.path?.[depth]?.answer ?? branch;
  return [...new Set(branches.map(keyOf))].map((key) => {
    const inside = branches.filter((branch) => keyOf(branch) === key);
    const isLast = inside.every((branch) => (branch.path?.length ?? 0) <= depth + 1);
    return {
      answer: typeof key === "string" ? key : null,
      inside,
      leadsTo: isLast ? inside[0] : undefined,
    };
  });
}

/** A way as the engine's description writes it: each question with the answer taken. */
export const toAnswers = (path: Path) =>
  Object.fromEntries(path.map(({ question, answer }) => [question, answer]));

/** Every question a blueprint asks, with its answers in order. */
export function getQuestions({ transitions }: Blueprint) {
  const questions = new Map<string, readonly string[]>();
  for (const { branches } of transitions)
    for (const { path = [] } of branches)
      for (const { question, answer } of path) {
        const answers = questions.get(question) ?? [];
        if (!answers.includes(answer)) questions.set(question, [...answers, answer]);
      }
  return questions;
}

export function findState(blueprint: Blueprint, id: string) {
  const state = blueprint.states.find((state) => state.id === id);
  if (!state) throw new Error(`Unknown state "${id}".`);
  return state;
}

export function getChildren(blueprint: Blueprint, parent: string | null) {
  return blueprint.states.filter((state) => state.parent === parent);
}

/** Names from the top level down. It identifies a state in traces, whatever its id. */
export function getStatePath(blueprint: Blueprint, id: string): string {
  const { name, parent } = findState(blueprint, id);
  return parent === null ? name : `${getStatePath(blueprint, parent)}/${name}`;
}

/** The engine's tag for a trigger, which also names the output pin of its state. */
export const getTag = (on: Trigger) =>
  on.type === "message" ? on.message : `${on.program}.${on.stop}`;

/** Whether the program that runs in this state, or in one around it, sends the message. */
export function isAnswer(blueprint: Blueprint, state: string | null, message: string): boolean {
  if (state === null) return false;
  return (
    getProgramsOf(blueprint, state).some(({ emits }) => emits.includes(message)) ||
    isAnswer(blueprint, findState(blueprint, state).parent, message)
  );
}

/** Whether only programs send the message. Where none of them runs, somebody else has to. */
export const isFromProgram = (blueprint: Blueprint, message: string) =>
  blueprint.programs.some(({ emits }) => emits.includes(message)) &&
  !blueprint.transitions.some(
    ({ from, on }) =>
      on.type === "message" && on.message === message && !isAnswer(blueprint, from, message),
  );

/** Whether an actor in this state has nowhere left to go. */
export function isEnd(blueprint: Blueprint, id: string) {
  const canLeave = (id: string | null): boolean =>
    id !== null &&
    (blueprint.transitions.some(({ from }) => from === id) ||
      canLeave(findState(blueprint, id).parent));
  return getChildren(blueprint, id).length === 0 && !canLeave(id);
}

/** Programs that run in a state, because a transition into it starts them. */
export function getProgramsOf(blueprint: Blueprint, state: string) {
  const names = new Set(
    blueprint.transitions.flatMap(({ branches }) =>
      branches.flatMap(({ to, starts }) => (to === state && starts !== undefined ? [starts] : [])),
    ),
  );
  return blueprint.programs.filter(({ name }) => names.has(name));
}

export type Pin = {
  readonly tag: string;
  readonly on: Trigger;
  readonly isConnected: boolean;
  /** Paths of the states inside this one that must all be active. */
  readonly all?: readonly string[];
};

/** Everything that can move an actor out of a state. Only a chart being edited shows free pins. */
export function getPins(blueprint: Blueprint, state: BlueprintState, isEditable: boolean) {
  const own = blueprint.transitions.filter(({ from }) => from === state.id);
  const connected = new Map(own.map((transition) => [getTag(transition.on), transition]));
  const start = getStatePath(blueprint, state.id).length + 1;
  const toPin = (free: Trigger): Pin => {
    const tag = getTag(free);
    const { on = free, all } = connected.get(tag) ?? {};
    return {
      tag,
      on,
      isConnected: connected.has(tag),
      ...(all && { all: all.map((id) => getStatePath(blueprint, id).slice(start)) }),
    };
  };
  const programs = getProgramsOf(blueprint, state.id).map((program) => ({
    program,
    pins: [
      ...program.emits.map((message) => toPin({ type: "message", message })),
      ...stops.map((stop) => toPin({ type: "stop", program: program.name, stop })),
    ].filter(({ isConnected }) => isEditable || isConnected),
  }));
  const answers = new Set(programs.flatMap(({ program }) => program.emits));
  const exits = [...connected.values()]
    .filter(({ on }) => on.type === "message" && !answers.has(on.message))
    .map(({ on }) => toPin(on));
  return { exits, programs };
}

/** What a trigger carries, for an expression to read. */
function getPayload({ messages }: Blueprint, on: Trigger): Payload {
  if (on.type === "message") return messages.find(({ name }) => name === on.message)?.payload ?? [];
  return on.stop === "Failed" ? [{ name: "error", type: "string" }] : [];
}

/** Stops that say something about themselves, for a field that has no better value. */
const speakingStops = ["Failed", "Stopped"] as const;

const emptyValues = {
  string: "",
  number: 0,
  boolean: false,
  date: "",
  file: "",
  url: "",
  unknown: null,
} satisfies Record<SimpleType, Schema.Json>;

function makeEmptyValue(type: FieldType): Schema.Json {
  if (typeof type === "string") return emptyValues[type];
  if (type.type === "list") return [];
  if (type.type === "link") return "";
  // Nothing isn't among the options, so it starts with the first, as a number starts with 0.
  if (type.type === "choice") return type.options[0] ?? "";
  return Object.fromEntries(type.fields.map(({ name, type }) => [name, makeEmptyValue(type)]));
}

/** Where a target field gets its value from when the author wrote nothing. */
type ValueSource =
  | { readonly from: "payload"; readonly field?: string }
  /** `index` is the state's place in the list that several states to come from make. */
  | { readonly from: "state"; readonly field: string; readonly index?: number }
  | { readonly from: "stop"; readonly stop: (typeof speakingStops)[number] }
  | { readonly from: "nothing"; readonly value: Schema.Json };

/** The data that a branch can pass on. A state that stays only takes in what is new: it has the rest. */
export function getPassable(
  blueprint: Blueprint,
  { from, all = [], on }: Pick<BlueprintTransition, "from" | "all" | "on">,
  to: string,
): readonly Field[] {
  const payload = getPayload(blueprint, on);
  const fields = [
    ...(hasNamedFields(payload) ? payload : []),
    ...(to === from ? [] : [from, ...all].flatMap((id) => findState(blueprint, id).fields)),
  ];
  return fields.filter(({ name }, index) => fields.findIndex((one) => one.name === name) === index);
}

/** What a target field is set to when the author wrote nothing: what is passed, or the closest value in reach. */
function findValueSource(
  blueprint: Blueprint,
  transition: BlueprintTransition,
  { to, passes }: Branch,
  field: Field,
): ValueSource {
  const { from, all, on } = transition;
  const { name, type } = field;
  const nothing = { from: "nothing", value: makeEmptyValue(type) } as const;
  if (passes && !passes.includes(name))
    return to === from ? { from: "state", field: name } : nothing;
  const state = findState(blueprint, from).fields;
  const payload = getPayload(blueprint, on);
  const has = (fields: readonly Field[]) =>
    fields.some((one) => one.name === name && (type === "unknown" || isSameType(one.type, type)));
  const isPayload = (type: FieldType) => !hasNamedFields(payload) && isSameType(payload, type);
  if (hasNamedFields(payload) && has(payload)) return { from: "payload", field: name };
  // A state that sends itself one value does so to change the field that can hold it.
  const isOnlyFit = state.filter(({ type }) => isPayload(type)).length === 1;
  if (to === from && isOnlyFit && isPayload(type)) return { from: "payload" };
  if (has(state)) return { from: "state", field: name };
  const index = all?.findIndex((id) => has(findState(blueprint, id).fields)) ?? -1;
  if (index >= 0) return { from: "state", field: name, index };
  if (isPayload(type)) return { from: "payload" };
  const stop = on.type === "stop" ? speakingStops.find((stop) => stop === on.stop) : undefined;
  return stop !== undefined && type === "string" ? { from: "stop", stop } : nothing;
}

const writeLiteral = (value: Schema.Json): string => {
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const entries = Object.entries(value).map(([name, inner]) => `${name}: ${writeLiteral(inner)}`);
  if (entries.length > 0) return `{ ${entries.join(", ")} }`;
  return Array.isArray(value) ? "[]" : "{}";
};

/** The value of a target field as code. */
export function inferValue(...field: Parameters<typeof findValueSource>): string {
  const source = findValueSource(...field);
  switch (source.from) {
    case "payload":
      return source.field === undefined ? "payload" : `payload.${source.field}`;
    case "state":
      return `state${source.index === undefined ? "" : `[${source.index}]`}.${source.field}`;
    case "stop":
      return source.stop === "Failed"
        ? "payload.error"
        : 'payload._tag === "Failed" ? payload.error : payload._tag';
    case "nothing":
      return writeLiteral(source.value);
  }
}

/** What a reducer works with. With several states to come from, `state` is a list of them. */
export type Scope = { readonly state: unknown; readonly payload: unknown };

const read = (value: unknown, name: string) => (value as Readonly<Record<string, unknown>>)[name];

/** The same value, without code to run. */
export function makeValueReader(
  ...field: Parameters<typeof findValueSource>
): (scope: Scope) => unknown {
  const source = findValueSource(...field);
  return ({ state, payload }) => {
    switch (source.from) {
      case "payload":
        return source.field === undefined ? payload : read(payload, source.field);
      case "state":
        return read(
          source.index === undefined ? state : (state as readonly unknown[])[source.index],
          source.field,
        );
      case "stop":
        return read(payload, "_tag") === "Failed" ? read(payload, "error") : read(payload, "_tag");
      case "nothing":
        return source.value;
    }
  };
}
