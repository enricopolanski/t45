import { generateId } from "@t45/contracts/models/primitives";
import type { Step } from "@t45/execution-engine/core";

import {
  type Blueprint,
  type BlueprintMessage,
  type BlueprintProgram,
  type BlueprintState,
  type BlueprintTransition,
  type Branch,
  type Field,
  findState,
  getChildren,
  getPins,
  getProgramsOf,
  hasNamedFields,
  type Trigger,
} from "./blueprint.ts";

export const makeUnique = (name: string, taken: readonly string[]) => {
  if (!taken.includes(name)) return name;
  let number = 2;
  while (taken.includes(`${name}${number}`)) number++;
  return `${name}${number}`;
};

/** New names by old ones. Things in a list keep their place, so a changed one was renamed. */
const matchNames = (
  before: readonly { readonly name: string }[],
  after: readonly { readonly name: string }[] = [],
) =>
  new Map(
    before.length === after.length
      ? before.map(({ name }, index) => [name, after[index]!.name])
      : [],
  );

export function makeBlueprint(name: string): Blueprint {
  const [idle, done] = [generateId(), generateId()];
  return {
    name,
    rootName: `${name}State`,
    states: [
      { id: idle, name: "FirstStep", parent: null, fields: [] },
      { id: done, name: "Finished", parent: null, fields: [] },
    ],
    initial: idle,
    messages: [{ name: "SOMETHING_HAPPENS", payload: [] }],
    programs: [],
    transitions: [
      {
        id: generateId(),
        from: idle,
        on: { type: "message", message: "SOMETHING_HAPPENS" },
        branches: [{ to: done, values: {} }],
      },
    ],
  };
}

/** The atomic state an actor ends up in when it enters `id`. */
export function resolveEntry(blueprint: Blueprint, id: string): string {
  const { initial } = findState(blueprint, id);
  return initial === undefined ? id : resolveEntry(blueprint, initial);
}

/**
 * Drops what an edit left pointing at nothing, and gives compound states a start. An actor is never
 * in a compound state itself, so a wire into one leads to its start.
 */
export function tidyReferences(blueprint: Blueprint): Blueprint {
  const ids = new Set(blueprint.states.map(({ id }) => id));
  const states = blueprint.states.map(({ initial, isParallel, ...state }): BlueprintState => {
    const children = getChildren(blueprint, state.id);
    if (children.length === 0) return state;
    if (isParallel) return { ...state, isParallel };
    return {
      ...state,
      initial:
        initial !== undefined && getDescendants(blueprint, state.id).has(initial)
          ? initial
          : children[0]!.id,
    };
  });
  const enter = (id: string) => resolveEntry({ ...blueprint, states }, id);
  const messages = new Set(blueprint.messages.map(({ name }) => name));
  const programs = blueprint.programs.map((program) => ({
    ...program,
    accepts: program.accepts.filter((name) => messages.has(name)),
    emits: program.emits.filter((name) => messages.has(name)),
  }));
  const connected = blueprint.transitions
    .filter(
      ({ from, all = [from], on }) =>
        ids.has(from) &&
        all.some((id) => ids.has(id)) &&
        (on.type !== "message" || messages.has(on.message)),
    )
    .map((transition): BlueprintTransition => ({
      ...transition,
      // A join waits for the states that are left.
      ...(transition.all && { all: transition.all.filter((id) => ids.has(id)) }),
      branches: transition.branches
        .filter(({ to }) => ids.has(to))
        .map(({ starts, ...branch }) => ({
          ...branch,
          to: enter(branch.to),
          ...(starts !== undefined && programs.some(({ name }) => name === starts) && { starts }),
        })),
    }))
    .filter(({ branches }) => branches.length > 0);
  const next: Blueprint = {
    ...blueprint,
    states,
    initial: ids.has(blueprint.initial) ? blueprint.initial : (states[0]?.id ?? ""),
    programs,
    transitions: connected,
  };
  // A parallel state also hears how the programs inside it stop.
  const canLeave = ({ from, on }: BlueprintTransition) =>
    on.type === "message" ||
    [from, ...getDescendants(next, from)].some((id) =>
      getProgramsOf(next, id).some(({ name }) => name === on.program),
    );
  return { ...next, transitions: connected.filter(canLeave) };
}

