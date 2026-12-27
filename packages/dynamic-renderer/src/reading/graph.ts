import {
  type Blueprint,
  type BlueprintTransition,
  type Branch,
  getCases,
  getChildren,
  getProgramsOf,
  getQuestion,
  getTag,
  isEnd,
  type Field,
  isUndescribed,
  type ProgramImplementation,
} from "../model/blueprint.ts";
import { findGaps } from "../model/findProblems.ts";
import { toDataWords, toEventWords, toLabel, toList, toTitle, toWords } from "./words.ts";

/** How the picture shows a decision, and a step back to an earlier state. */
export type Style = {
  readonly decisions: "none" | "rows" | "label" | "diamond";
  /** What a step waits for: a row in it, or an arrow leaving it with the words on it. */
  readonly messages?: "rows" | "arrows";
  readonly loops: "wire" | "chip";
  /** The same way out or back from three states or more, such as giving up: a wire from each, or its name. */
  readonly repeats?: "wire" | "chip";
  /** Whether a row with a wire also says where it leads. */
  readonly names?: boolean;
  /** Draw one wire to each state and leave the others to the names, so the drawing is a tree. */
  readonly isTree?: boolean;
  /** Leaves out what nobody has decided or described yet. */
  readonly isSettled?: boolean;
};
/** One line into each step, where a reader first meets it. Every other way there is named. */
export const drawing = { loops: "wire", names: true, isTree: true } as const;
/** The same with a diamond where a decision parts. */
export const diamonds = { ...drawing, decisions: "diamond", messages: "arrows" } as const;

export type Row = {
  readonly id: string;
  readonly kind:
    | "message"
    | "timer"
    | "answer"
    | "stop"
    | "join"
    | "program"
    | "question"
    | "option";
  readonly text: string;
  /** The question an option answers. */
  readonly question?: string;
  readonly depth: number;
  /** A wire leaves here. */
  readonly hasPin: boolean;
  /** What happens, in words. */
  readonly note?: string;
  readonly isBack?: boolean;
  /** The last words of the note, when they are the name of a card. */
  readonly name?: string;
  /** The card it leads to. */
  readonly to?: string;
};

export type Card = {
  readonly id: string;
  readonly kind: "state" | "group" | "parallel" | "decision" | "name";
  readonly title: string;
  readonly parent: string | null;
  readonly isStart: boolean;
  readonly isEnd: boolean;
  /** A word or two next to the title. */
  readonly note?: string;
  /** What people say about the state. */
  readonly description?: string;
  /** The names of the data the state needs and doesn't get yet. */
  readonly lacks?: readonly string[];
  /** The states that lead here without a wire. */
  readonly alsoFrom: readonly string[];
  readonly rows: readonly Row[];
  /** The work that runs by itself while the process is in the step, by name and who does it: UML's "do /". */
  readonly does?: readonly {
    readonly title: string;
    readonly by: ProgramImplementation["type"] | undefined;
  }[];
  /** Nobody has said yet what happens when that work fails: the process just stays. */
  readonly isFailureOpen?: boolean;
  /** Where a name leads. */
  readonly to?: string;
  readonly isBack?: boolean;
};

export type Link = {
  readonly id: string;
  readonly from: string;
  readonly row: string;
  readonly to: string;
  readonly label?: string;
  /** What the words on the line are: what a step waits for, or an answer to a diamond's question. */
  readonly tone?: Row["kind"];
  readonly isBack: boolean;
  /** The state the transition leaves, also when the line leaves a diamond. */
  readonly owner: string;
  /** The transition and branch it stands for, to light it up in a run. */
  readonly transition: string;
  readonly branch?: number;
  /** The branches an answer still leaves open, when another question comes next. */
  readonly open?: readonly number[];
};

export type Picture = {
  readonly cards: readonly Card[];
  readonly links: readonly Link[];
  readonly messages: NonNullable<Style["messages"]>;
};

