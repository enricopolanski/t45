import { Blueprint as BlueprintSchema } from "@t45/contracts/models/Blueprint";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { type Blueprint, type BlueprintState } from "./blueprint.ts";
import {
  removeProgram,
  removeState,
  tidyReferences,
  updateMessage,
  updateProgram,
} from "./editBlueprint.ts";
import { findProblems } from "./findProblems.ts";

const { name, rootName, initial, states, messages, programs, transitions } = BlueprintSchema.fields;
const Names = Schema.optionalKey(Schema.Array(Schema.String));
const Renames = Schema.optionalKey(
  Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
);

/** Changes to a drawing by someone who doesn't hold it: what is left out stays as it is. */
export const BlueprintPatch = Schema.Struct({
  remove: Schema.optionalKey(
    Schema.Struct({ states: Names, messages: Names, programs: Names, transitions: Names }),
  ).annotate({
    description:
      "Done first. States and transitions by id, messages and programs by name. Whatever only made sense with them goes too, such as a removed state's transitions, the branches that led to it and the states inside it.",
  }),
  rename: Schema.optionalKey(Schema.Struct({ messages: Renames, programs: Renames })).annotate({
    description:
      "Done second. Everything that uses them follows. Rename a state by its id instead.",
  }),
  name: Schema.optionalKey(name),
  rootName: Schema.optionalKey(rootName),
  initial: Schema.optionalKey(initial),
  states: Schema.optionalKey(states).annotate({
    description:
      "New ones, and changed ones in full under the id they have. A changed one that leaves out `needs` or `description` keeps what it has: send `[]` when it no longer needs anything.",
  }),
  messages: Schema.optionalKey(messages).annotate({
    description: "New ones, and changed ones in full under the name they have.",
  }),
  programs: Schema.optionalKey(programs).annotate({
    description: "New ones, and changed ones in full under the name they have.",
  }),
  transitions: Schema.optionalKey(transitions).annotate({
    description: "New ones, and changed ones in full, all their branches included, under their id.",
  }),
});
export type BlueprintPatch = typeof BlueprintPatch.Type;

/** `current` with each of `changed` in the place of the one it replaces, or last. */
function put<Item>(
  current: readonly Item[],
  changed: readonly Item[] = [],
  keyOf: (item: Item) => string,
) {
  const byKey = new Map(changed.map((item) => [keyOf(item), item]));
  const known = new Set(current.map(keyOf));
  return [
    ...current.map((item) => byKey.get(keyOf(item)) ?? item),
    ...[...byKey.values()].filter((item) => !known.has(keyOf(item))),
  ];
}

/** `changed` with the needs and descriptions it leaves out, as they are in `current`. */
const keepUnsaid = (current: readonly BlueprintState[], changed: readonly BlueprintState[]) =>
  changed.map((state): BlueprintState => {
    const { needs, description } = current.find(({ id }) => id === state.id) ?? {};
    return { ...(needs && { needs }), ...(description && { description }), ...state };
  });

/** Parents before their children. */
function sortStates(states: readonly BlueprintState[]) {
  const sorted: BlueprintState[] = [];
  let waiting = states;
  while (waiting.length > 0) {
    const isReady = ({ parent }: BlueprintState) =>
      parent === null || sorted.some(({ id }) => id === parent);
    const ready = waiting.filter(isReady);
    // Inside one that doesn't exist, or inside itself: the drawing's own check names it.
    if (ready.length === 0) return [...sorted, ...waiting];
    sorted.push(...ready);
    waiting = waiting.filter((state) => !ready.includes(state));
  }
  return sorted;
}

const decode = Schema.decodeUnknownResult(BlueprintSchema);

