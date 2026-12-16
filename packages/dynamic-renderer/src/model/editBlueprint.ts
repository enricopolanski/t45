import {
  type Blueprint,
  type BlueprintMessage,
  type BlueprintProgram,
  type BlueprintState,
  type BlueprintTransition,
  type Branch,
  findState,
  getChildren,
  getPins,
  getProgramsOf,
  type Trigger,
} from "./blueprint.ts";

const makeId = () => Math.random().toString(36).slice(2, 10);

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
  const [idle, done] = [makeId(), makeId()];
  return {
    name,
    rootName: `${name}State`,
    states: [
      { id: idle, name: "Idle", parent: null, fields: [], isFinal: false },
      { id: done, name: "Done", parent: null, fields: [], isFinal: true },
    ],
    initial: idle,
    messages: [{ name: "FINISH", payload: [] }],
    programs: [],
    transitions: [
      {
        id: makeId(),
        from: idle,
        on: { type: "message", message: "FINISH" },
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

/** Drops what an edit left pointing at nothing, and gives compound states a start. */
function tidyReferences(blueprint: Blueprint): Blueprint {
  const ids = new Set(blueprint.states.map(({ id }) => id));
  const states = blueprint.states.map(({ initial, ...state }): BlueprintState => {
    const children = getChildren(blueprint, state.id);
    if (children.length === 0) return state;
    return {
      ...state,
      initial:
        initial !== undefined && getDescendants(blueprint, state.id).has(initial)
          ? initial
          : children[0]!.id,
    };
  });
  const messages = new Set(blueprint.messages.map(({ name }) => name));
  const programs = blueprint.programs.map((program) => ({
    ...program,
    accepts: program.accepts.filter((name) => messages.has(name)),
    emits: program.emits.filter((name) => messages.has(name)),
  }));
  const connected = blueprint.transitions
    .filter(({ from, on }) => ids.has(from) && (on.type !== "message" || messages.has(on.message)))
    .map((transition): BlueprintTransition => ({
      ...transition,
      branches: transition.branches
        .filter(({ to }) => ids.has(to))
        .map(({ starts, ...branch }) => ({
          ...branch,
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
  const canLeave = ({ from, on }: BlueprintTransition) => {
    if (on.type === "message") return true;
    if (on.type === "completion") {
      const child = states.find(({ id }) => id === on.child);
      return child?.parent === from && child.isFinal;
    }
    const program = getProgramsOf(next, from).find(({ name }) => name === on.program);
    return on.type === "failure"
      ? program?.canFail === true
      : program?.outcomes.some(({ name }) => name === on.outcome) === true;
  };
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

export function addState(blueprint: Blueprint, parent: string | null) {
  const id = makeId();
  const name = makeUnique(
    "NewState",
    blueprint.states.map(({ name }) => name),
  );
  const state = { id, name, parent, fields: [], isFinal: false };
  return {
    id,
    blueprint: tidyReferences({
      ...blueprint,
      states: [...blueprint.states, state],
      transitions: moveWiresInside(blueprint, parent, id),
    }),
  };
}

export function updateState(
  blueprint: Blueprint,
  id: string,
  patch: Partial<Pick<BlueprintState, "name" | "fields" | "isFinal" | "parent">>,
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
  const { name = current.name } = patch;
  // An outcome named like the state is that state, so it keeps its name.
  const rename = (outcome: string) => (outcome === current.name ? name : outcome);
  const fieldNames = matchNames(current.fields, patch.fields);
  return tidyReferences({
    ...blueprint,
    states,
    programs: blueprint.programs.map((program) => ({
      ...program,
      outcomes: program.outcomes.map((outcome) => ({ ...outcome, name: rename(outcome.name) })),
    })),
    transitions: moveWiresInside(blueprint, patch.parent, resolveEntry(blueprint, id)).map(
      (transition) => ({
        ...transition,
        on:
          transition.on.type === "outcome"
            ? { ...transition.on, outcome: rename(transition.on.outcome) }
            : transition.on,
        branches: transition.branches.map((branch) =>
          renameFields(branch, fieldNames, transition.from === id, branch.to === id),
        ),
      }),
    ),
  });
}

/** Keeps a branch's expressions working when fields of the states at its ends are renamed. */
function renameFields(
  branch: Branch,
  names: ReadonlyMap<string, string>,
  isFrom: boolean,
  isTo: boolean,
): Branch {
  const read = (expression: string) =>
    isFrom
      ? expression.replaceAll(/\bstate\.([\w$]+)/g, (_, name) => `state.${names.get(name) ?? name}`)
      : expression;
  return {
    ...branch,
    ...(branch.when !== undefined && { when: read(branch.when) }),
    values: Object.fromEntries(
      Object.entries(branch.values).map(([name, expression]) => [
        isTo ? (names.get(name) ?? name) : name,
        read(expression),
      ]),
    ),
  };
}

export function getDescendants(blueprint: Blueprint, id: string): ReadonlySet<string> {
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

/** Makes the actor, or the compound state around it, start in this state. */
export function setInitial(blueprint: Blueprint, id: string): Blueprint {
  const { parent } = findState(blueprint, id);
  if (parent === null) return { ...blueprint, initial: id };
  return {
    ...blueprint,
    states: blueprint.states.map((state) =>
      state.id === parent ? { ...state, initial: id } : state,
    ),
  };
}

/**
 * Points a wire at a state, whose program it then starts. A wire back to the same state only
 * brings new data, and leaves the program running.
 */
export function makeBranch(
  blueprint: Blueprint,
  { from, on }: Pick<BlueprintTransition, "from" | "on">,
  to: string,
): Branch {
  const program =
    to !== from && canStartProgram({ on }) ? getProgramsOf(blueprint, to)[0] : undefined;
  return { to, values: {}, ...(program && { starts: program.name }) };
}

/** Wires an output pin to a state. Without a trigger it is a new message's pin. */
export function connect(blueprint: Blueprint, from: string, on: Trigger | undefined, to: string) {
  const target = resolveEntry(blueprint, to);
  const known =
    on &&
    blueprint.transitions.find((transition) => transition.from === from && transition.on === on);
  if (known) {
    const branches = [...known.branches.slice(0, -1), makeBranch(blueprint, known, target)];
    return {
      id: known.id,
      blueprint: updateTransition(blueprint, known.id, { branches }),
    };
  }
  const id = makeId();
  const message = makeUnique(
    "NEXT",
    blueprint.messages.map(({ name }) => name),
  );
  const wire = { id, from, on: on ?? { type: "message" as const, message } };
  return {
    id,
    blueprint: tidyReferences({
      ...blueprint,
      messages: on ? blueprint.messages : [...blueprint.messages, { name: message, payload: [] }],
      transitions: [
        ...blueprint.transitions,
        { ...wire, branches: [makeBranch(blueprint, wire, target)] },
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

/** Has every message that leads into the state from elsewhere start the program, or none. */
export function setProgramOf(blueprint: Blueprint, state: string, program: string | undefined) {
  return tidyReferences({
    ...blueprint,
    transitions: blueprint.transitions.map((transition) => ({
      ...transition,
      branches: transition.branches.map(({ starts, ...branch }) => {
        if (branch.to !== state) return { ...branch, ...(starts !== undefined && { starts }) };
        const isStart = canStartProgram(transition) && transition.from !== state;
        return { ...branch, ...(isStart && program !== undefined && { starts: program }) };
      }),
    })),
  });
}

/** The engine starts programs on messages and completions, not on another program's outcome. */
export const canStartProgram = ({ on }: Pick<BlueprintTransition, "on">) =>
  on.type === "message" || on.type === "completion";

export function addMessage(blueprint: Blueprint) {
  const name = makeUnique(
    "MESSAGE",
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
      transition.on.type === "message"
        ? { ...transition, on: { ...transition.on, message: rename(transition.on.message) } }
        : transition,
    ),
  };
}

export function removeMessage(blueprint: Blueprint, name: string) {
  return tidyReferences({
    ...blueprint,
    messages: blueprint.messages.filter((message) => message.name !== name),
  });
}

/** Outcomes are classes of the whole chart, so two programs need different ones. */
export const makeOutcomeName = ({ programs }: Blueprint, name: string) =>
  makeUnique(
    name,
    programs.flatMap(({ outcomes }) => outcomes.map(({ name }) => name)),
  );

export function addProgram(blueprint: Blueprint) {
  const name = makeUnique(
    "Program",
    blueprint.programs.map(({ name }) => name),
  );
  const program: BlueprintProgram = {
    name,
    input: [],
    outcomes: [{ name: makeOutcomeName(blueprint, `${name}Succeeded`), fields: [] }],
    canFail: true,
    accepts: [],
    emits: [],
  };
  return { name, blueprint: { ...blueprint, programs: [...blueprint.programs, program] } };
}

export function updateProgram(
  blueprint: Blueprint,
  name: string,
  patch: Partial<BlueprintProgram>,
) {
  const current = blueprint.programs.find((program) => program.name === name);
  const next = patch.name ?? name;
  const renamed = matchNames(current?.outcomes ?? [], patch.outcomes);
  const rename = (on: Trigger): Trigger => {
    if ((on.type !== "outcome" && on.type !== "failure") || on.program !== name) return on;
    if (on.type === "failure") return { ...on, program: next };
    return { ...on, program: next, outcome: renamed.get(on.outcome) ?? on.outcome };
  };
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

export function removeProgram(blueprint: Blueprint, name: string) {
  return tidyReferences({
    ...blueprint,
    programs: blueprint.programs.filter((program) => program.name !== name),
  });
}

/** The trigger behind an output pin, shared with its transition when there is one. */
export function findTrigger(blueprint: Blueprint, from: string, tag: string) {
  const { exits, programs } = getPins(blueprint, findState(blueprint, from));
  return [...exits, ...programs.flatMap(({ pins }) => pins)].find((pin) => pin.tag === tag)?.on;
}
