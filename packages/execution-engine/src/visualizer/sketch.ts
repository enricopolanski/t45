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
  const edges = new Map<
    string | undefined,
    { readonly region: string | undefined; line: string }[]
  >();
  const selfLoops = new Map<State, { line: string }>();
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
        state.definition.type !== "atomic"
          ? state.definition.states.map((child) => indexState(child, path))
          : [],
    };
  }

  const root = indexState(definition.state, []);
  const entry = paths.get(definition.initial);
  if (!entry) throw new Error("The actor's initial state must belong to its state tree.");

  const joins = new Set<State>();
  for (const { from: owner, onDone, to, tag, triggers, after } of definition.transitions ?? []) {
    // The whole parallel state joins once its regions finish.
    const from = onDone?.definition.type === "parallel" ? onDone : owner;
    if (from !== owner) joins.add(from);
    const sourcePath = paths.get(from);
    const targetPath = paths.get(to);
    if (!sourcePath || !targetPath) {
      throw new Error(`Transition for "${tag}" must connect states in the actor's tree.`);
    }

    const parentIndex = sourcePath
      .slice(0, -1)
      .findLastIndex(
        (ancestor, index) => index < targetPath.length - 1 && targetPath[index] === ancestor,
      );
    const parent = sourcePath[parentIndex];
    const delay = typeof after === "number" ? `${after} ms` : after;
    const event = delay === undefined ? tag : `${tag} after ${delay}`;
    const label = triggers ? `${event} / ${triggers.definition.id}` : event;
    const group = edges.get(parent) ?? [];
    // Mermaid overwrites earlier self-loops on the same node, including their labels.
    if (from === to) {
      const loop = selfLoops.get(from);
      if (loop) {
        loop.line += `, ${escapeLabel(label)}`;
        continue;
      }
    }
    const edge = {
      region: sourcePath[parentIndex + 1],
      line: `${sourcePath.at(-1)} --> ${targetPath.at(-1)} : ${escapeLabel(label)}`,
    };
    if (from === to) selfLoops.set(from, edge);
    group.push(edge);
    edges.set(parent, group);
  }

  const lines = ["stateDiagram-v2", `  [*] --> ${root.id}`];

  function renderState(node: StateNode, indent: string, entryPath?: readonly string[]) {
    const { id, state, children } = node;
    const { definition: stateDefinition } = state;
    lines.push(`${indent}state "${escapeLabel(stateDefinition.id)}" as ${id}`);
    if (definition.onDone?.includes(state)) lines.push(`${indent}${id} --> [*]`);
    if (stateDefinition.type === "atomic") return;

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
      if (stateDefinition.onDone.includes(child.state) && !joins.has(child.state))
        lines.push(`${childIndent}${child.id} --> [*]`);
    }
    for (const { line } of edges.get(id) ?? []) lines.push(childIndent + line);
    lines.push(`${indent}}`);
  }

  renderState(root, "  ", entry.length > 1 ? entry.slice(1) : undefined);
  for (const { line } of edges.get(undefined) ?? []) lines.push(`  ${line}`);
  return lines.join("\n");
}
