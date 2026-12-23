import type { Path } from "@t45/execution-engine/core";

import { type Blueprint, type Branch, getCases, getQuestions } from "../model/blueprint.ts";
import { makeBranch, makeUnique } from "../model/editBlueprint.ts";

const pathOf = (branch: Branch): Path => branch.path ?? [];
/** Whether a branch goes this way: the same answers to the same questions, as far as the way goes. */
const isUnder = (branch: Branch, path: Path) =>
  path.every(
    ({ question, answer }, at) =>
      pathOf(branch)[at]?.question === question && pathOf(branch)[at]?.answer === answer,
  );

/** A question with a single answer left is no question. */
function simplify(branches: readonly Branch[], depth = 0): readonly Branch[] {
  const cases = getCases(branches, depth);
  if (cases.length === 1 && cases[0]!.answer !== null) {
    const inside = branches.map((branch) => ({
      ...branch,
      path: pathOf(branch).toSpliced(depth, 1),
    }));
    return simplify(inside, depth);
  }
  return cases.flatMap(({ inside, leadsTo }) => (leadsTo ? inside : simplify(inside, depth + 1)));
}

/** Words for a question nobody has written yet. */
export const newQuestion = (blueprint: Blueprint) =>
  makeUnique("…", [...getQuestions(blueprint).keys()]);

/** Asks a question where there was a single way to go: both answers go there for now. */
export function splitBranch(blueprint: Blueprint, branches: readonly Branch[], index: number) {
  const branch = branches[index]!;
  const question = newQuestion(blueprint);
  return branches.toSpliced(
    index,
    1,
    { ...branch, path: [...pathOf(branch), { question, answer: "yes" }] },
    { ...branch, path: [...pathOf(branch), { question, answer: "no" }] },
  );
}

/** Words for an answer nobody has written yet. */
export const newAnswer = (blueprint: Blueprint, question: string) =>
  makeUnique("…", getQuestions(blueprint).get(question) ?? []);

/** One more answer to the question asked after this way, after its last one. It goes where the last one goes. */
export function addAnswer(
  blueprint: Blueprint,
  branches: readonly Branch[],
  path: Path,
  question: string,
) {
  const index = branches.findLastIndex((branch) => isUnder(branch, path));
  const last = branches[index]!;
  return branches.toSpliced(index + 1, 0, {
    ...last,
    path: [...path, { question, answer: newAnswer(blueprint, question) }],
  });
}

export const removeAnswer = (branches: readonly Branch[], path: Path) =>
  simplify(branches.filter((branch) => !isUnder(branch, path)));

export const pointBranch = (
  blueprint: Blueprint,
  from: string,
  branches: readonly Branch[],
  index: number,
  to: string,
  isAgain = false,
) =>
  branches.with(index, {
    ...makeBranch(blueprint, from, to, isAgain),
    path: pathOf(branches[index]!),
    passes: branches[index]!.passes ?? [],
  });
