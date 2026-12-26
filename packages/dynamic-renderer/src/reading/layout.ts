import ELK, { type ElkExtendedEdge, type ElkLabel, type ElkNode } from "elkjs/lib/elk.bundled.js";

import { findCrossings } from "./crossings.ts";
import type { Card, Link, Picture, Row } from "./graph.ts";

export const HEADER = 34;
export const ROW = 24;
const LINE = 16;
const PADDING = 20;

export type Box = { x: number; y: number; width: number; height: number };
export type Placed = {
  readonly width: number;
  readonly height: number;
  readonly boxes: ReadonlyMap<string, Box>;
  readonly routes: ReadonlyMap<
    string,
    {
      readonly points: readonly { x: number; y: number }[];
      readonly label?: Box & { readonly text: string };
      readonly isShared?: boolean;
    }
  >;
};

const pen =
  typeof document === "undefined" ? undefined : document.createElement("canvas").getContext("2d")!;
const measure = (text: string, size: number, isBold = false) => {
  // Without a browser to ask, such as in a test, letters are about half as wide as they are high.
  if (!pen) return Math.ceil(text.length * size * 0.53) + 2;
  pen.font = `${isBold ? 650 : 400} ${size}px "Segoe UI", system-ui, sans-serif`;
  return Math.ceil(pen.measureText(text).width) + 2;
};

const rowWidth = ({ kind, text, note = "", depth }: Row) =>
  measure(text, 13, kind === "program") +
  (note ? measure(note, 12) + 34 : 0) +
  depth * 14 +
  (kind === "program" ? 46 : 28);

const ALSO_WIDTH = 230;
/** Room for the sign of who does the work, behind its name. */
const WORK_ICON = 20;
/** What a card says under the work it does, as long as nobody has said what happens when that fails. */
export const OPEN_FAILURE = "if it fails: not decided yet";
/** What a card says under its title: the words people gave its state, what it lacks, then who else leads to it. */
export const getHeadLines = (card: Card, width: number) => [
  ...wrap(card.description?.split(/\s+/) ?? [], width - 28),
  ...wrap(card.lacks ? `still needs ${card.lacks.join(", ")}`.split(" ") : [], width - 28),
  ...getAlsoLines(card, width),
];

/** Who else leads to a card, broken into lines between the names. */
function getAlsoLines({ alsoFrom }: Card, width: number) {
  const lines: string[] = [];
  for (const [index, name] of alsoFrom.entries()) {
    const part = `${index === 0 ? "also from " : ""}${name}${index === alsoFrom.length - 1 ? "" : ", "}`;
    const longer = `${lines.at(-1) ?? ""}${part}`;
    if (lines.length > 0 && measure(longer, 12) <= width - 28) lines[lines.length - 1] = longer;
    else lines.push(part);
  }
  return lines;
}

/** What happens once everything in a box is done stands at its foot, the rest at its head. */
export const footOf = ({ rows }: Card) => {
  const first = rows.findIndex(({ kind }) => kind === "join");
  return first < 0 ? 0 : rows.length - first;
};

export function headOf(card: Card, width: number) {
  const lines = getHeadLines(card, width).length;
  return HEADER + (lines ? lines * LINE + 4 : 0);
}

/** A diamond without a question is this wide and high. */
const DIAMOND = 28;

/** Words broken into lines no wider than `width`, unless a word is. */
function wrap(words: readonly string[], width: number) {
  const lines: string[] = [];
  for (const word of words) {
    const longer = `${lines.at(-1)} ${word}`;
    if (lines.length > 0 && measure(longer, 12) <= width) lines[lines.length - 1] = longer;
    else lines.push(word);
  }
  return lines;
}

/** A question in up to three lines about as wide as each other, the fewest that keep the diamond from getting flat. */
export function getQuestionLines(question: string) {
  if (question === "") return [];
  const words = question.split(" ");
  const count = Math.min(Math.ceil(measure(question, 12) / 110), 3);
  let width = measure(question, 12) / count;
  let lines = wrap(words, width);
  while (lines.length > count) lines = wrap(words, (width += 6));
  return lines;
}