/** The chart without a picture, in the order a reader goes through it: what is in a box follows the box, and ends come last. */
export function makeOutline(blueprint: Blueprint) {
  const { cards } = makePicture(blueprint, { decisions: "rows", loops: "wire", names: true });
  const list = (
    parent: string | null,
    depth: number,
  ): (Card & { readonly depth: number; readonly foot: readonly Row[] })[] =>
    cards
      .filter((card) => card.parent === parent)
      .toSorted((a, b) => Number(a.isEnd) - Number(b.isEnd))
      .flatMap((card) => {
        const inside = list(card.id, depth + 1);
        const isFoot = ({ kind }: Row) => inside.length > 0 && kind === "join";
        // Each answer is a sentence of its own, that starts with its question.
        const rows = card.rows.flatMap((row) =>
          row.kind === "question"
            ? []
            : row.question === undefined
              ? [row]
              : [{ ...row, text: `${row.question} ${row.text}` }],
        );
        return [
          { ...card, depth, rows: rows.filter((row) => !isFoot(row)), foot: [] },
          ...inside,
          ...(card.rows.some(isFoot)
            ? [
                {
                  ...card,
                  id: `${card.id}#foot`,
                  title: "",
                  depth,
                  rows: [],
                  foot: card.rows.filter(isFoot),
                },
              ]
            : []),
        ];
      });
  return list(null, 0);
}

/**
 * Wires into a card come from one other card, and from rows there with no other wire between them.
 * Every reason a diamond gives keeps its line.
 */
function keepTree(cards: readonly Card[], links: readonly Link[]) {
  const source = new Map(links.toReversed().map(({ owner, to }) => [to, owner]));
  const own = links.filter(({ owner, to }) => source.get(to) === owner);
  const decided = links.filter(({ from, owner }) => from !== owner);
  return [
    ...decided,
    ...cards.flatMap(({ rows }) => {
      const wires = rows.flatMap(({ id }) => own.filter(({ row }) => row === id));
      return wires.filter(({ to }, index) => {
        const last = wires.findLastIndex((other) => other.to === to);
        return wires.slice(index, last).every((other) => other.to === to);
      });
    }),
  ];
}

/** A state with the ones inside it that are entered along with it. */
function enterState(blueprint: Blueprint, id: string): string[] {
  const state = blueprint.states.find((state) => state.id === id);
  const inside =
    state?.initial !== undefined
      ? [state.initial]
      : state?.isParallel
        ? getChildren(blueprint, id).map((child) => child.id)
        : [];
  return [id, ...inside.flatMap((child) => enterState(blueprint, child))];
}

/** States in the order a reader meets them: after everything that leads to them, loops aside. */
function orderStates(blueprint: Blueprint) {
  const enter = (id: string) => enterState(blueprint, id);
  const seen = new Set<string>();
  const finished: string[] = [];
  const visit = (id: string) => {
    const entered = enter(id).filter((state) => !seen.has(state));
    for (const state of entered) seen.add(state);
    for (const state of entered.toReversed()) {
      const next = blueprint.transitions.filter(({ from }) => from === state);
      for (const { branches } of next.toReversed())
        for (const { to } of branches.toReversed()) visit(to);
      finished.push(state);
    }
  };
  // What nothing leads to comes last, so it is visited first.
  const reachable = new Set<string>();
  const queue = [blueprint.initial];
  for (const id of queue)
    for (const state of enter(id)) {
      if (reachable.has(state)) continue;
      reachable.add(state);
      for (const { from, branches } of blueprint.transitions)
        if (from === state) queue.push(...branches.map(({ to }) => to));
    }
  for (const { id } of blueprint.states) if (!reachable.has(id)) visit(id);
  visit(blueprint.initial);
  return new Map(finished.toReversed().map((id, index) => [id, index]));
}

/** An arrow goes back when it leads to an earlier state from which the process comes by again. */
function makeIsBack(blueprint: Blueprint) {
  const order = orderStates(blueprint);
  const isWithin = (id: string, box: string) => id === box || id.startsWith(`${box}/`);
  const reaches = (from: string, to: string) => {
    const seen = new Set<string>();
    const queue = [from];
    for (const at of queue) {
      if (isWithin(to, at) || isWithin(at, to)) return true;
      if (seen.has(at)) continue;
      seen.add(at);
      for (const { from: source, branches } of blueprint.transitions)
        if (isWithin(source, at) || isWithin(at, source))
          queue.push(...branches.map(({ to }) => to));
    }
    return false;
  };
  return (from: string, to: string) => order.get(to)! <= order.get(from)! && reaches(to, from);
}

