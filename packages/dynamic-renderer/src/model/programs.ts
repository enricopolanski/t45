import type { Each } from "@t45/contracts/models/Blueprint";
import { generateId } from "@t45/contracts/models/primitives";

import { toLabel, toMessageName, toName, toWords } from "../reading/words.ts";
import {
  type Blueprint,
  type BlueprintMessage,
  type BlueprintProgram,
  type BlueprintState,
  type BlueprintTransition,
  describeType,
  type Field,
  findState,
  getDataTypes,
  getFields,
  getProgramsOf,
  isEnd,
  isSameType,
  type ProgramImplementation,
} from "./blueprint.ts";
import {
  connect,
  findTrigger,
  makeUnique,
  resolveEntry,
  setNeeds,
  tidyReferences,
  updateMessage,
  updateProgram,
} from "./editBlueprint.ts";

/** What a program gets to work with, and the messages it can answer with. */
export type Contract = {
  readonly input: readonly Field[];
  readonly answers: readonly BlueprintMessage[];
};

/** What the chart that starts a program sends it and expects back. */
export const getContract = (
  { messages }: Blueprint,
  { input, emits }: BlueprintProgram,
): Contract => ({ input, answers: messages.filter(({ name }) => emits.includes(name)) });

/**
 * What a statechart gets and answers with as the program of another one: it gets the data of what
 * sets it off, and each of its ends is an answer, with the data that is there.
 */
export function readContract(blueprint: Blueprint): Contract {
  const message = findStartMessage(blueprint);
  return {
    input: message ? getFields(message.payload) : [],
    answers: blueprint.states
      .filter(({ id }) => isEnd(blueprint, id))
      .map(({ name, fields, needs = [] }) => ({
        name: getAnswerName(name),
        payload: [...needs, ...findLacking(needs, fields)],
      })),
  };
}

/** What a program gets and answers with that has the statechart work for one entry after the other. */
export function applyEach({ input, answers }: Contract, each: Each | undefined): Contract {
  if (each === undefined) return { input, answers };
  const { of, as, until, none, someUnsure } = each;
  return {
    input: input.map((field) =>
      field.name === as ? { name: of, type: { type: "list", of: field.type } } : field,
    ),
    answers: [
      ...answers.filter(({ name }) => until.includes(name)),
      ...[...new Set([none, someUnsure])].map((name) => ({ name, payload: [] })),
    ],
  };
}

/** Where what does the work of a program differs from what the chart that starts it counts on. */
export function findStatechartGaps(
  blueprint: Blueprint,
  program: BlueprintProgram,
  inner: Blueprint,
): readonly string[] {
  const actual = readContract(inner);
  const { implementation } = program;
  const each = implementation?.type === "statechart" ? implementation.each : undefined;
  return [
    ...(each && !actual.input.some(({ name }) => name === each.as)
      ? [`It doesn't take an entry as "${toWords(each.as)}".`]
      : []),
    ...(each?.unsure ?? []).flatMap((name) =>
      findAnswer(actual, name) ? [] : [`It never ends with "${toWords(name)}".`],
    ),
    ...findContractGaps(getContract(blueprint, program), applyEach(actual, each)),
    ...findRestarts(inner),
  ];
}

/** What sets a statechart off: the message that leads out of the step it starts in. */
export function findStartMessage(blueprint: Blueprint): BlueprintMessage | undefined {
  const start = resolveEntry(blueprint, blueprint.initial);
  const first = blueprint.transitions.find(
    ({ from, on }) => from === start && on.type === "message" && on.after === undefined,
  )?.on;
  return blueprint.messages.find(({ name }) => first?.type === "message" && name === first.message);
}

/** Another statechart sets it off once, so nothing brings that message again later. */
export function findRestarts(blueprint: Blueprint): readonly string[] {
  const message = findStartMessage(blueprint);
  const first = resolveEntry(blueprint, blueprint.initial);
  const isAwaitedAgain = blueprint.transitions.some(
    ({ from, on, branches }) =>
      (from !== first && on.type === "message" && !on.after && on.message === message?.name) ||
      branches.some(({ to }) => resolveEntry(blueprint, to) === first),
  );
  return message && isAwaitedAgain
    ? [`It waits for "${toWords(message.name)}" again later, but it only gets that once here.`]
    : [];
}

/** The answer that an end of a statechart gives, by the end's name. */
export const getAnswerName = (state: string) => toMessageName(toWords(state));

/** Those of `wanted` that `fields` doesn't have. */
const findLacking = (fields: readonly Field[], wanted: readonly Field[]) =>
  wanted.filter(
    ({ name, type }) =>
      !fields.some((field) => field.name === name && isSameType(field.type, type)),
  );
const findAnswer = ({ answers }: Contract, name: string) =>
  answers.find((answer) => answer.name === name);
const describeFields = (fields: readonly Field[]) =>
  fields.map((field) => `${toLabel(field)} (${describeType(field.type)})`).join(", ");