export function sizeOf(card: Card) {
  if (card.kind === "decision") {
    const lines = getQuestionLines(card.title);
    if (lines.length === 0) return { width: DIAMOND, height: DIAMOND };
    // A rhombus twice as wide and high as the words just holds them: a little more keeps them off its edges.
    const width = Math.max(...lines.map((line) => measure(line, 12)));
    return { width: 2 * width + 24, height: 2 * lines.length * LINE + 20 };
  }
  if (card.kind === "name") return { width: measure(card.title, 12) + 16, height: 22 };
  const extras = [card.isStart && 56, card.isEnd && 44];
  const title =
    measure(card.title, 15, true) +
    (card.note ? measure(card.note, 12) + 20 : 0) +
    extras.reduce<number>((sum, extra) => sum + (extra || 0), 34);
  const names = card.alsoFrom.map((name) => measure(`also from ${name}, `, 12) + 28);
  const does = (card.does ?? []).map(({ title }) => measure(`do / ${title}`, 12) + WORK_ICON + 24);
  const width = Math.max(
    title,
    ...card.rows.map(rowWidth),
    ...names,
    ...does,
    card.isFailureOpen ? measure(OPEN_FAILURE, 12) + 24 : 0,
    card.alsoFrom.length > 1 || card.description !== undefined || card.lacks ? ALSO_WIDTH : 130,
  );
  const rows = card.rows.length - footOf(card);
  // The "do /" lines sit under the title, apart from it, as UML draws a state's compartment.
  const work = does.length ? (does.length + (card.isFailureOpen ? 1 : 0)) * LINE + 9 : 0;
  return { width, height: headOf(card, width) + work + (rows ? rows * ROW + 10 : 0) };
}

/** Measured from the top of a card that is `height` high. */
export const rowTop = (card: Card, index: number, height = sizeOf(card).height) => {
  const foot = footOf(card);
  const rows = card.rows.length - foot;
  return index >= rows
    ? height - (card.rows.length - index) * ROW - 6
    : sizeOf(card).height - (rows - index) * ROW - (card.kind === "decision" ? 4 : 6);
};

type Point = { x: number; y: number };
type Routes = Map<string, NonNullable<ReturnType<Placed["routes"]["get"]>>>;

export async function layout(picture: Picture): Promise<Placed> {
  return picture.messages === "arrows" ? layoutArrows(picture) : layoutInside(picture, null);
}

/** Arrows of a step to the same place are one line, but a message keeps its own, and so its shape. */
const keyOf = ({ from, to, tone }: Link) => `${from}>${to}${tone === "message" ? " message" : ""}`;
/** The words of the arrows that are one line, each on a line of its own. */
const wordsOf = (links: readonly Link[], link: Link) =>
  links
    .flatMap((other) => (keyOf(other) === keyOf(link) && other.label ? [other.label] : []))
    .join("\nor ");
const toLabels = (link: Link, text: string) =>
  text === ""
    ? []
    : [
        {
          id: `${link.id}#`,
          text,
          // A message's box has a notch to make room for, and a border.
          width:
            Math.max(...text.split("\n").map((line) => measure(line, 12))) +
            (link.tone === "message" ? 30 : 12),
          height: text.split("\n").length * 16 + (link.tone === "message" ? 8 : 2),
          layoutOptions: { "elk.edgeLabels.inline": "true" },
        },
      ];

const toLabelBox = ({ x = 0, y = 0, width = 0, height = 0, text = "" }: ElkLabel) => ({
  x,
  y,
  width,
  height,
  text,
});

const spacing = {
  "elk.algorithm": "layered",
  "elk.direction": "DOWN",
  "elk.padding": "[top=0,left=0,bottom=0,right=0]",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.separateConnectedComponents": "false",
  "elk.layered.spacing.nodeNodeBetweenLayers": "48",
  "elk.layered.spacing.edgeNodeBetweenLayers": "22",
  "elk.layered.spacing.edgeEdgeBetweenLayers": "14",
  "elk.spacing.nodeNode": "34",
  "elk.spacing.edgeNode": "18",
  "elk.spacing.edgeEdge": "28",
  "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
  "elk.layered.nodePlacement.favorStraightEdges": "true",
  "elk.layered.thoroughness": "40",
  "elk.edgeLabels.inline": "true",
};

