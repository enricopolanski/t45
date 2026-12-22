import type { Path } from "@t45/execution-engine/core";

/**
 * A chart as plain data: what the canvas draws, the editor changes and the browser stores.
 * `readBlueprint` makes one from an engine definition and `compileBlueprint` goes back.
 */
export type Blueprint = {
  readonly name: string;
  readonly rootName: string;
  /** Parents come before their children. */
  readonly states: readonly BlueprintState[];
  /** The state the actor starts in: a top-level state or one of its descendants. */
  readonly initial: string;
  readonly messages: readonly BlueprintMessage[];
  readonly programs: readonly BlueprintProgram[];
  readonly transitions: readonly BlueprintTransition[];
};

const fieldTypes = ["string", "number", "boolean", "unknown"] as const;
export type FieldType = (typeof fieldTypes)[number];
export type Field = { readonly name: string; readonly type: FieldType };
/** One value, or named fields. No fields means the message carries nothing. */
export type Payload = FieldType | readonly Field[];

export type BlueprintState = {
  readonly id: string;
  readonly name: string;
  readonly parent: string | null;
  readonly fields: readonly Field[];
  /** What people say about it, in words. */
  readonly description?: string;
  /** Where an actor starts inside this state. */
  readonly initial?: string;
  /** The states inside are all active at once. */
  readonly isParallel?: boolean;
};

/** Sent to the actor from outside, or by the programs that have it in `emits`. */
export type BlueprintMessage = { readonly name: string; readonly payload: Payload };

export type BlueprintProgram = {
  readonly name: string;
  readonly input: readonly Field[];
  /** Messages of the chart forwarded to the running program. */
  readonly accepts: readonly string[];
  /** Messages the program sends to the chart. */
  readonly emits: readonly string[];
};

/** How the engine says a program stopped. `Stopped` is any way without a wire of its own. */
export const stops = ["Ended", "Failed", "Cancelled", "Lost", "Stopped"] as const;
export type Stop = (typeof stops)[number];

export type Trigger =
  | { readonly type: "message"; readonly message: string; readonly after?: string }
  | { readonly type: "stop"; readonly program: string; readonly stop: Stop };

export type Branch = {
  readonly to: string;
  /** Why the reducer goes this way: the questions on the way, in order, each with the answer taken. A target can have several. */
  readonly path?: Path;
  /** Expressions over `state` and `payload`, per target field. Missing ones are inferred. */
  readonly values: Readonly<Record<string, string>>;
  /** The program that runs while the actor stays in the target state. */
  readonly starts?: string;
};

export type BlueprintTransition = {
  readonly id: string;
  readonly from: string;
  /** States inside a parallel `from` that must all be active. */
  readonly all?: readonly string[];
  readonly on: Trigger;
  readonly branches: readonly Branch[];
};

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

/** What a stop says about itself, for a field that has no better value. */
const stopTexts: Partial<Record<Stop, string>> = {
  Failed: "payload.error",
  Stopped: 'payload._tag === "Failed" ? payload.error : payload._tag',
};

const emptyValues = {
  string: '""',
  number: "0",
  boolean: "false",
  unknown: "null",
} satisfies Record<FieldType, string>;

/** What a target field is set to when the author wrote nothing: the closest value in reach. */
export function inferValue(
  blueprint: Blueprint,
  transition: BlueprintTransition,
  to: string,
  field: Field,
) {
  const { from, all, on } = transition;
  const state = findState(blueprint, from).fields;
  const payload = getPayload(blueprint, on);
  const has = (fields: readonly Field[]) =>
    fields.some(
      ({ name, type }) => name === field.name && (type === field.type || field.type === "unknown"),
    );
  if (typeof payload !== "string" && has(payload)) return `payload.${field.name}`;
  // A state that sends itself one value does so to change the field that can hold it.
  const isOnlyFit = state.filter(({ type }) => type === payload).length === 1;
  if (to === from && isOnlyFit && payload === field.type) return "payload";
  if (has(state)) return `state.${field.name}`;
  // With several states to come from, `state` is a list of them.
  const holder = all?.findIndex((id) => has(findState(blueprint, id).fields)) ?? -1;
  if (holder >= 0) return `state[${holder}].${field.name}`;
  if (payload === field.type) return "payload";
  const text = on.type === "stop" && field.type === "string" ? stopTexts[on.stop] : undefined;
  return text ?? emptyValues[field.type];
}