/** The changed drawing, or what is wrong with it. Mistakes that it had before don't count. */
export function patchBlueprint(
  blueprint: Blueprint,
  patch: BlueprintPatch,
): Result.Result<Blueprint, readonly string[]> {
  const { remove = {}, rename = {} } = patch;
  const unknown = [
    ...[...(remove.states ?? [])].filter((id) => !blueprint.states.some((one) => one.id === id)),
    ...[...(remove.transitions ?? [])].filter(
      (id) => !blueprint.transitions.some((one) => one.id === id),
    ),
    ...[...(remove.messages ?? []), ...(rename.messages ?? []).map(({ from }) => from)].filter(
      (name) => !blueprint.messages.some((one) => one.name === name),
    ),
    ...[...(remove.programs ?? []), ...(rename.programs ?? []).map(({ from }) => from)].filter(
      (name) => !blueprint.programs.some((one) => one.name === name),
    ),
  ];
  if (unknown.length > 0)
    return Result.fail(unknown.map((key) => `The drawing has no "${key}" to remove or rename.`));

  let next = blueprint;
  // A state goes with those inside it, so one of them may be gone already.
  for (const id of remove.states ?? [])
    if (next.states.some((state) => state.id === id)) next = removeState(next, id);
  for (const name of remove.programs ?? []) next = removeProgram(next, name);
  next = tidyReferences({
    ...next,
    messages: next.messages.filter(({ name }) => !remove.messages?.includes(name)),
    transitions: next.transitions.filter(({ id }) => !remove.transitions?.includes(id)),
  });
  for (const { from, to } of rename.messages ?? [])
    if (next.messages.some(({ name }) => name === from))
      next = updateMessage(next, from, { name: to });
  for (const { from, to } of rename.programs ?? [])
    if (next.programs.some(({ name }) => name === from))
      next = updateProgram(next, from, { name: to });

  const decoded = decode({
    name: patch.name ?? next.name,
    rootName: patch.rootName ?? next.rootName,
    initial: patch.initial ?? next.initial,
    states:
      patch.states === undefined
        ? next.states
        : sortStates(put(next.states, keepUnsaid(next.states, patch.states), ({ id }) => id)),
    messages: put(next.messages, patch.messages, ({ name }) => name),
    programs: put(next.programs, patch.programs, ({ name }) => name),
    transitions: put(next.transitions, patch.transitions, ({ id }) => id),
  });
  if (Result.isFailure(decoded)) return Result.fail([decoded.failure.message]);
  const changed = tidyReferences(decoded.success);
  const lost = decoded.success.transitions.filter(
    ({ id }) => !changed.transitions.some((transition) => transition.id === id),
  );
  if (lost.length > 0)
    return Result.fail(
      lost.map(
        ({ id, on }) =>
          `The transition "${id}" waits for ${on.type === "stop" ? on.program : on.message}, which doesn't run in the state it leaves: a branch into that state has to start it.`,
      ),
    );
  const unpassed = decoded.success.transitions.flatMap(({ id, branches }) => {
    const settled = changed.transitions.find((transition) => transition.id === id)!;
    return branches.flatMap(({ passes = [] }, index) =>
      passes
        .filter((name) => !settled.branches[index]?.passes?.includes(name))
        .map(
          (name) =>
            `The transition "${id}" passes "${name}", which neither its message brings nor the state it leaves has.`,
        ),
    );
  });
  const unfed = decoded.success.programs.flatMap(({ name, input }) => {
    const settled = changed.programs.find((program) => program.name === name);
    return input
      .filter((needed) => !settled?.input.some((field) => field.name === needed.name))
      .map((needed) => `${name} needs ${needed.name}, which the state it runs in doesn't have.`);
  });
  // A state has what is passed to it: data written on it alone would come from nowhere.
  const invented = (patch.states ?? []).flatMap(({ id, name, fields, needs = [] }) => {
    const isPassed = changed.transitions.some(({ branches }) =>
      branches.some(({ to, passes }) => to === id && passes !== undefined),
    );
    const isNeeded = fields.every((field) => needs.some((need) => need.name === field.name));
    return isNeeded || isPassed
      ? []
      : [`${name} has data that nothing passes to it: name it in "passes" of a branch into it.`];
  });
  const mistakes = [...unpassed, ...unfed, ...invented];
  if (mistakes.length > 0) return Result.fail(mistakes);
  const before = new Set(findProblems(blueprint).map(({ message }) => message));
  const problems = findProblems(changed)
    .map(({ message }) => message)
    .filter((message) => !before.has(message));
  return problems.length > 0 ? Result.fail(problems) : Result.succeed(changed);
}
