import { reaches, type State, type TransitionEdge } from "../core.ts";
import { type Decision, decide } from "./decision.ts";

type StateNode = {
  readonly id: string;
  readonly state: State;
  readonly children: readonly StateNode[];
};

function escapeLabel(label: string): string {
  return label
    .replace(/[\r\n]/g, " ")
    .replace(/[&#"%:;<>\\{}`]/g, (character) => `#${character.charCodeAt(0)};`);
}

function findPath(node: StateNode, target: State): readonly string[] | undefined {
  if (node.state === target) return [node.id];

  for (const child of node.children) {
    const path = findPath(child, target);
    if (path) return [node.id, ...path];
  }
}

export function toMermaid({
  definition,
}: {
  readonly definition: {
    readonly state: State;
    readonly initial: State;
    readonly transitions?: readonly TransitionEdge[] | undefined;
  };
}): string {
  const paths = new Map<State, readonly string[]>();
  const edges = new Map<
    string | undefined,
    { readonly region: string | undefined; line: string }[]
  >();
  const selfLoops = new Map<State, { line: string }>();
  let nextId = 0;

  const parallels = new Set<string>();
  function indexState(state: State, parentPath: readonly string[]): StateNode {
    const id = `s${nextId++}`;
    const path = [...parentPath, id];
    // Transitions identify states by class. Use the same first occurrence as the adapter.
    if (!paths.has(state)) paths.set(state, path);
    if (state.definition.type === "parallel") parallels.add(id);

    return {
      id,
      state,
      children:
        state.definition.type !== "atomic"
          ? state.definition.states.map((child) => indexState(child, path))
          : [],
    };
  }

  const root = indexState(definition.state, []);
  const entry = paths.get(definition.initial);
  if (!entry) throw new Error("The actor's initial state must belong to its state tree.");

  /** The block a line from the source state to these targets is written in, and its region. */
  /** The block a line between two states is written in, and the region there that holds it. */
  function findScope(sourcePath: readonly string[], targetPath: readonly string[]) {
    const parentIndex = sourcePath
      .slice(0, -1)
      .findLastIndex(
        (ancestor, index) => index < targetPath.length - 1 && targetPath[index] === ancestor,
      );
    return { parent: sourcePath[parentIndex], region: sourcePath[parentIndex + 1] };
  }
  const addLines = (scope: ReturnType<typeof findScope>, lines: readonly string[]) =>
    edges.set(scope.parent, [
      ...(edges.get(scope.parent) ?? []),
      ...lines.map((line) => ({ region: scope.region, line })),
    ]);
  const pathOf = (state: State, tag: string) => {
    const path = paths.get(state);
    if (!path) throw new Error(`Transition for "${tag}" must connect states in the actor's tree.`);
    return path;
  };
  let nextChoice = 0;

  // The lines that leave a state on the same message, together: a decision when they go to different places.
  const groups = Map.groupBy(
    definition.transitions ?? [],
    ({ from, tag, all }) =>
      `${pathOf(from, tag).join("/")}|${tag}|${all?.map((state) => pathOf(state, tag).join("/")).join()}`,
  );
  for (const group of groups.values()) {
    const { from, all, tag, after } = group[0]!;
    const sourcePath = pathOf(from, tag);
    const delay = typeof after === "number" ? `${after} ms` : after;
    const regions = from.definition.type === "parallel" ? from.definition.states : [];
    const joined = all?.map((state) => {
      const path = paths.get(state);
      const region = regions.find((one) => path?.includes(paths.get(one)?.at(-1) ?? ""));
      return `${region?.definition.id} ${state.definition.id}`;
    });
    const event = [tag, delay && `after ${delay}`, joined && `[${joined.join(", ")}]`]
      .filter((part) => part !== undefined)
      .join(" ");
    const withProgram = (label: string, { triggers }: TransitionEdge) =>
      triggers ? `${label} / ${triggers.definition.id}` : label;

    if (new Set(group.map(({ to }) => to)).size > 1) {
      // A diamond stands in the box of the state the line leaves; each line is written in the box of
      // its two ends, as Mermaid draws a state in the outermost box that mentions it.
      // In a parallel state, that is the region the line leaves.
      const isRegion = parallels.has(sourcePath.at(-2) ?? "");
      const homeOf = (choice: string) => [
        ...sourcePath.slice(0, isRegion ? undefined : -1),
        choice,
      ];
      const declare = (choice: string, lines: readonly string[] = []) =>
        addLines(findScope(sourcePath, homeOf(choice)), [`state ${choice} <<choice>>`, ...lines]);
      // Mermaid draws no words on a diamond, so its question goes on the line that leads into it.
      const ask = (label: string, question?: string) =>
        [label, question].filter(Boolean).join(" \u2014 ");
      /** A line for each answer out of a diamond, with its words. */
      const draw = ({ exits }: Decision<State>, choice: string) => {
        const next = exits.map((exit) => ({ ...exit, choice: exit.next && `c${nextChoice++}` }));
        for (const { answers, to, next: after, choice: following } of next) {
          if (following) declare(following);
          const edge = group.find((edge) => edge.to === to);
          const said = ask(answers.join(" or "), after?.question);
          const label = edge ? withProgram(said, edge) : said;
          const endPath = to ? pathOf(to, tag) : homeOf(following!);
          const line = `${choice} --> ${endPath.at(-1)}${label ? ` : ${escapeLabel(label)}` : ""}`;
          addLines(findScope(homeOf(choice), endPath), [line]);
        }
        for (const { next: after, choice: following } of next) if (after) draw(after, following!);
      };
      const first = `c${nextChoice++}`;
      const decision = decide(
        group.flatMap(({ to, description = [[]] }) => description.map((path) => ({ path, to }))),
      );
      declare(first, [
        `${sourcePath.at(-1)} --> ${first} : ${escapeLabel(ask(event, decision.question))}`,
      ]);
      draw(decision, first);
      continue;
    }

    for (const edge of group) {
      const { to, description } = edge;
      const targetPath = pathOf(to, tag);
      // Why this target, in words: each way with its questions and answers in order.
      const reasons = description
        ?.map((path) => path.map(({ question, answer }) => `${question} ${answer}`).join(", "))
        .join(" or ");
      const label = withProgram(reasons === undefined ? event : `${event} (${reasons})`, edge);
      const scope = findScope(sourcePath, targetPath);
      // Mermaid overwrites earlier self-loops on the same node, including their labels.
      if (from === to) {
        const loop = selfLoops.get(from);
        if (loop) {
          loop.line += `, ${escapeLabel(label)}`;
          continue;
        }
      }
      const line = {
        region: scope.region,
        line: `${sourcePath.at(-1)} --> ${targetPath.at(-1)} : ${escapeLabel(label)}`,
      };
      if (from === to) selfLoops.set(from, line);
      edges.set(scope.parent, [...(edges.get(scope.parent) ?? []), line]);
    }
  }

  const lines = ["stateDiagram-v2", `  [*] --> ${root.id}`];

  function renderState(node: StateNode, indent: string, entryPath?: readonly string[]) {
    const { id, state, children } = node;
    const { definition: stateDefinition } = state;
    lines.push(`${indent}state "${escapeLabel(stateDefinition.id)}" as ${id}`);
    if (stateDefinition.type === "atomic") {
      // Nothing can happen anymore in a state that has no transitions.
      if (!definition.transitions?.some(({ from }) => reaches(from, state)))
        lines.push(`${indent}${id} --> [*]`);
      return;
    }

    const childIndent = indent + "  ";
    lines.push(`${indent}state ${id} {`);
    if (stateDefinition.type === "parallel") {
      for (const [index, child] of children.entries()) {
        if (index > 0) lines.push(`${childIndent}--`);
        renderState(child, childIndent);
        for (const { region, line } of edges.get(id) ?? []) {
          if (region === child.id) lines.push(childIndent + line);
        }
      }
      lines.push(`${indent}}`);
      return;
    }

    const path = entryPath ?? findPath(node, stateDefinition.initial)?.slice(1);
    const [initial, ...descendants] = path ?? [];
    if (initial === undefined) throw new Error("The initial state must be a descendant.");

    lines.push(`${childIndent}[*] --> ${initial}`);
    for (const child of children) {
      const childEntry = child.id === initial && descendants.length > 0 ? descendants : undefined;
      renderState(child, childIndent, childEntry);
    }
    for (const { line } of edges.get(id) ?? []) lines.push(childIndent + line);
    lines.push(`${indent}}`);
  }

  renderState(root, "  ", entry.length > 1 ? entry.slice(1) : undefined);
  for (const { line } of edges.get(undefined) ?? []) lines.push(`  ${line}`);
  return lines.join("\n");
}
