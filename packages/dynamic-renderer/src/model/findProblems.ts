import { isClassName, isIdentifier } from "@t45/contracts/models/Blueprint";

import {
  type Blueprint,
  describeType,
  type Field,
  findState,
  getDataTypes,
  getPassable,
  getProgramsOf,
  getTag,
  hasNamedFields,
  isSameType,
} from "./blueprint.ts";
import { findBrowserStepProblems } from "./browserSteps.ts";
import { compileBlueprint } from "./compileBlueprint.ts";
import { resolveEntry } from "./editBlueprint.ts";
import { findFieldProblems, findTypeProblems } from "./findFieldProblems.ts";

export type Problem = { readonly message: string; readonly state?: string };

export type Gap = {
  /** The state that needs it, and the name of what it needs. */
  readonly state: string;
  readonly name: string;
  readonly message: string;
};

/** What states need and don't get yet: nothing wrong, but still to be drawn before there is code. */
export const findGaps = (blueprint: Blueprint): readonly Gap[] =>
  blueprint.states.flatMap(({ id, name: state, needs = [] }) => {
    const ways = blueprint.transitions.flatMap(({ from, on, branches }) =>
      from === id
        ? []
        : branches.flatMap((branch) => (branch.to === id ? [{ from, on, branch }] : [])),
    );
    return needs.flatMap(({ name }): readonly Gap[] => {
      const gap = { state: id, name };
      if (ways.length === 0 || blueprint.initial === id)
        return [{ ...gap, message: `${state} needs ${name}, but nothing leads to it with that.` }];
      return ways.flatMap(({ from, on, branch: { passes = [], values } }) =>
        passes.includes(name) || values[name] !== undefined
          ? []
          : [
              {
                ...gap,
                message: `${state} needs ${name}, which ${getTag(on)} from ${findState(blueprint, from).name} doesn't pass.`,
              },
            ],
      );
    });
  });

/** What is still open, in words: what steps don't get yet, and data that nobody has described. */
export const findOpenPoints = (blueprint: Blueprint): readonly string[] => [
  ...findGaps(blueprint).map(({ message }) => message),
  ...[...getDataTypes(blueprint)].flatMap(([name, fields]) =>
    fields.length === 0 ? [`Nobody has said yet what ${name} is made of.`] : [],
  ),
];

/** What keeps a blueprint from becoming code. Rules the engine checks stay with the engine. */
export function findProblems(blueprint: Blueprint): readonly Problem[] {
  const { states, programs, messages, transitions } = blueprint;
  const problems: Problem[] = [];

  function checkNames(names: readonly string[]) {
    for (const name of new Set(names)) {
      if (!isIdentifier(name)) problems.push({ message: `"${name}" isn't a valid name in code.` });
      if (names.indexOf(name) !== names.lastIndexOf(name))
        problems.push({ message: `"${name}" is used more than once.` });
    }
  }
  function checkFields(fields: readonly Field[], owner: string, state?: string) {
    for (const message of findFieldProblems(fields, owner))
      problems.push({ message, ...(state !== undefined && { state }) });
  }

  checkNames(messages.map(({ name }) => name));
  const classes = [
    blueprint.name,
    blueprint.rootName,
    ...states.map(({ name }) => name),
    ...programs.map(({ name }) => name),
    ...getDataTypes(blueprint).keys(),
  ];
  checkNames(classes);
  for (const name of classes)
    if (isIdentifier(name) && !isClassName(name))
      problems.push({ message: `"${name}" isn't a valid name in code.` });
  for (const { name, payload } of messages)
    if (hasNamedFields(payload)) checkFields(payload, name);
    else for (const message of findTypeProblems(payload, name)) problems.push({ message });
  for (const program of programs) {
    const { name, input, emits, implementation } = program;
    checkFields(input, name);
    if (implementation?.type === "browser")
      for (const message of findBrowserStepProblems(program, implementation.step, messages))
        problems.push({ message });
    if (implementation?.type === "statechart" && implementation.each) {
      const { of, until, none, someUnsure } = implementation.each;
      const list = input.find((field) => field.name === of);
      if (typeof list?.type !== "object" || list.type.type !== "list")
        problems.push({
          message: `${name} goes through "${of}", which isn't a list that it gets.`,
        });
      for (const answer of new Set([...until, none, someUnsure]))
        if (!emits.includes(answer))
          problems.push({ message: `${name} doesn't have "${answer}" among its answers.` });
    }
  }

  for (const { id, name, parent, fields } of states) {
    checkFields(fields, name, id);
    if (parent !== null && findState(blueprint, parent).isParallel) {
      const start = findState(blueprint, resolveEntry(blueprint, id));
      if (start.fields.length > 0)
        problems.push({
          message: `${start.name} starts together with the others, so it can't have fields.`,
          state: start.id,
        });
    }
    const tags = transitions.filter(({ from }) => from === id).map(({ on }) => getTag(on));
    for (const tag of new Set(tags.filter((tag, index) => tags.indexOf(tag) !== index)))
      problems.push({ message: `${name} has more than one wire for ${tag}.`, state: id });

    const running = getProgramsOf(blueprint, id);
    for (const program of running) {
      for (const { name: needed, type } of program.input) {
        const field = fields.find((field) => field.name === needed);
        if (!field || (type !== "unknown" && !isSameType(field.type, type)))
          problems.push({
            message: `${program.name} needs ${needed} (${describeType(type)}), which ${name} doesn't have.`,
            state: id,
          });
      }
    }
    if (running.length > 1)
      problems.push({ message: `${name} runs more than one program.`, state: id });
  }
  for (const transition of transitions)
    for (const { to, passes, values } of transition.branches) {
      if (!passes) continue;
      const { name: target, fields, needs = [] } = findState(blueprint, to);
      const passable = getPassable(blueprint, transition, to);
      for (const { name, type } of fields) {
        if (values[name] !== undefined || (to === transition.from && !passes.includes(name)))
          continue;
        const passed = passes.includes(name) && passable.find((field) => field.name === name);
        const [from, what] = [findState(blueprint, transition.from).name, getTag(transition.on)];
        if (!passed) {
          // What the target needs is a gap instead.
          if (needs.some((need) => need.name === name)) continue;
          problems.push({
            message: `${target} gets ${name} from elsewhere, but not on ${what} from ${from}. Pass it there too, or lead to another step.`,
            state: transition.from,
          });
        } else if (!isSameType(passed.type, type))
          problems.push({
            message: `${target} has ${name} as ${describeType(type)}, but ${what} from ${from} passes ${describeType(passed.type)}.`,
            state: transition.from,
          });
      }
    }
  if (!states.some(({ id }) => id === blueprint.initial))
    problems.push({ message: "The actor needs a state to start in." });
  if (problems.length > 0) return problems;

  try {
    compileBlueprint(blueprint);
    return [];
  } catch (error) {
    return [{ message: error instanceof Error ? error.message : String(error) }];
  }
}