/**
 * Ways to lay out arrows. The first keeps the order in which people drew them. The others were the
 * ones that helped most among many, for the engine's examples: more of them hardly find anything better.
 */
const attempts: readonly Readonly<Record<string, string>>[] = [
  { "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES" },
  { "elk.randomSeed": "2" },
  {
    "elk.layered.cycleBreaking.strategy": "DEPTH_FIRST",
    "elk.layered.thoroughness": "100",
  },
];

/** Lays out arrows so that they don't cross, or as little as any of the attempts manages. */
async function layoutArrows(picture: Picture): Promise<Placed> {
  const outer = new Set(picture.cards.map(({ parent }) => parent));
  let best: { readonly placed: Placed; readonly count: number } | undefined;
  for (const attempt of attempts) {
    const placed = await placeArrows(picture, attempt);
    const count = findCrossings(placed, outer).length;
    if (!best || count < best.count) best = { placed, count };
    if (count === 0) break;
  }
  return best!.placed;
}

/**
 * Lays out all boxes at once, also those inside others, so that an arrow into or out of a box is
 * taken into account on both sides of its border. Arrows leave and enter a box wherever they cross least.
 */
async function placeArrows(
  { cards, links }: Picture,
  attempt: Readonly<Record<string, string>>,
): Promise<Placed> {
  const last = new Map(links.map((link) => [keyOf(link), link]));
  const wires = [...last.values()];
  const toNode = (card: Card): ElkNode => {
    const size = sizeOf(card);
    const inside = cards.filter(({ parent }) => parent === card.id);
    const isDecision = card.kind === "decision";
    // Into a diamond at its top point, out of it at its bottom point.
    const top = isDecision && { x: size.width / 2, y: 0 };
    const bottom = isDecision && { x: size.width / 2, y: size.height };
    return {
      id: card.id,
      ...size,
      children: inside.map(toNode),
      ports: wires.flatMap(({ id, from, to }) => [
        ...(from === card.id ? [{ id: `${id}>`, ...bottom }] : []),
        ...(to === card.id ? [{ id: `${id}<`, ...top }] : []),
      ]),
      layoutOptions: {
        "elk.portConstraints": isDecision ? "FIXED_POS" : "FREE",
        ...(inside.length > 0 && {
          "elk.padding": `[top=${size.height + 24},left=${PADDING},bottom=${PADDING},right=${PADDING}]`,
          "elk.nodeSize.constraints": "MINIMUM_SIZE",
          "elk.nodeSize.minimum": `(${size.width},${size.height})`,
        }),
        ...(card.isStart &&
          card.parent === null && { "elk.layered.layering.layerConstraint": "FIRST" }),
      },
    };
  };
  const graph: ElkNode = await new ELK().layout({
    id: "root",
    layoutOptions: {
      ...spacing,
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.json.shapeCoords": "ROOT",
      "elk.json.edgeCoords": "ROOT",
      "elk.layered.cycleBreaking.strategy": "MODEL_ORDER",
      ...attempt,
    },
    children: cards.filter(({ parent }) => parent === null).map(toNode),
    edges: wires.map((link) => ({
      id: link.id,
      sources: [`${link.id}>`],
      targets: [`${link.id}<`],
      labels: toLabels(link, wordsOf(links, link)),
    })),
  });
  const boxes = new Map<string, Box>();
  const place = ({ children = [] }: ElkNode) => {
    for (const child of children) {
      const { id, x = 0, y = 0, width = 0, height = 0 } = child;
      boxes.set(id, { x, y, width, height });
      place(child);
    }
  };
  place(graph);
  const lines = new Map(
    (graph.edges ?? []).map(({ id, sections = [], labels = [] }) => {
      const points = sections.flatMap(({ startPoint, bendPoints = [], endPoint }) => [
        startPoint,
        ...bendPoints,
        endPoint,
      ]);
      return [id, { points, label: labels[0] }];
    }),
  );
  const routes: Routes = new Map();
  for (const link of links) {
    const wire = last.get(keyOf(link))!;
    const { points, label } = lines.get(wire.id)!;
    routes.set(link.id, { points, ...(wire === link && label && { label: toLabelBox(label) }) });
  }
  return { boxes, routes, width: graph.width ?? 0, height: graph.height ?? 0 };
}