/** An actor is never in a compound state itself, so its first child takes over its wires. */
function moveWiresInside(blueprint: Blueprint, parent: string | null | undefined, child: string) {
  if (!parent || getChildren(blueprint, parent).length > 0) return blueprint.transitions;
  const move = (id: string) => (id === parent ? child : id);
  return blueprint.transitions.map((transition) => ({
    ...transition,
    from: move(transition.from),
    branches: transition.branches.map((branch) => ({ ...branch, to: move(branch.to) })),
  }));
}

/** A new state stands right after another one, or last. */
export function addState(blueprint: Blueprint, parent: string | null, after?: string) {
  const id = generateId();
  const name = makeUnique(
    "NewStep",
    blueprint.states.map(({ name }) => name),
  );
  const state = { id, name, parent, fields: [] };
  const index = after === undefined ? -1 : blueprint.states.findIndex(({ id }) => id === after);
  return {
    id,
    blueprint: tidyReferences({
      ...blueprint,
      states: blueprint.states.toSpliced(index < 0 ? blueprint.states.length : index + 1, 0, state),
      transitions: moveWiresInside(blueprint, parent, id),
    }),
  };
}

export function updateState(
  blueprint: Blueprint,
  id: string,
  patch: Partial<Pick<BlueprintState, "name" | "fields" | "parent" | "isParallel">>,
) {
  const current = findState(blueprint, id);
  const moved = { ...current, ...patch };
  // Keep parents before their children.
  const others = blueprint.states.filter((state) => state.id !== id);
  const descendants = getDescendants(blueprint, id);
  const states =
    patch.parent === undefined
      ? blueprint.states.map((state) => (state.id === id ? moved : state))
      : [
          ...others.filter(({ id }) => !descendants.has(id)),
          moved,
          ...others.filter(({ id }) => descendants.has(id)),
        ];
  const fieldNames = matchNames(current.fields, patch.fields);
  return tidyReferences({
    ...blueprint,
    states,
    transitions: moveWiresInside(blueprint, patch.parent, resolveEntry(blueprint, id)).map(
      (transition) => ({
        ...transition,
        branches: transition.branches.map((branch) =>
          renameFields(
            branch,
            fieldNames,
            transition.from === id ? "state" : undefined,
            branch.to === id,
          ),
        ),
      }),
    ),
  });
}

/** Changes the data a state keeps. The programs that run in it follow: they read it by name. */
export function setFieldsOf(blueprint: Blueprint, id: string, fields: readonly Field[]) {
  const before = findState(blueprint, id).fields;
  const names = matchNames(before, fields);
  const changed = updateState(blueprint, id, { fields });
  return getProgramsOf(blueprint, id).reduce(
    (next, program) =>
      updateProgram(next, program.name, {
        input: program.input.flatMap((needed) => {
          if (!before.some(({ name }) => name === needed.name)) return [needed];
          const name = names.get(needed.name) ?? needed.name;
          return fields.find((field) => field.name === name) ?? [];
        }),
      }),
    changed,
  );
}

/** Without words, the state has no description. */
export const describeState = (blueprint: Blueprint, id: string, words: string): Blueprint => ({
  ...blueprint,
  states: blueprint.states.map((state) => {
    if (state.id !== id) return state;
    const { description: _, ...rest } = state;
    return words === "" ? rest : { ...rest, description: words };
  }),
});

/** Keeps a branch's expressions working when fields they read, or set in its target, are renamed. */
function renameFields(
  branch: Branch,
  names: ReadonlyMap<string, string>,
  source: "state" | "payload" | undefined,
  isTo: boolean,
): Branch {
  const read = (expression: string) =>
    source
      ? expression.replaceAll(
          new RegExp(`\\b${source}\\.([\\w$]+)`, "g"),
          (_, name) => `${source}.${names.get(name) ?? name}`,
        )
      : expression;
  return {
    ...branch,
    values: Object.fromEntries(
      Object.entries(branch.values).map(([name, expression]) => [
        isTo ? (names.get(name) ?? name) : name,
        read(expression),
      ]),
    ),
  };
}

function getDescendants(blueprint: Blueprint, id: string): ReadonlySet<string> {
  return new Set(
    getChildren(blueprint, id).flatMap((child) => [
      child.id,
      ...getDescendants(blueprint, child.id),
    ]),
  );
}

export function removeState(blueprint: Blueprint, id: string) {
  const removed = new Set([id, ...getDescendants(blueprint, id)]);
  return tidyReferences({
    ...blueprint,
    states: blueprint.states.filter((state) => !removed.has(state.id)),
  });
}

