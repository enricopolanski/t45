import { outcomeTag } from "@t45/execution-engine/core";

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

export const fieldTypes = ["string", "number", "boolean", "unknown"] as const;
export type FieldType = (typeof fieldTypes)[number];
export type Field = { readonly name: string; readonly type: FieldType };
/** One value, or named fields. No fields means the message carries nothing. */
export type Payload = FieldType | readonly Field[];

export type BlueprintState = {
  readonly id: string;
  readonly name: string;
  readonly parent: string | null;
  readonly fields: readonly Field[];
  /** Where a compound state starts. A state without it is atomic. */
  readonly initial?: string;
  /** Entering it completes the parent or, at the top level, the actor. */
  readonly isFinal: boolean;
};

export type BlueprintMessage = { readonly name: string; readonly payload: Payload };

export type BlueprintProgram = {
  readonly name: string;
  readonly input: readonly Field[];
  /** An outcome named like a state of the chart is that state. */
  readonly outcomes: readonly { readonly name: string; readonly fields: readonly Field[] }[];
  readonly canFail: boolean;
  /** Messages of the chart forwarded to the running program. */
  readonly accepts: readonly string[];
  /** Messages of the chart the program can send back. */
  readonly emits: readonly string[];
};

export type Trigger =
  | { readonly type: "message"; readonly message: string; readonly after?: string }
  | { readonly type: "outcome"; readonly program: string; readonly outcome: string }
  | { readonly type: "failure"; readonly program: string }
  | { readonly type: "completion"; readonly child: string };

export type Branch = {
  readonly to: string;
  /** Expression over `state` and `payload` choosing this branch. The last branch needs none. */
  readonly when?: string;
  /** Expressions over `state` and `payload`, per target field. Missing ones are inferred. */
  readonly values: Readonly<Record<string, string>>;
  /** The program that runs while the actor stays in the target state. */
  readonly starts?: string;
};

export type BlueprintTransition = {
  readonly id: string;
  readonly from: string;
  readonly on: Trigger;
  readonly branches: readonly Branch[];
};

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
export function getTag(blueprint: Blueprint, from: string, on: Trigger): string {
  switch (on.type) {
    case "message":
      return on.message;
    case "outcome":
      return outcomeTag(on.program, on.outcome);
    case "failure":
      return outcomeTag(on.program);
    case "completion":
      return outcomeTag(findState(blueprint, from).name, findState(blueprint, on.child).name);
  }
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

export type Pin = { readonly tag: string; readonly on: Trigger; readonly isConnected: boolean };

/** Everything that can move an actor out of a state, connected or not. */
export function getPins(blueprint: Blueprint, state: BlueprintState) {
  const connected = new Map(
    blueprint.transitions
      .filter(({ from }) => from === state.id)
      .map(({ on }) => [getTag(blueprint, state.id, on), on]),
  );
  const toPin = (on: Trigger): Pin => {
    const tag = getTag(blueprint, state.id, on);
    return { tag, on: connected.get(tag) ?? on, isConnected: connected.has(tag) };
  };
  const messages = [...connected.values()].filter((on) => on.type === "message").map(toPin);
  const completions = getChildren(blueprint, state.id)
    .filter(({ isFinal }) => isFinal)
    .map(({ id }) => toPin({ type: "completion", child: id }));
  const programs = getProgramsOf(blueprint, state.id).map((program) => ({
    program,
    pins: [
      ...program.outcomes.map(({ name }) =>
        toPin({ type: "outcome", program: program.name, outcome: name }),
      ),
      ...(program.canFail ? [toPin({ type: "failure", program: program.name })] : []),
    ],
  }));
  return { exits: [...messages, ...completions], programs };
}

/**
 * The engine's transitions for a wire. They share its message, but each one starts a program
 * in all of its targets or in none.
 */
export const splitByProgram = ({ branches }: BlueprintTransition) =>
  branches.some(({ starts }) => starts !== undefined)
    ? branches.map((branch) => [branch])
    : [branches];

/** The fields an expression can read from `state` and `payload`. */
function getSources(blueprint: Blueprint, { from, on }: BlueprintTransition) {
  const state = findState(blueprint, on.type === "completion" ? on.child : from).fields;
  switch (on.type) {
    case "message": {
      const message = blueprint.messages.find(({ name }) => name === on.message);
      return { state, payload: message?.payload ?? [] };
    }
    case "outcome":
      return { state, payload: getOutcomeFields(blueprint, on.program, on.outcome) };
    case "failure":
      return { state, payload: "unknown" as const };
    case "completion":
      return { state, payload: state };
  }
}

export function getOutcomeFields(blueprint: Blueprint, program: string, outcome: string) {
  const shared = blueprint.states.find(({ name }) => name === outcome);
  if (shared) return shared.fields;
  return (
    blueprint.programs
      .find(({ name }) => name === program)
      ?.outcomes.find(({ name }) => name === outcome)?.fields ?? []
  );
}

const emptyValues = {
  string: '""',
  number: "0",
  boolean: "false",
  unknown: "undefined",
} satisfies Record<FieldType, string>;

/** What a target field is set to when the author wrote nothing: the closest value in reach. */
export function inferValue(
  blueprint: Blueprint,
  transition: BlueprintTransition,
  to: string,
  field: Field,
) {
  const { state, payload } = getSources(blueprint, transition);
  const has = (fields: readonly Field[]) => fields.some(({ name }) => name === field.name);
  if (typeof payload !== "string" && has(payload)) return `payload.${field.name}`;
  // A state that sends itself one value does so to change the field that can hold it.
  const isOnlyFit = state.filter(({ type }) => type === payload).length === 1;
  if (to === transition.from && isOnlyFit && payload === field.type) return "payload";
  if (has(state)) return `state.${field.name}`;
  if (transition.on.type === "failure" && field.type === "string")
    return "payload instanceof Error ? payload.message : String(payload)";
  if (payload === field.type) return "payload";
  return emptyValues[field.type];
}
