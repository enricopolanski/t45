import { type Blueprint, type Field, findState, getPins, getTag } from "./blueprint.ts";
import { compileBlueprint } from "./compileBlueprint.ts";

export type Problem = { readonly message: string; readonly state?: string };

const isIdentifier = (name: string) => /^[A-Za-z_$][\w$]*$/.test(name);

/** What keeps a blueprint from becoming code. Rules the engine checks stay with the engine. */
export function findProblems(blueprint: Blueprint): readonly Problem[] {
  const { states, programs, messages, transitions } = blueprint;
  const problems: Problem[] = [];

  function checkNames(names: readonly string[], where = "", state?: string) {
    const report = (message: string) =>
      problems.push({ message, ...(state !== undefined && { state }) });
    for (const name of new Set(names)) {
      if (!isIdentifier(name)) report(`"${name}"${where} isn't a valid name in code.`);
      if (names.indexOf(name) !== names.lastIndexOf(name))
        report(`"${name}" is used more than once${where}.`);
    }
  }
  const checkFields = (fields: readonly Pick<Field, "name">[], owner: string, state?: string) =>
    checkNames(
      fields.map(({ name }) => name),
      ` in ${owner}`,
      state,
    );

  const stateNames = new Set(states.map(({ name }) => name));
  // Programs may share an outcome, but then it is one class with the same fields.
  const outcomes = new Map(
    programs.flatMap(({ outcomes }) =>
      outcomes
        .filter(({ name }) => !stateNames.has(name))
        .map((outcome) => [JSON.stringify(outcome), outcome.name]),
    ),
  );
  checkNames(messages.map(({ name }) => name));
  // Each of these is a class of the generated module.
  checkNames([
    blueprint.name,
    blueprint.rootName,
    ...states.map(({ name }) => name),
    ...programs.map(({ name }) => name),
    ...outcomes.values(),
  ]);
  for (const { name, payload } of messages)
    if (typeof payload !== "string") checkFields(payload, name);
  for (const { name, input, outcomes } of programs) {
    checkFields(input, name);
    checkFields(outcomes, name);
    for (const outcome of outcomes) checkFields(outcome.fields, outcome.name);
  }

  for (const state of states) {
    const { id, name, fields } = state;
    checkFields(fields, name, id);
    const tags = transitions
      .filter(({ from }) => from === id)
      .map(({ from, on }) => getTag(blueprint, from, on));
    for (const tag of new Set(tags.filter((tag, index) => tags.indexOf(tag) !== index)))
      problems.push({ message: `${name} has more than one wire for ${tag}.`, state: id });

    const running = getPins(blueprint, state).programs;
    for (const { program, pins } of running) {
      for (const { on, isConnected } of pins) {
        if (isConnected) continue;
        const outcome = on.type === "outcome" ? `outcome ${on.outcome}` : "failure";
        problems.push({ message: `The ${outcome} of ${program.name} leads nowhere.`, state: id });
      }
      for (const { name: needed, type } of program.input) {
        const field = fields.find((field) => field.name === needed);
        if (!field || (type !== "unknown" && field.type !== type))
          problems.push({
            message: `${program.name} needs ${needed} as a ${type}, which ${name} doesn't have.`,
            state: id,
          });
      }
    }
    if (running.length > 1)
      problems.push({ message: `${name} runs more than one program.`, state: id });
  }
  for (const { on, branches } of transitions) {
    if (on.type !== "outcome" && on.type !== "failure") continue;
    for (const { to } of branches) {
      const next = getPins(blueprint, findState(blueprint, to)).programs[0]?.program.name;
      if (next === undefined) continue;
      problems.push({
        message: `${on.program} can't lead to ${next}: only a message can start a program.`,
        state: to,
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