/**
 * Points a wire at a state, whose program it then starts. A wire back to the same state only
 * brings new data, and leaves the program and the timers running, unless it starts again.
 */
export function makeBranch(
  blueprint: Blueprint,
  from: string,
  to: string,
  isAgain = false,
): Branch {
  const program = to === from && !isAgain ? undefined : getProgramsOf(blueprint, to)[0];
  return { to, values: {}, ...(program && { starts: program.name }) };
}

/** Wires an output pin to a state. Without a trigger it is a new message's pin. */
export function connect(blueprint: Blueprint, from: string, on: Trigger | undefined, to: string) {
  const target = resolveEntry(blueprint, to);
  const known =
    on &&
    blueprint.transitions.find((transition) => transition.from === from && transition.on === on);
  if (known) {
    const { path } = known.branches.at(-1)!;
    const last = { ...makeBranch(blueprint, from, target), ...(path && { path }) };
    const branches = [...known.branches.slice(0, -1), last];
    return {
      id: known.id,
      blueprint: updateTransition(blueprint, known.id, { branches }),
    };
  }
  const id = generateId();
  const { name: message, blueprint: added } = on
    ? { name: "", blueprint }
    : addMessage(blueprint, "SOMETHING_HAPPENS");
  return {
    id,
    blueprint: tidyReferences({
      ...added,
      transitions: [
        ...blueprint.transitions,
        {
          id,
          from,
          on: on ?? { type: "message", message },
          branches: [makeBranch(blueprint, from, target)],
        },
      ],
    }),
  };
}

export function updateTransition(
  blueprint: Blueprint,
  id: string,
  patch: Partial<Pick<BlueprintTransition, "on" | "branches">>,
) {
  return tidyReferences({
    ...blueprint,
    transitions: blueprint.transitions.map((transition) =>
      transition.id === id ? { ...transition, ...patch } : transition,
    ),
  });
}

export function removeTransition(blueprint: Blueprint, id: string) {
  return tidyReferences({
    ...blueprint,
    transitions: blueprint.transitions.filter((transition) => transition.id !== id),
  });
}

/** Has every wire that begins the state, from elsewhere or again, start the program, or none. */
export function setProgramOf(blueprint: Blueprint, state: string, program: string | undefined) {
  return tidyReferences({
    ...blueprint,
    transitions: blueprint.transitions.map((transition) => ({
      ...transition,
      branches: transition.branches.map((branch) => {
        if (branch.to !== state) return branch;
        const { starts, ...rest } = branch;
        if (transition.from === state && starts === undefined) return rest;
        return { ...rest, ...(program !== undefined && { starts: program }) };
      }),
    })),
  });
}

export function addMessage(blueprint: Blueprint, wish = "MESSAGE") {
  const name = makeUnique(
    wish,
    blueprint.messages.map(({ name }) => name),
  );
  return {
    name,
    blueprint: { ...blueprint, messages: [...blueprint.messages, { name, payload: [] }] },
  };
}

/** A message renamed to another one's name becomes that message. */
export function updateMessage(
  blueprint: Blueprint,
  name: string,
  patch: Partial<BlueprintMessage>,
): Blueprint {
  const rename = (current: string) => (current === name ? (patch.name ?? name) : current);
  const { payload } = blueprint.messages.find((message) => message.name === name)!;
  const fieldNames =
    patch.payload !== undefined && hasNamedFields(payload) && hasNamedFields(patch.payload)
      ? matchNames(payload, patch.payload)
      : new Map<string, string>();
  const isMerged =
    patch.name !== name && blueprint.messages.some((message) => message.name === patch.name);
  return {
    ...blueprint,
    messages: isMerged
      ? blueprint.messages.filter((message) => message.name !== name)
      : blueprint.messages.map((message) =>
          message.name === name ? { ...message, ...patch } : message,
        ),
    programs: blueprint.programs.map((program) => ({
      ...program,
      accepts: [...new Set(program.accepts.map(rename))],
      emits: [...new Set(program.emits.map(rename))],
    })),
    transitions: blueprint.transitions.map((transition) =>
      transition.on.type === "message" && transition.on.message === name
        ? {
            ...transition,
            on: { ...transition.on, message: rename(name) },
            branches: transition.branches.map((branch) =>
              renameFields(branch, fieldNames, "payload", false),
            ),
          }
        : transition,
    ),
  };
}