type Arrow = Branch & { readonly index: number };

/** Whether work ends and the process just stays where it is, which an arrow would say nothing about. */
const isIdle = ({ from, on, branches }: BlueprintTransition) =>
  on.type === "stop" && branches.every(({ to, starts }) => to === from && starts === undefined);

export function makePicture(blueprint: Blueprint, style: Style): Picture {
  const order = orderStates(blueprint);
  const isBackFrom = makeIsBack(blueprint);
  const links: Link[] = [];
  const starts = new Set([blueprint.initial, ...blueprint.states.flatMap((s) => s.initial ?? [])]);
  const nameOf = (id: string) => toTitle(blueprint.states.find((state) => state.id === id)!.name);

  const parentOf = (id: string) => blueprint.states.find((state) => state.id === id)!.parent;
  const around = (id: string): string[] => {
    const parent = parentOf(id);
    return parent === null ? [] : [...around(parent), parent];
  };
  /** The parallel state that an arrow from inside it leaves, and that ends with all that runs in it. */
  const findEnded = (from: string, to: string) =>
    around(from).find(
      (box) =>
        blueprint.states.some(({ id, isParallel }) => id === box && isParallel) &&
        ![...around(to), to].includes(box),
    );

  /** Whether the same message, for the same reason, leads there from three states or more. */
  const isRepeated = (id: string, branch: number) => {
    const { on, branches } = blueprint.transitions.find((transition) => transition.id === id)!;
    const toKey = ({ path = [], to }: Branch) => JSON.stringify([path, to]);
    const key = toKey(branches[branch]!);
    return (
      blueprint.transitions.filter(
        (other) =>
          getTag(other.on) === getTag(on) && other.branches.some((one) => toKey(one) === key),
      ).length > 2
    );
  };

  /** The state from which a reader first meets another, going through the process step by step. */
  const firstFrom = new Map<string, string>();
  const met = new Set(enterState(blueprint, blueprint.initial));
  for (const at of met)
    for (const { from, branches } of blueprint.transitions)
      if (from === at)
        for (const { to } of branches) {
          const first = firstFrom.get(to);
          // From the last of the boxes that run at the same time, the line passes none of the others.
          const isLater =
            first !== undefined &&
            findEnded(first, to) !== undefined &&
            findEnded(from, to) !== undefined &&
            order.get(from)! > order.get(first)!;
          if (met.has(to) && !isLater) continue;
          for (const state of enterState(blueprint, to)) met.add(state);
          firstFrom.set(to, from);
        }
  const alsoFrom = new Map<string, Set<string>>();

  const addLink = (
    from: string,
    row: string,
    to: string,
    transition: string,
    branch: number | undefined,
    {
      label,
      tone,
      open,
      source = from,
    }: {
      label?: string | undefined;
      tone?: Row["kind"];
      open?: readonly Arrow[];
      source?: string;
    } = {},
  ) => {
    // Every arrow looks the same, also one that goes back.
    const isBack = style.messages !== "arrows" && isBackFrom(source, to);
    links.push({
      id: `${row}>${to}`,
      from,
      row,
      to,
      isBack,
      owner: source,
      transition,
      ...(branch !== undefined && { branch }),
      ...(label !== undefined && { label }),
      ...(tone && { tone }),
      ...(open && { open: open.map(({ index }) => index) }),
    });
  };

  /** A row that leads somewhere: by a wire, or by naming the place. */
  const leadTo = (
    state: string,
    row: Omit<Row, "hasPin">,
    to: string,
    transition: string,
    branch: number,
  ): Row => {
    const { starts } = blueprint.transitions.find(({ id }) => id === transition)!.branches[branch]!;
    if (to === state)
      return { ...row, hasPin: false, note: starts ? "starts this step again" : "stays here" };
    const isBack = isBackFrom(state, to);
    const ended = findEnded(state, to);
    const lead = isBack ? "back to" : ended === undefined ? "→" : `ends ${nameOf(ended)} →`;
    const named = { ...row, to, isBack, name: nameOf(to), note: `${lead} ${nameOf(to)}` };
    const isFar = style.isTree
      ? isBack || firstFrom.get(to) !== state
      : (isBack && style.loops === "chip") ||
        (style.repeats === "chip" &&
          (isBack || isEnd(blueprint, to)) &&
          isRepeated(transition, branch));
    if (isFar) {
      alsoFrom.set(to, (alsoFrom.get(to) ?? new Set()).add(nameOf(state)));
      return { ...named, hasPin: false };
    }
    addLink(state, row.id, to, transition, branch);
    return style.names ? { ...named, hasPin: true } : { ...row, to, hasPin: true };
  };

  function makeRows(transition: BlueprintTransition, depth: number): Row[] {
    const { id, from, branches } = transition;
    const words = toEventWords(blueprint, transition);
    const isAnytime = words.kind === "message" && getChildren(blueprint, from).length > 0;
    const event = {
      id,
      depth,
      ...words,
      text: `${isAnytime ? "at any moment, " : ""}${words.text}${toDataWords(blueprint, transition)}`,
    };
    const arrows = branches.map((branch, index) => ({ ...branch, index }));
    if (style.messages === "arrows") {
      if (isIdle(transition)) return [];
      // An arrow leaves the step with what it waits for, to the step it leads to, or into a diamond
      // when the step then decides. It says only what happens: "question received", "2 days pass". The
      // box shows no work of its own, so the arrow names it.
      // What the step's work causes, its messages and its ending, starts with its name, as on its "do /" line.
      const { on } = transition;
      const sender = (state: string | null): string | undefined =>
        state === null || on.type !== "message"
          ? undefined
          : (getProgramsOf(blueprint, state).find(({ emits }) => emits.includes(on.message))
              ?.name ?? sender(blueprint.states.find(({ id }) => id === state)!.parent));
      const program = on.type === "stop" ? on.program : sender(from);
      const label =
        on.type === "stop"
          ? event.text.replace("this work", toTitle(on.program))
          : program === undefined
            ? event.text
            : `${toTitle(program)} ${event.text}`;
      // A message gets UML's receive-signal shape; time passing, work ending and joins stay words.
      const isMessage =
        on.type === "message" && (event.kind === "message" || event.kind === "answer");
      const words = { label, tone: isMessage ? ("message" as const) : event.kind };
      if (arrows.length > 1)
        addLink(from, id, decide(transition, arrows), id, undefined, { ...words, open: arrows });
      else addLink(from, id, arrows[0]!.to, id, 0, words);
      return [];
    }
    if (arrows.length === 1) return [leadTo(from, event, arrows[0]!.to, id, 0)];

    if (style.decisions === "rows")
      return [{ ...event, hasPin: false }, ...caseRows(transition, arrows, depth + 1)];
    if (style.decisions === "diamond") {
      addLink(from, id, decide(transition, arrows), id, undefined, { open: arrows });
      return [{ ...event, hasPin: true }];
    }
    // One pin for all branches, as the editor draws it today, with or without words on the wires.
    for (const { to, index, path = [] } of arrows) {
      const label = path.map(({ question, answer }) => `${question} ${answer}`).join(", ");
      addLink(from, id, to, id, index, { label: style.decisions === "label" ? label : undefined });
    }
    return [{ ...event, hasPin: true }];
  }

  /**
   * The question, then a row for each answer with its own wire. A question that follows an answer
   * is indented under it. A branch without an answer here is just one more way.
   */
  function caseRows(
    transition: BlueprintTransition,
    arrows: readonly Arrow[],
    depth: number,
    level = 0,
  ): Row[] {
    const { id, from } = transition;
    const question = getQuestion(arrows, level);
    const asked: Row[] =
      question === undefined
        ? []
        : [
            {
              id: `${id}/${arrows[0]!.index}.${level}?`,
              kind: "question",
              text: question,
              depth,
              hasPin: false,
            },
          ];
    return [
      ...asked,
      ...getCases(arrows, level).flatMap(({ answer, inside, leadsTo }, position): Row[] => {
        const row = {
          id: leadsTo ? `${id}/${leadsTo.index}` : `${id}/${inside[0]!.index}.${level}.${position}`,
          kind: "option" as const,
          depth,
          text: answer ?? "or",
          ...(answer !== null && question !== undefined && { question }),
        };
        if (leadsTo) return [leadTo(from, row, leadsTo.to, id, leadsTo.index)];
        return [{ ...row, hasPin: false }, ...caseRows(transition, inside, depth + 1, level + 1)];
      }),
    ];
  }

  const diamonds: Card[] = [];
  /** The step a diamond or a name comes out of, so it follows that step when the drawing is laid out. */
  const stepOf = new Map<string, string>();
  /** Like a row, a line out of a diamond names the place it leads back to, or one the reader met before. */
  const nameIfFar = (state: string, row: string, to: string, { starts }: Branch) => {
    const isBack = isBackFrom(state, to);
    if (to !== state && !isBack && (!style.isTree || firstFrom.get(to) === state)) return undefined;
    const ended = findEnded(state, to);
    const lead = isBack
      ? "back to"
      : ended === undefined
        ? "\u2192"
        : `ends ${nameOf(ended)} \u2192`;
    // Far from its step, a name says which step stays or starts again.
    const title =
      to === state
        ? starts
          ? `starts ${nameOf(state)} again`
          : `stays in ${nameOf(state)}`
        : `${lead} ${nameOf(to)}`;
    if (to !== state) alsoFrom.set(to, (alsoFrom.get(to) ?? new Set()).add(nameOf(state)));
    const id = `${row}!`;
    // Two messages of a step that lead to the same far place share its name.
    if (!diamonds.some((card) => card.id === id))
      diamonds.push({
        id,
        kind: "name",
        title,
        parent: parentOf(state),
        isStart: false,
        isEnd: false,
        alsoFrom: [],
        rows: [],
        to,
        isBack: isBack && to !== state,
      });
    stepOf.set(id, state);
    return id;
  };
  /**
   * A diamond with the question asked at this level, and a line for each answer with its words.
   * Answers that lead to the same place share a line. Returns the diamond.
   */
  function decide(transition: BlueprintTransition, arrows: readonly Arrow[], level = 0): string {
    const { id, from } = transition;
    const diamond = `${id}?${arrows[0]!.index}.${level}`;
    diamonds.push({
      id: diamond,
      kind: "decision",
      title: getQuestion(arrows, level) ?? "",
      parent: parentOf(from),
      isStart: false,
      isEnd: false,
      alsoFrom: [],
      rows: [],
    });
    stepOf.set(diamond, from);
    const exits: { answers: string[]; inside: Arrow[]; to?: string }[] = [];
    for (const { answer, inside, leadsTo } of getCases(arrows, level)) {
      const answers = answer === null ? [] : [answer];
      const known = leadsTo && exits.find(({ to }) => to === leadsTo.to);
      if (known) known.answers.push(...answers);
      if (known) known.inside.push(...inside);
      else exits.push({ answers, inside: [...inside], ...(leadsTo && { to: leadsTo.to }) });
    }
    for (const [position, { answers, inside, to }] of exits.entries()) {
      // Each answer on a line of its own, so its "or" stands apart from the words.
      const label = answers.length ? answers.join("\nor ") : undefined;
      const row = `${diamond}/${position}`;
      const next =
        to === undefined
          ? `${id}?${inside[0]!.index}.${level + 1}`
          : style.messages === "arrows"
            ? to
            : (nameIfFar(from, row, to, inside[0]!) ?? to);
      addLink(diamond, row, next, id, to === undefined ? undefined : inside[0]!.index, {
        label,
        tone: "option",
        open: inside,
        source: from,
      });
      if (to === undefined) decide(transition, inside, level + 1);
    }
    return diamond;
  }

  const gaps = findGaps(blueprint);
  const toOpenLabel = (field: Field) =>
    `${toLabel(field)}${isUndescribed(field.type) ? " (not described yet)" : ""}`;
  const cards = blueprint.states.map((state): Card => {
    const own = blueprint.transitions.filter(({ from }) => from === state.id);
    const others = blueprint.transitions.flatMap(({ all = [] }) =>
      all.includes(state.id) ? all.filter((id) => id !== state.id) : [],
    );
    const awaited = [...new Set(others.map((id) => nameOf(parentOf(id)!)))];
    const regions = state.isParallel
      ? getChildren(blueprint, state.id).map(({ id }) => nameOf(id))
      : [];
    const programs = getProgramsOf(blueprint, state.id);
    const isLacking = ({ name }: Field) =>
      gaps.some((gap) => gap.state === state.id && gap.name === name);
    const lacks = style.isSettled ? [] : state.fields.filter(isLacking);
    const isOf = (transition: BlueprintTransition, program: (typeof programs)[number]) =>
      transition.on.type === "stop"
        ? transition.on.program === program.name
        : program.emits.includes(transition.on.message);
    const free = own.filter((transition) => !programs.some((program) => isOf(transition, program)));
    // Work without answers that is done has nothing left to decide.
    const isFailureOpen =
      !style.isSettled &&
      programs.some((program) =>
        own.some(
          (one) =>
            one.on.type === "stop" &&
            isOf(one, program) &&
            isIdle(one) &&
            (one.on.stop !== "Ended" || program.emits.length > 0),
        ),
      );
    // With arrows a box shows only the name of its state.
    const isBare = style.messages === "arrows";
    return {
      id: state.id,
      kind: state.isParallel ? "parallel" : state.initial === undefined ? "state" : "group",
      title: toTitle(state.name),
      parent: state.parent,
      isStart: starts.has(state.id),
      isEnd: isEnd(blueprint, state.id),
      ...(state.description !== undefined && { description: state.description }),
      ...(lacks.length > 0 && { lacks: lacks.map(toOpenLabel) }),
      ...(!isBare && awaited.length > 0 && { note: `waits for ${toList(awaited)}` }),
      ...(!isBare && regions.length > 0 && { note: `${toList(regions)} at the same time` }),
      ...(isBare &&
        programs.length > 0 && {
          does: programs.map(({ name, implementation }) => ({
            title: toTitle(name),
            by: implementation?.type,
          })),
        }),
      ...(isBare && isFailureOpen && { isFailureOpen }),
      alsoFrom: [],
      rows: [
        ...programs.flatMap((program) => [
          {
            id: `${state.id}!${program.name}`,
            kind: "program" as const,
            text: toWords(program.name),
            depth: 0,
            hasPin: false,
          },
          // What it answers comes before what happens when it stops.
          ...own
            .filter((one) => isOf(one, program))
            .toSorted((a, b) => Number(a.on.type === "stop") - Number(b.on.type === "stop"))
            .flatMap((one) => makeRows(one, 1)),
        ]),
        ...free.filter(({ all }) => !all).flatMap((transition) => makeRows(transition, 0)),
        ...free.filter(({ all }) => all).flatMap((transition) => makeRows(transition, 0)),
      ].filter(() => !isBare),
    };
  });
  // Arrows go to their step, wherever it is.
  const drawn = style.isTree && style.messages !== "arrows" ? keepTree(cards, links) : links;
  const pins = new Set(drawn.map(({ row }) => row));
  return {
    cards: [...cards, ...diamonds]
      .map((card) => ({
        ...card,
        rows: card.rows.map((row) => ({ ...row, hasPin: pins.has(row.id) })),
        alsoFrom: [...(alsoFrom.get(card.id) ?? [])],
      }))
      .toSorted(
        (a, b) =>
          (order.get(a.id) ?? order.get(stepOf.get(a.id)!)! + 0.5) -
          (order.get(b.id) ?? order.get(stepOf.get(b.id)!)! + 0.5),
      ),
    links: drawn,
    messages: style.messages ?? "rows",
  };
}
