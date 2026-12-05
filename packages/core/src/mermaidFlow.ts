import type { StepFlow } from "@t45/contracts/models/StepFlow";

type FlowDraft = typeof StepFlow.Encoded;
type FlowNode = FlowDraft["nodes"][number];
type FlowEdge = FlowDraft["edges"][number];

type Shape = "stadium" | "box" | "decision";

const CLOSERS = { "([": "])", "[": "]", "{": "}", "(": ")" } as const;
/** Solid, thick and dotted arrows, each bare, with `|text|` after it, or with text inside it. */
const ARROW =
  /^\s*(?:(?:-->|==>|-\.->)\|([^|]*)\||-->|==>|-\.->|--\s*(.*?)\s*-->|==\s*(.*?)\s*==>|-\.\s*(.*?)\s*\.->)\s*/u;
/** Lines that style or group nodes, which a flow has no use for. */
const IGNORED = /^(?:flowchart|graph|classDef|style|linkStyle|click|subgraph|direction|end$)\b/u;
const AMPERSAND = /^\s*&\s*/u;
/** The longest id a flow keeps, as `StringId` allows. */
const MAX_ID_LENGTH = 50;

const cleanText = (text: string) =>
  text
    .replace(/^"|"$/gu, "")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/[ \t]+/gu, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();

/** A short, stable hash of the text, for ids too long to keep whole. */
const hashText = (text: string) => {
  let hash = 0x811c9dc5;
  for (const char of text) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return hash.toString(36);
};

/** Reads a node at the start of `text`: its id and, when declared there, its shape and text. */
const readNode = (text: string) => {
  // An id's hyphens join words; two in a row start an arrow.
  const id = /^\s*(\w+(?:-\w+)*)/u.exec(text);
  if (id === null) return null;
  let rest = text.slice(id[0].length);
  const opener = (["([", "[", "{", "("] as const).find((open) => rest.startsWith(open));
  if (opener === undefined) return { id: id[1]!, rest };
  rest = rest.slice(opener.length);
  const closer = CLOSERS[opener];
  // Quoted text may hold the closer; unquoted text ends at it.
  const end = rest.startsWith('"') ? rest.indexOf(`"${closer}`, 1) + 1 : rest.indexOf(closer);
  if (end <= 0) return null;
  const shape: Shape = opener === "([" ? "stadium" : opener === "{" ? "decision" : "box";
  return {
    id: id[1]!,
    shape,
    text: cleanText(rest.slice(0, end)),
    rest: rest.slice(end + closer.length),
  };
};

type ReadNode = NonNullable<ReturnType<typeof readNode>>;

/** Reads `A`, or `A & B & …`, at the start of `text`; null when no node starts it. */
const readNodes = (text: string) => {
  const first = readNode(text);
  if (first === null) return null;
  const nodes: Array<ReadNode> = [first];
  let rest = first.rest;
  for (let joiner = AMPERSAND.exec(rest); joiner !== null; joiner = AMPERSAND.exec(rest)) {
    const next = readNode(rest.slice(joiner[0].length));
    if (next === null) break;
    nodes.push(next);
    rest = next.rest;
  }
  return { nodes, rest };
};

/**
 * A step flow from a Mermaid flowchart: `{}` nodes are decisions, other nodes boxes; a stadium
 * `([ ])` is the start when nothing leads to it, a stop when its class is `stop`, and otherwise
 * the end. Dotted arrows are resume arrows. Ids get `idPrefix` so they're long enough to keep, and
 * a hash in place of their end when too long. `unread` holds the lines it couldn't read whole.
 */
export const readMermaidFlow = (
  source: string,
  idPrefix = "flow-",
): { readonly flow: FlowDraft; readonly unread: ReadonlyArray<string> } => {
  const declared = new Map<string, { shape: Shape; text: string }>();
  const order: Array<string> = [];
  const classes = new Map<string, Set<string>>();
  const edges: Array<{ from: string; to: string; label: string; isResume: boolean }> = [];
  const unread: Array<string> = [];
  const note = (node: { id: string; shape?: Shape; text?: string }) => {
    if (!order.includes(node.id)) order.push(node.id);
    if (node.shape !== undefined && node.text !== undefined)
      declared.set(node.id, { shape: node.shape, text: node.text });
  };
  for (const raw of source.split("\n")) {
    const line = raw.trim().replace(/;$/u, "");
    if (line === "" || line.startsWith("%%") || IGNORED.test(line)) continue;
    const assignment = /^class\s+([\w,-]+)\s+([\w-]+)/u.exec(line);
    if (assignment !== null) {
      for (const id of assignment[1]!.split(","))
        classes.set(id, new Set([...(classes.get(id) ?? []), assignment[2]!]));
      continue;
    }
    // A line counts only when read whole; otherwise it's left out and reported.
    let from = readNodes(line);
    if (from === null) {
      unread.push(line);
      continue;
    }
    const lineNodes = [...from.nodes];
    const lineEdges: typeof edges = [];
    for (let arrow = ARROW.exec(from.rest); arrow !== null; arrow = ARROW.exec(from.rest)) {
      const to = readNodes(from.rest.slice(arrow[0].length));
      if (to === null) break;
      lineNodes.push(...to.nodes);
      const isResume = arrow[0].includes("-.");
      const label = cleanText(arrow[1] ?? arrow[2] ?? arrow[3] ?? arrow[4] ?? "");
      for (const source of from.nodes)
        for (const target of to.nodes)
          lineEdges.push({ from: source.id, to: target.id, label, isResume });
      from = to;
    }
    if (from.rest.trim() !== "") {
      unread.push(line);
      continue;
    }
    lineNodes.forEach(note);
    edges.push(...lineEdges);
  }
  const makeId = (id: string) => {
    const whole = `${idPrefix}${id}`;
    if (whole.length <= MAX_ID_LENGTH) return whole;
    const hash = hashText(id);
    return `${whole.slice(0, MAX_ID_LENGTH - hash.length - 1)}-${hash}`;
  };
  const hasPathIn = (id: string) => edges.some(({ to, isResume }) => to === id && !isResume);
  const nodes = order.map((id): FlowNode => {
    const { shape, text } = declared.get(id) ?? { shape: "box" as const, text: id };
    const nodeId = makeId(id);
    const title = text === "" ? id : text.slice(0, 200);
    const nodeClasses = classes.get(id) ?? new Set();
    if (nodeClasses.has("stop")) return { _tag: "stop", id: nodeId, title };
    if (shape === "decision") return { _tag: "decision", id: nodeId, question: title };
    if (shape === "stadium")
      return hasPathIn(id)
        ? { _tag: "end", id: nodeId, title }
        : { _tag: "start", id: nodeId, title };
    return { _tag: "box", id: nodeId, title, outputs: [] };
  });
  const edgeIds = new Map<string, number>();
  return {
    flow: {
      nodes,
      edges: edges.map(({ from, to, label, isResume }): FlowEdge => {
        const base = `${from}-${to}`;
        const count = (edgeIds.get(base) ?? 0) + 1;
        edgeIds.set(base, count);
        return {
          id: makeId(count === 1 ? base : `${base}-${count}`),
          from: makeId(from),
          to: makeId(to),
          ...(label === "" ? {} : { label: label.slice(0, 200) }),
          ...(isResume ? { isResume } : {}),
        };
      }),
    },
    unread,
  };
};