/** Where what a chart sends its program and waits for differs from what that statechart does. */
export function findContractGaps(expected: Contract, actual: Contract): readonly string[] {
  const needed = findLacking(expected.input, actual.input);
  return [
    ...(needed.length > 0
      ? [`It needs ${describeFields(needed)}, which it doesn't get here.`]
      : []),
    ...expected.answers.flatMap(({ name, payload }) => {
      const answer = findAnswer(actual, name);
      if (!answer) return [`It never ends with "${toWords(name)}".`];
      const lacking = findLacking(getFields(answer.payload), getFields(payload));
      return lacking.length > 0
        ? [`It ends with "${toWords(name)}" without ${describeFields(lacking)}.`]
        : [];
    }),
    ...actual.answers.flatMap(({ name }) =>
      findAnswer(expected, name)
        ? []
        : [`It can also end with "${toWords(name)}", which nothing here waits for.`],
    ),
  ];
}

/**
 * Has a step give its program what that needs, and wait for every answer it has. Only adds: what
 * the chart expects beyond that stays for people to decide.
 */
export function followContract(
  blueprint: Blueprint,
  state: string,
  name: string,
  { input, answers }: Contract,
): Blueprint {
  const getProgram = ({ programs }: Blueprint) => programs.find((one) => one.name === name)!;
  const addNew = (fields: readonly Field[], added: readonly Field[]) => [
    ...fields,
    ...added.filter((field) => !fields.some((one) => one.name === field.name)),
  ];
  const { needs = [], fields } = findState(blueprint, state);
  const missing = input.filter((field) => !fields.some((one) => one.name === field.name));
  const supplied =
    missing.length > 0 ? setNeeds(blueprint, state, addNew(needs, missing)) : blueprint;
  const fed = updateProgram(supplied, name, { input: addNew(getProgram(supplied).input, input) });
  return answers.reduce((next, answer) => {
    const { emits } = getProgram(next);
    if (emits.includes(answer.name)) return next;
    const known = next.messages.find((message) => message.name === answer.name);
    const told = known
      ? updateMessage(next, answer.name, {
          payload: addNew(getFields(known.payload), getFields(answer.payload)),
        })
      : { ...next, messages: [...next.messages, answer] };
    const said = updateProgram(told, name, { emits: [...emits, answer.name] });
    return connect(said, state, findTrigger(said, state, answer.name), state).blueprint;
  }, fed);
}

/**
 * A statechart to begin drawing a program with: it is set off by what the program gets, and ends
 * once for each of its answers, which needs what that answer carries. How it gets there is open.
 */
export function drawProgram(blueprint: Blueprint, program: BlueprintProgram): Blueprint {
  const { input, answers } = getContract(blueprint, program);
  const rootName = `${program.name}State`;
  const taken = [program.name, rootName, ...getDataTypes(blueprint).keys()];
  const makeState = (wish: string, needs: readonly Field[] = []): BlueprintState => {
    const name = makeUnique(wish, taken);
    taken.push(name);
    return {
      id: generateId(),
      name,
      parent: null,
      fields: [],
      ...(needs.length > 0 && { needs }),
    };
  };
  const start = makeState("Waiting");
  const first = makeState("FirstStep");
  const ends = (answers.length > 0 ? answers : [{ name: "FINISHED", payload: [] }]).map(
    ({ name, payload }) => ({ name, end: makeState(toName(toWords(name)), getFields(payload)) }),
  );
  const lead = (
    from: BlueprintState,
    message: string,
    to: BlueprintState,
    passes: readonly string[],
  ): BlueprintTransition => ({
    id: generateId(),
    from: from.id,
    on: { type: "message", message },
    branches: [{ to: to.id, passes, values: {} }],
  });
  const set = makeUnique(
    "START",
    ends.map(({ name }) => name),
  );
  return tidyReferences({
    name: program.name,
    rootName,
    states: [start, first, ...ends.map(({ end }) => end)],
    initial: start.id,
    messages: [{ name: set, payload: input }, ...ends.map(({ name }) => ({ name, payload: [] }))],
    programs: [],
    transitions: [
      lead(
        start,
        set,
        first,
        input.map(({ name }) => name),
      ),
      ...ends.map(({ name, end }) => lead(first, name, end, [])),
    ],
  });
}

/** Where the code of a program lies, among the files of the drawing it belongs to. */
export const getProgramPath = (name: string) => `programs/${name}.ts`;

/** The steps whose program is this statechart or agent. */
export const findUses = (
  blueprint: Blueprint,
  { type, id }: Extract<ProgramImplementation, { readonly id: string }>,
) =>
  blueprint.states.filter((state) =>
    getProgramsOf(blueprint, state.id).some(
      ({ implementation }) =>
        implementation?.type === type && "id" in implementation && implementation.id === id,
    ),
  );
