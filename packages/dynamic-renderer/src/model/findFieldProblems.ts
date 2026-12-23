import { isIdentifier } from "@t45/contracts/models/Blueprint";

import { toLabel } from "../reading/words.ts";
import type { Field, FieldType } from "./blueprint.ts";

/** The ids of a collection's fields, which are made of the names, can't be longer either. */
const MOST_LETTERS = 45;

/** Whether people already call one of `others` this. */
export const isTaken = (words: string, others: readonly Field[]) =>
  others.some((other) => toLabel(other).toLowerCase() === words.toLowerCase());

/** What is wrong with data: names that code can't have or that come twice, and choices of nothing. */
export const findFieldProblems = (fields: readonly Field[], owner: string): readonly string[] =>
  fields.flatMap((field, index) => {
    const { name, type } = field;
    const words = toLabel(field);
    const before = fields.slice(0, index);
    const isRepeated = isTaken(words, before) || before.some((other) => other.name === name);
    return [
      ...(isIdentifier(name) ? [] : [`"${words}" in ${owner} isn't a valid name in code.`]),
      ...(name.length > MOST_LETTERS ? [`"${words}" in ${owner} is too long.`] : []),
      ...(isRepeated ? [`"${words}" is used more than once in ${owner}.`] : []),
      ...findTypeProblems(type, words),
    ];
  });

export function findTypeProblems(type: FieldType, owner: string): readonly string[] {
  if (typeof type === "string") return [];
  if (type.type === "choice")
    return type.options.length === 0 ? [`"${owner}" has nothing to choose from.`] : [];
  if (type.type === "link") return type.orNew ? findTypeProblems(type.orNew, owner) : [];
  return type.type === "list"
    ? findTypeProblems(type.of, owner)
    : findFieldProblems(type.fields, owner);
}
