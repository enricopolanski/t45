import type { BrowserStep } from "@t45/contracts/models/BrowserStep";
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
  getPassable,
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
  return settleData({ ...next, transitions: connected.filter(canLeave) });
}

/**
 * Gives each state what it needs and what the branches into it pass, once one of them says so.
 * Whatever no longer comes from anywhere goes, also from the programs that used it.
 */
function settleData(blueprint: Blueprint): Blueprint {
  const drawn = new Set([
    ...blueprint.states.flatMap(({ id, needs }) => (needs ? [id] : [])),
    ...blueprint.transitions.flatMap(({ branches }) =>
      branches.flatMap(({ to, passes }) => (passes ? [to] : [])),
    ),
  ]);
  if (drawn.size === 0) return blueprint;
  // Next to one that says what it passes, the others mean what they have passed so far.
  const transitions = blueprint.transitions.map((transition) => ({
    ...transition,
    branches: transition.branches.map((branch) => {
      if (branch.passes || !drawn.has(branch.to)) return branch;
      const { fields, needs = [] } = findState(blueprint, branch.to);
      const passed = fields.filter(({ name }) => !needs.some((need) => need.name === name));
      const passes = getPassable(blueprint, transition, branch.to).flatMap(({ name }) =>
        passed.some((field) => field.name === name) ? [name] : [],
      );
      return { ...branch, passes };
    }),
  }));
  /** What a state has whatever is passed: what it needs, and what an expression sets. */
  const getOwn = ({ id, fields, needs = [] }: BlueprintState) => {
    const written = new Set(
      transitions.flatMap(({ branches }) =>
        branches.flatMap(({ to, values }) => (to === id ? Object.keys(values) : [])),
      ),
    );
    const isNeeded = (name: string) => needs.some((need) => need.name === name);
    return [...needs, ...fields.filter(({ name }) => written.has(name) && !isNeeded(name))];
  };
  // It starts from nothing, so data that only goes in circles isn't data.
  let settled: Blueprint = {
    ...blueprint,
    transitions,
    states: blueprint.states.map((state) =>
      drawn.has(state.id) ? { ...state, fields: getOwn(state) } : state,
    ),
  };
  for (let isDone = false; !isDone;) {
    isDone = true;
    for (const transition of transitions)
      for (const { to, passes = [] } of transition.branches) {
        const { fields } = findState(settled, to);
        const added = getPassable(settled, transition, to).filter(
          ({ name }) => passes.includes(name) && !fields.some((field) => field.name === name),
        );
        if (added.length === 0) continue;
        isDone = false;
        settled = {
          ...settled,
          states: settled.states.map((state) =>
            state.id === to ? { ...state, fields: [...fields, ...added] } : state,
          ),
        };
      }
  }
  return {
    ...settled,
    transitions: transitions.map((transition) => ({
      ...transition,
      branches: transition.branches.map((branch) => {
        if (!branch.passes) return branch;
        const known = getPassable(settled, transition, branch.to);
        const passes = branch.passes.filter((name) => known.some((field) => field.name === name));
        return { ...branch, passes };
      }),
    })),
    programs: blueprint.programs.map((program) => {
      const homes = settled.states.filter(({ id }) =>
        getProgramsOf(settled, id).some(({ name }) => name === program.name),
      );
      if (!homes.some(({ id }) => drawn.has(id))) return program;
      const fields = homes.flatMap(({ fields }) => fields);
      const input = program.input.flatMap(
        ({ name }) => fields.find((field) => field.name === name) ?? [],
      );
      return { ...program, input };
    }),
  };
}

/** Says what the branch at `index` passes on, by name. */
export function setPassed(
  blueprint: Blueprint,
  id: string,
  index: number,
  passes: readonly string[],
) {
  const { branches } = blueprint.transitions.find((transition) => transition.id === id)!;
  return updateTransition(blueprint, id, {
    branches: branches.with(index, { ...branches[index]!, passes }),
  });
}

type Renames = {
  readonly answer?: (name: string) => string;
  /** A field of what the program gets. */
  readonly input?: (name: string) => string;
  /** A field of what the answer brings. */
  readonly brought?: (name: string, answer: string) => string;
};
const keep = (name: string) => name;