/** Has one transition listen for another message, and leaves the others that hear the old one alone. */
export function setMessageOf(blueprint: Blueprint, id: string, name: string): Blueprint {
  const transition = blueprint.transitions.find((transition) => transition.id === id)!;
  const { from, on } = transition;
  if (on.type !== "message" || on.message === name) return blueprint;
  const old = blueprint.messages.find((message) => message.name === on.message)!;
  const transitions = blueprint.transitions.map((other) =>
    other === transition ? { ...transition, on: { ...on, message: name } } : other,
  );
  const speaker = getProgramsOf(blueprint, from).find(({ emits }) => emits.includes(old.name));
  const programs = blueprint.programs.map((program) =>
    program === speaker
      ? {
          ...program,
          emits: [...new Set(program.emits.map((one) => (one === old.name ? name : one)))],
        }
      : program,
  );
  const isUsed =
    transitions.some(({ on }) => on.type === "message" && on.message === old.name) ||
    programs.some(({ emits, accepts }) => [...emits, ...accepts].includes(old.name));
  const isKnown = blueprint.messages.some((message) => message.name === name);
  const messages = [
    ...blueprint.messages.filter((message) => message !== old || isUsed),
    ...(isKnown ? [] : [{ ...old, name }]),
  ];
  return tidyReferences({ ...blueprint, messages, programs, transitions });
}

export function addProgram(blueprint: Blueprint, wish = "Program") {
  const name = makeUnique(
    wish,
    blueprint.programs.map(({ name }) => name),
  );
  const program: BlueprintProgram = { name, input: [], accepts: [], emits: [] };
  return { name, blueprint: { ...blueprint, programs: [...blueprint.programs, program] } };
}

export function updateProgram(
  blueprint: Blueprint,
  name: string,
  patch: Partial<BlueprintProgram>,
) {
  const next = patch.name ?? name;
  const rename = (on: Trigger): Trigger =>
    on.type === "stop" && on.program === name ? { ...on, program: next } : on;
  return tidyReferences({
    ...blueprint,
    programs: blueprint.programs.map((program) =>
      program.name === name ? { ...program, ...patch } : program,
    ),
    transitions: blueprint.transitions.map((transition) => ({
      ...transition,
      on: rename(transition.on),
      branches: transition.branches.map((branch) =>
        branch.starts === name ? { ...branch, starts: next } : branch,
      ),
    })),
  });
}

/** Removes a program with the wires that its answers and its stops had. */
export function removeWork(blueprint: Blueprint, state: string, name: string) {
  const emits = blueprint.programs.find((program) => program.name === name)?.emits ?? [];
  return removeProgram(
    {
      ...blueprint,
      transitions: blueprint.transitions.filter(
        ({ from, on }) => from !== state || on.type !== "message" || !emits.includes(on.message),
      ),
    },
    name,
  );
}

export function removeProgram(blueprint: Blueprint, name: string) {
  return tidyReferences({
    ...blueprint,
    programs: blueprint.programs.filter((program) => program.name !== name),
  });
}

/** The trigger behind an output pin, shared with its transition when there is one. */
export function findTrigger(blueprint: Blueprint, from: string, tag: string) {
  const { exits, programs } = getPins(blueprint, findState(blueprint, from), true);
  return [...exits, ...programs.flatMap(({ pins }) => pins)].find((pin) => pin.tag === tag)?.on;
}

/** Every step of every branch, through `change`. */
const mapSteps = (blueprint: Blueprint, change: (step: Step) => Step): Blueprint => ({
  ...blueprint,
  transitions: blueprint.transitions.map((transition) => ({
    ...transition,
    branches: transition.branches.map((branch) =>
      branch.path ? { ...branch, path: branch.path.map(change) } : branch,
    ),
  })),
});

/** The same question means the same thing, so it changes wherever it is asked. */
export const renameQuestion = (blueprint: Blueprint, question: string, next: string) =>
  mapSteps(blueprint, (step) => (step.question === question ? { ...step, question: next } : step));

/** So does an answer to it. */
export const renameAnswer = (
  blueprint: Blueprint,
  question: string,
  answer: string,
  next: string,
) =>
  mapSteps(blueprint, (step) =>
    step.question === question && step.answer === answer ? { ...step, answer: next } : step,
  );