const move = (at: Point, by: Point) => ({ x: at.x + by.x, y: at.y + by.y });

/** Lays out what is directly in a box, after what is in the boxes inside it. */
async function layoutInside(picture: Picture, parent: string | null) {
  const { cards: all, links } = picture;
  const cards = all.filter((card) => card.parent === parent);
  /** The card of this box that an end of a wire is, or is in. */
  const lift = (id: string): Card | undefined => {
    const card = all.find((card) => card.id === id)!;
    return card.parent === parent ? card : card.parent === null ? undefined : lift(card.parent);
  };
  const sizes = new Map<string, { width: number; height: number }>();
  const insides = new Map<string, { origin: Point; placed: Placed }>();
  for (const card of cards) {
    const size = sizeOf(card);
    sizes.set(card.id, size);
    if (!all.some(({ parent }) => parent === card.id)) continue;
    const placed = await layoutInside(picture, card.id);
    const foot = footOf(card) ? footOf(card) * ROW + 10 : 0;
    insides.set(card.id, { origin: { x: PADDING, y: size.height + 12 }, placed });
    sizes.set(card.id, {
      width: Math.max(size.width, placed.width + 2 * PADDING),
      height: size.height + 12 + placed.height + PADDING + foot,
    });
  }
  /** Where a card is, and how big, measured from the card of this box it belongs to. */
  const frameOf = (id: string) => {
    const inside = insides.get(lift(id)!.id);
    const box = inside?.placed.boxes.get(id);
    const { width, height } = box ?? sizes.get(id)!;
    return { width, height, origin: box ? move(inside!.origin, box) : { x: 0, y: 0 } };
  };
  /** Where a wire leaves or enters, measured from the card of this box it belongs to. */
  const pinOf = (id: string, row?: string): Point => {
    const { width, height, origin } = frameOf(id);
    const card = all.find((card) => card.id === id)!;
    // Into a diamond at its top point, out of it at its bottom point.
    if (card.kind === "decision")
      return move(origin, { x: width / 2, y: row === undefined ? 0 : height });
    if (card.kind === "name") return move(origin, { x: width / 2, y: 0 });
    if (row === undefined)
      return move(origin, {
        x: insides.has(id) ? 40 : width - 40,
        y: 0,
      });
    const index = card.rows.findIndex(({ id }) => id === row);
    return move(origin, { x: width, y: rowTop(card, index, height) + ROW / 2 });
  };

  const own = links.flatMap((link) => {
    const [from, to] = [lift(link.from), lift(link.to)];
    // A step's arrow back to itself is laid out with the step, not with the box around it.
    const isOwn = from !== to || link.from === from?.id;
    return from && to && isOwn ? [{ ...link, source: from, target: to }] : [];
  });
  // Rows of a card that lead to the same place share the line of the last one.
  const last = new Map(own.map((link) => [keyOf(link), link]));
  const wires = [...last.values()];
  const isTree = new Set(wires.map(({ target }) => target)).size === wires.length;
  const isRow = (link: Link) =>
    all.find(({ id }) => id === link.from)!.rows.some(({ id }) => id === link.row);
  const toNode = (card: Card): ElkNode => {
    const { width, height } = sizes.get(card.id)!;
    return {
      id: card.id,
      width,
      height,
      ports: wires.flatMap((link) => [
        ...(link.source === card
          ? [
              pinOf(link.from, link.row).y < height
                ? {
                    id: `${link.id}>`,
                    x: width,
                    y: pinOf(link.from, link.row).y,
                    layoutOptions: { "elk.port.side": "EAST" },
                  }
                : {
                    id: `${link.id}>`,
                    x: pinOf(link.from, link.row).x,
                    y: height,
                    layoutOptions: { "elk.port.side": "SOUTH" },
                  },
            ]
          : []),
        ...(link.target === card
          ? [
              {
                id: `${link.id}<`,
                x: pinOf(link.to).x,
                y: 0,
                layoutOptions: { "elk.port.side": "NORTH" },
              },
            ]
          : []),
      ]),
      layoutOptions: {
        "elk.portConstraints": "FIXED_POS",
        ...(card.isStart && { "elk.layered.layering.layerConstraint": "FIRST" }),
        // An end that rows only name has no arrow to place it, so it stands with the last ones.
        ...(card.isEnd &&
          !wires.some(({ target }) => target === card) && {
            "elk.layered.layering.layerConstraint": "LAST",
          }),
      },
    };
  };
  const graph: ElkNode = await new ELK().layout({
    id: "root",
    layoutOptions: {
      ...spacing,
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      ...(isTree && { "elk.layered.crossingMinimization.forceNodeModelOrder": "true" }),
      "elk.layered.cycleBreaking.strategy": "MODEL_ORDER",
    },
    children: (isTree ? orderTree(cards, wires) : cards).map(toNode),
    edges: wires.map((link): ElkExtendedEdge => ({
      id: link.id,
      sources: [`${link.id}>`],
      targets: [`${link.id}<`],
      labels: toLabels(link, wordsOf(own, link)),
    })),
  });

  const boxes = new Map<string, Box>();
  const routes: Routes = new Map();
  for (const { id, x = 0, y = 0, width = 0, height = 0 } of graph.children ?? []) {
    boxes.set(id, { x, y, width, height });
    const { origin, placed } = insides.get(id) ?? {};
    if (!origin || !placed) continue;
    const by = move(origin, { x, y });
    for (const [id, box] of placed.boxes) boxes.set(id, { ...box, ...move(box, by) });
    for (const [id, route] of placed.routes)
      routes.set(id, {
        ...route,
        points: route.points.map((point) => move(point, by)),
        ...(route.label && { label: { ...route.label, ...move(route.label, by) } }),
      });
  }
  for (const link of own) {
    const edge = graph.edges?.find(({ id }) => id === last.get(keyOf(link))!.id) as ElkExtendedEdge;
    const points = (edge.sections ?? []).flatMap(({ startPoint, bendPoints = [], endPoint }) => [
      startPoint,
      ...bendPoints,
      endPoint,
    ]);
    const pin = move(boxes.get(link.source.id)!, pinOf(link.from, link.row));
    // A row joins the line of the last row to the same place; an arrow is that line, its words on the last.
    const isShared = edge.id !== link.id && isRow(link);
    const corner = points[1]!;
    const [label] = edge.id === link.id ? (edge.labels ?? []) : [];
    routes.set(link.id, {
      isShared,
      points: isShared
        ? [pin, { x: corner.x, y: pin.y }, { x: corner.x, y: points[0]!.y + 8 }]
        : [pin, ...points.slice(1, -1), move(boxes.get(link.target.id)!, pinOf(link.to))],
      ...(label && { label: toLabelBox(label) }),
    });
  }
  return { boxes, routes, width: graph.width ?? 0, height: graph.height ?? 0 };
}

/** Going down a tree, the line of a card's first row runs on the outside, so its card belongs furthest to the right. */
function orderTree(
  cards: readonly Card[],
  wires: readonly (Link & { source: Card; target: Card })[],
) {
  const ordered = new Set<Card>();
  const visit = (card: Card) => {
    if (ordered.has(card)) return;
    ordered.add(card);
    // The lines out of a diamond part from one point: the first goes furthest to the left.
    const own = wires.filter(({ source }) => source === card);
    // So do the arrows out of the foot of a step, and its first arrow goes furthest to the left.
    const isFoot = card.kind === "decision" || !card.rows.some(({ hasPin }) => hasPin);
    for (const { target } of isFoot ? own : own.toReversed()) visit(target);
  };
  cards.forEach(visit);
  return [...ordered];
}