/** A program whose answers or data are called something else, also in how it does its work. */
function renameInProgram(
  program: BlueprintProgram,
  { answer = keep, input = keep, brought = keep }: Renames,
): BlueprintProgram {
  const { implementation: work } = program;
  const renamed = {
    ...program,
    input: program.input.map((field) => ({ ...field, name: input(field.name) })),
    emits: [...new Set(program.emits.map(answer))],
  };
  if (work?.type === "statechart" && work.each) {
    const { of, none, someUnsure } = work.each;
    // Its other names are of the statechart that does the work.
    const each = { of: input(of), none: answer(none), someUnsure: answer(someUnsure) };
    return { ...renamed, implementation: { ...work, each: { ...work.each, ...each } } };
  }
  if (work?.type !== "browser") return renamed;
  const step = JSON.parse(
    JSON.stringify(work.step).replace(
      /\{\{(\w+)(?=[.}])/gu,
      (_match, name: string) => `{{${input(name)}`,
    ),
  ) as BrowserStep;
  const pages = step.pages.map((page) => ({
    ...page,
    answer: answer(page.answer),
    ...(page.reads && {
      reads: Object.fromEntries(
        Object.entries(page.reads).map(([name, reading]) => [brought(name, page.answer), reading]),
      ),
    }),
  }));
  return { ...renamed, implementation: { ...work, step: { ...step, pages } } };
}

/** Gives data that is passed around a new name wherever it is, before and after `start`. */
function renameData(
  blueprint: Blueprint,
  start: { readonly state: string } | { readonly message: string },
  before: string,
  after: string,
): Blueprint {
  const states = new Set("state" in start ? [start.state] : []);
  const messages = new Set("message" in start ? [start.message] : []);
  /** Where a branch takes the data from: its message, or else the states it leaves. */
  const getSource = ({ from, all = [], on }: BlueprintTransition) => {
    const message =
      on.type === "message"
        ? blueprint.messages.find(({ name }) => name === on.message)
        : undefined;
    const has = (fields: readonly Field[]) => fields.some(({ name }) => name === before);
    if (message && hasNamedFields(message.payload) && has(message.payload))
      return { message: message.name, states: [] };
    const holders = [from, ...all].filter((id) => has(findState(blueprint, id).fields));
    return { message: undefined, states: holders };
  };
  const links = blueprint.transitions.flatMap((transition) =>
    transition.branches.flatMap(({ to, passes }) =>
      passes?.includes(before) ? [{ source: getSource(transition), to }] : [],
    ),
  );
  for (let count = -1; count !== states.size + messages.size;) {
    count = states.size + messages.size;
    for (const { source, to } of links) {
      const isReached =
        states.has(to) ||
        source.states.some((id) => states.has(id)) ||
        (source.message !== undefined && messages.has(source.message));
      if (!isReached) continue;
      states.add(to);
      if (source.message !== undefined) messages.add(source.message);
      for (const id of source.states) states.add(id);
    }
  }
  const renameOne = (name: string) => (name === before ? after : name);
  const rename = <Named extends { readonly name: string }>(fields: readonly Named[]) =>
    fields.map((field) => (field.name === before ? { ...field, name: after } : field));
  const running = new Set(
    [...states].flatMap((id) => getProgramsOf(blueprint, id).map(({ name }) => name)),
  );
  return {
    ...blueprint,
    states: blueprint.states.map((state) =>
      states.has(state.id)
        ? {
            ...state,
            fields: rename(state.fields),
            ...(state.needs && { needs: rename(state.needs) }),
          }
        : state,
    ),
    messages: blueprint.messages.map((message) =>
      messages.has(message.name) && hasNamedFields(message.payload)
        ? { ...message, payload: rename(message.payload) }
        : message,
    ),
    programs: blueprint.programs.map((program) =>
      renameInProgram(program, {
        ...(running.has(program.name) && { input: renameOne }),
        brought: (name, answer) => (messages.has(answer) ? renameOne(name) : name),
      }),
    ),
    transitions: blueprint.transitions.map((transition) => ({
      ...transition,
      branches: transition.branches.map((branch) =>
        branch.passes && states.has(branch.to)
          ? { ...branch, passes: branch.passes.map((name) => (name === before ? after : name)) }
          : branch,
      ),
    })),
  };
}

/** Says what has to be there for the process to be in a state. */
export function setNeeds(blueprint: Blueprint, id: string, needs: readonly Field[]) {
  const names = matchNames(findState(blueprint, id).needs ?? [], needs);
  const renamed = [...names].reduce(
    (next, [before, after]) =>
      before === after ? next : renameData(next, { state: id }, before, after),
    blueprint,
  );
  return tidyReferences({
    ...renamed,
    states: renamed.states.map((state) => {
      if (state.id !== id) return state;
      const { needs: _, ...rest } = state;
      return needs.length === 0 ? rest : { ...rest, needs };
    }),
  });
}

const addMissing = (fields: readonly Field[], added: readonly Field[]) => [
  ...fields,
  ...added.filter(({ name }) => !fields.some((field) => field.name === name)),
];

/** Has a branch pass data that isn't there yet: what happens brings it, or the state before needs it too. */
export function supplyData(
  blueprint: Blueprint,
  id: string,
  index: number,
  data: readonly Field[],
  source: "message" | "state",
): Blueprint {
  const { from, on, branches } = blueprint.transitions.find((transition) => transition.id === id)!;
  const message =
    on.type === "message" ? blueprint.messages.find(({ name }) => name === on.message) : undefined;
  const supplied =
    source === "state"
      ? setNeeds(blueprint, from, addMissing(findState(blueprint, from).needs ?? [], data))
      : message && hasNamedFields(message.payload)
        ? updateMessage(blueprint, message.name, { payload: addMissing(message.payload, data) })
        : blueprint;
  const passes = [...(branches[index]!.passes ?? []), ...data.map(({ name }) => name)];
  return setPassed(supplied, id, index, passes);
}

/**
 * A new state that leads to this one. When a single branch led here, it now leads to the new state,
 * and where the process started here, it now starts there.
 */
export function addStateBefore(blueprint: Blueprint, id: string) {
  const { parent } = findState(blueprint, id);
  const before = generateId();
  const name = makeUnique(
    "NewStep",
    blueprint.states.map(({ name }) => name),
  );
  const message = addMessage(blueprint, "SOMETHING_HAPPENS");
  const ways = blueprint.transitions.flatMap(({ from, branches }) =>
    from === id ? [] : branches.filter(({ to }) => to === id),
  );
  const only = ways.length === 1 ? ways[0] : undefined;
  const program = getProgramsOf(blueprint, id)[0]?.name;
  const line: BlueprintTransition = {
    id: generateId(),
    from: before,
    on: { type: "message", message: message.name },
    branches: [{ to: id, passes: [], values: {}, ...(program && { starts: program }) }],
  };
  return {
    id: before,
    blueprint: tidyReferences({
      ...message.blueprint,
      initial: blueprint.initial === id ? before : blueprint.initial,
      states: blueprint.states.flatMap((state): readonly BlueprintState[] => {
        if (state.id === id) return [{ id: before, name, parent, fields: [] }, state];
        return [state.initial === id ? { ...state, initial: before } : state];
      }),
      transitions: [
        ...blueprint.transitions.map((transition) => ({
          ...transition,
          branches: transition.branches.map((branch): Branch => {
            if (branch !== only) return branch;
            const { starts: _, ...rest } = branch;
            return { ...rest, to: before, passes: [], values: {} };
          }),
        })),
        line,
      ],
    }),
  };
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
  return { to, passes: [], values: {}, ...(program && { starts: program.name }) };
}

/** Wires an output pin to a state. Without a trigger it is a new message's pin. */
export function connect(blueprint: Blueprint, from: string, on: Trigger | undefined, to: string) {
  const target = resolveEntry(blueprint, to);
  const known =
    on &&
    blueprint.transitions.find((transition) => transition.from === from && transition.on === on);
  if (known) {
    const { path, passes } = known.branches.at(-1)!;
    const last = {
      ...makeBranch(blueprint, from, target),
      ...(path && { path }),
      ...(passes && { passes }),
    };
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
  const followed = [...fieldNames].reduce(
    (next, [before, after]) =>
      before === after ? next : renameData(next, { message: name }, before, after),
    blueprint,
  );
  return tidyReferences({
    ...followed,
    messages: isMerged
      ? followed.messages.filter((message) => message.name !== name)
      : followed.messages.map((message) =>
          message.name === name ? { ...message, ...patch } : message,
        ),
    programs: followed.programs.map((program) => ({
      ...renameInProgram(program, { answer: rename }),
      accepts: [...new Set(program.accepts.map(rename))],
    })),
    transitions: followed.transitions.map((transition) =>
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
  });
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
  const rename = (answer: string) => (answer === old.name ? name : answer);
  const speaker = getProgramsOf(blueprint, from).find(({ emits }) => emits.includes(old.name));
  const programs = blueprint.programs.map((program) =>
    program === speaker ? renameInProgram(program, { answer: rename }) : program,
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
