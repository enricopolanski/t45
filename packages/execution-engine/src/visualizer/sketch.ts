import type { State, TransitionEdge } from "../core.ts";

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
    readonly onDone?: readonly State[];
    readonly transitions?: readonly TransitionEdge[] | undefined;
  };
}): string {
  const paths = new Map<State, readonly string[]>();
  const edges = new Map<string | undefined, string[]>();
  let nextId = 0;

  function indexState(state: State, parentPath: readonly string[]): StateNode {
    const id = `s${nextId++}`;
    const path = [...parentPath, id];
    // Transitions identify states by class. Use the same first occurrence as the adapter.
    if (!paths.has(state)) paths.set(state, path);

    return {
      id,
      state,
      children:
        state.definition.type === "compound"
          ? state.definition.states.map((child) => indexState(child, path))
          : [],
    };
  }

  const root = indexState(definition.state, []);
  const entry = paths.get(definition.initial);
  if (!entry) throw new Error("The actor's initial state must belong to its state tree.");

  for (const { from, to, tag, triggers, after } of definition.transitions ?? []) {
    const sourcePath = paths.get(from);
    const targetPath = paths.get(to);
    if (!sourcePath || !targetPath) {
      throw new Error(`Transition for "${tag}" must connect states in the actor's tree.`);
    }

    const parent = sourcePath
      .slice(0, -1)
      .findLast(
        (ancestor, index) => index < targetPath.length - 1 && targetPath[index] === ancestor,
      );
    const delay = typeof after === "number" ? `${after} ms` : after;
    const event = delay === undefined ? tag : `${tag} after ${delay}`;
    const label = triggers ? `${event} / ${triggers.definition.id}` : event;
    const edge = `${sourcePath.at(-1)} --> ${targetPath.at(-1)} : ${escapeLabel(label)}`;
    const group = edges.get(parent);
    if (group) group.push(edge);
    else edges.set(parent, [edge]);
  }

  const lines = ["stateDiagram-v2", `  [*] --> ${root.id}`];

  function renderState(node: StateNode, indent: string, entryPath?: readonly string[]) {
    const { id, state, children } = node;
    const { definition: stateDefinition } = state;
    lines.push(`${indent}state "${escapeLabel(stateDefinition.id)}" as ${id}`);
    if (definition.onDone?.includes(state)) lines.push(`${indent}${id} --> [*]`);
    if (stateDefinition.type === "atomic") return;

    const path = entryPath ?? findPath(node, stateDefinition.initial)?.slice(1);
    const [initial, ...descendants] = path ?? [];
    if (initial === undefined) throw new Error("The initial state must be a descendant.");

    const childIndent = indent + "  ";
    lines.push(`${indent}state ${id} {`, `${childIndent}[*] --> ${initial}`);
    for (const child of children) {
      const childEntry = child.id === initial && descendants.length > 0 ? descendants : undefined;
      renderState(child, childIndent, childEntry);
      if (stateDefinition.onDone.includes(child.state))
        lines.push(`${childIndent}${child.id} --> [*]`);
    }
    for (const edge of edges.get(id) ?? []) lines.push(childIndent + edge);
    lines.push(`${indent}}`);
  }

  renderState(root, "  ", entry.length > 1 ? entry.slice(1) : undefined);
  for (const edge of edges.get(undefined) ?? []) lines.push(`  ${edge}`);
  return lines.join("\n");
}
