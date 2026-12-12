/**
 * A statechart as data, and the transition function that runs it. A state with `states` is
 * compound, with one of them active (the first when it is entered), or parallel, with all of them
 * active; a state without is a leaf. States are addressed by the path of their keys from the
 * root, joined by "/".
 *
 * The chart only decides: actions are data its host carries out, and any of them may refuse the
 * event, which then changes nothing.
 */
export interface StateNode<Action> {
  readonly type?: "parallel";
  readonly states?: Readonly<Record<string, StateNode<Action>>>;
  /** What each event type does while the state is active. */
  readonly on?: Readonly<Record<string, Transition<Action>>>;
  /** Taken when the state is entered, parents before children. */
  readonly entry?: ReadonlyArray<Action>;
  /** What the state starts, taken once the event has entered every state it enters. */
  readonly invoke?: ReadonlyArray<Action>;
}

export interface Transition<Action> {
  /**
   * The state entered: a child of a compound state holding the source, whose active states are
   * left. None stays put.
   */
  readonly target?: string;
  readonly actions?: ReadonlyArray<Action>;
}

/** The active leaf states, by path; their ancestors are active too. */
export type Configuration = ReadonlyArray<string>;

/** A transition's outcome: the configuration after it and the actions to carry out, in order. */
export interface Outcome<Action> {
  readonly configuration: Configuration;
  readonly actions: ReadonlyArray<Action>;
  /** The entered states' `invoke`, carried out after `actions`. */
  readonly invocations: ReadonlyArray<Action>;
}

const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");

/** `path` and the states containing it, innermost first, ending with the root "". */
const lineageOf = (path: string): ReadonlyArray<string> =>
  path === "" ? [""] : [path, ...lineageOf(parentOf(path))];

const nodeAt = <Action>(chart: StateNode<Action>, path: string): StateNode<Action> =>
  path === "" ? chart : path.split("/").reduce((node, key) => node.states![key]!, chart);

interface Entering<Action> {
  readonly configuration: Array<string>;
  readonly actions: Array<Action>;
  readonly invocations: Array<Action>;
}

/** Enters `path` and the states it starts in: a compound's first state, a parallel's every state. */
const enter = <Action>(chart: StateNode<Action>, path: string, into: Entering<Action>): void => {
  const node = nodeAt(chart, path);
  into.actions.push(...(node.entry ?? []));
  into.invocations.push(...(node.invoke ?? []));
  const keys = Object.keys(node.states ?? {});
  if (keys.length === 0) into.configuration.push(path);
  for (const key of node.type === "parallel" ? keys : keys.slice(0, 1))
    enter(chart, path === "" ? key : `${path}/${key}`, into);
};

/** The chart's configuration when it starts, and the actions of entering it. */
export const start = <Action>(chart: StateNode<Action>): Outcome<Action> => {
  const into: Entering<Action> = { configuration: [], actions: [], invocations: [] };
  enter(chart, "", into);
  return into;
};

/**
 * What an event of type `type` does in `configuration`: the transition of the innermost active
 * state that has one, so a state's own handling overrides its ancestors'.
 */
export const transitionOf = <Action>(
  chart: StateNode<Action>,
  configuration: Configuration,
  type: string,
): Transition<Action> | undefined =>
  [...new Set(["", ...configuration.flatMap(lineageOf)])]
    .toSorted((left, right) => lineageOf(right).length - lineageOf(left).length)
    .map((source) => nodeAt(chart, source).on?.[type])
    .find((transition) => transition !== undefined);

/** Takes `transition`: the configuration after it and the actions of leaving and entering. */
export const take = <Action>(
  chart: StateNode<Action>,
  configuration: Configuration,
  { target, actions = [] }: Transition<Action>,
): Outcome<Action> => {
  if (target === undefined) return { configuration, actions, invocations: [] };
  const left = parentOf(target);
  const into: Entering<Action> = {
    configuration: configuration.filter((leaf) => !lineageOf(leaf).slice(1).includes(left)),
    actions: [...actions],
    invocations: [],
  };
  enter(chart, target, into);
  return into;
};
