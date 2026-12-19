/** The questions on the way to a place, each with the answer taken. A reason without any stands alone. */
export type Reason<To> = {
  readonly path: readonly { readonly question: string; readonly answer: string }[];
  readonly to: To;
};

/** A diamond: a question, with a line for each answer. */
export type Decision<To> = { readonly question?: string; readonly exits: readonly Exit<To>[] };

/**
 * A line out of a diamond: its answers, one for each reason that takes it; and the place or the
 * next diamond it leads to.
 */
export type Exit<To> = { readonly answers: readonly string[] } & (
  | { readonly to: To; readonly next?: never }
  | { readonly to?: never; readonly next: Decision<To> }
);

/** The diamonds of a decision. Two answers that lead to the same place share a line. */
export function decide<To>(reasons: readonly Reason<To>[], level = 0): Decision<To> {
  const question = reasons.find(({ path }) => path[level])?.path[level]!.question;
  const exits: Exit<To>[] = [];
  for (const [key, inside] of Map.groupBy(
    reasons,
    ({ path }, index) => path[level]?.answer ?? index,
  )) {
    const answers = typeof key === "string" ? [key] : [];
    if (inside.some(({ path }) => path.length > level + 1)) {
      exits.push({ answers, next: decide(inside, level + 1) });
      continue;
    }
    const { to } = inside[0]!;
    const known = exits.findIndex((exit) => exit.next === undefined && exit.to === to);
    if (known === -1) exits.push({ answers, to });
    else
      exits[known] = {
        ...exits[known]!,
        answers: [...exits[known]!.answers, ...answers],
      } as Exit<To>;
  }
  return { ...(question !== undefined && { question }), exits };
}
