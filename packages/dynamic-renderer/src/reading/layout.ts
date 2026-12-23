import ELK, { type ElkExtendedEdge, type ElkNode } from "elkjs/lib/elk.bundled.js";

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

const pen = document.createElement("canvas").getContext("2d")!;
const measure = (text: string, size: number, isBold = false) => {
  pen.font = `${isBold ? 650 : 400} ${size}px "Segoe UI", system-ui, sans-serif`;
  return Math.ceil(pen.measureText(text).width) + 2;
};

const rowWidth = ({ kind, text, note = "", depth }: Row) =>
  measure(text, 13, kind === "program") +
  (note ? measure(note, 12) + 34 : 0) +
  depth * 14 +
  (kind === "program" ? 46 : 28);

const ALSO_WIDTH = 230;
/** What a card says under its title: the words people gave its state, what it has and lacks, then who else leads to it. */
export const getHeadLines = (card: Card, width: number) => [
  ...wrap(card.description?.split(/\s+/) ?? [], width - 28),
  ...wrap(card.has ? `has ${card.has.join(", ")}`.split(" ") : [], width - 28),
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
  const does = (card.does ?? []).map((name) => measure(`do / ${name}`, 12) + 24);
  const width = Math.max(
    title,
    ...card.rows.map(rowWidth),
    ...names,
    ...does,
    card.alsoFrom.length > 1 || card.description !== undefined || card.has || card.lacks
      ? ALSO_WIDTH
      : 130,
  );
  const rows = card.rows.length - footOf(card);
  // The "do /" lines sit under the title, apart from it, as UML draws a state's compartment.
  const work = does.length ? does.length * LINE + 9 : 0;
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
  return layoutInside(picture, null);
}

const move = (at: Point, by: Point) => ({ x: at.x + by.x, y: at.y + by.y });

/** Lays out what is directly in a box, after what is in the boxes inside it. */
async function layoutInside(picture: Picture, parent: string | null) {
  const { cards: all, links, messages } = picture;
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
    // An arrow from below comes into a step at the middle of its head.
    if (row === undefined)
      return move(origin, {
        x: insides.has(id) ? 40 : messages === "arrows" ? width / 2 : width - 40,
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
  // Rows of a card that lead to the same place share the line of the last one. A message keeps an
  // arrow of its own apart from time passing or work ending, so it keeps its shape.
  const keyOf = ({ from, to, tone }: Link) =>
    `${from}>${to}${tone === "message" ? " message" : ""}`;
  const last = new Map(own.map((link) => [keyOf(link), link]));
  const wires = [...last.values()];
  const isTree = new Set(wires.map(({ target }) => target)).size === wires.length;
  /** Arrows of a step to the same place are one, with the words of each on a line. */
  const wordsOf = (link: Link) =>
    own
      .flatMap((other) => (keyOf(other) === keyOf(link) && other.label ? [other.label] : []))
      .join("\nor ");
  const isRow = (link: Link) =>
    all.find(({ id }) => id === link.from)!.rows.some(({ id }) => id === link.row);
  /**
   * Where a wire leaves: a row at its pin, a diamond at its foot. An arrow leaves a step at its foot,
   * apart from the others, or at its side when it leaves the box the step is in.
   */
  const exitOf = (link: Link): Point => {
    const card = all.find(({ id }) => id === link.from)!;
    if (card.kind === "decision" || isRow(link)) return pinOf(link.from, link.row);
    const { width, height, origin } = frameOf(link.from);
    if (lift(link.from) !== card) return move(origin, { x: width, y: HEADER / 2 });
    const exits = wires.filter(({ from }) => from === card.id);
    const index = exits.findIndex((other) => keyOf(other) === keyOf(link));
    return { x: (width * (index + 1)) / (exits.length + 1), y: height };
  };
  /** Where a wire enters: arrows into a step come in at its head, apart from one another. */
  const entryOf = (link: Link): Point => {
    const card = all.find(({ id }) => id === link.to)!;
    if (messages !== "arrows" || card.kind !== "state" || lift(link.to) !== card)
      return pinOf(link.to);
    const entries = wires.filter(({ to }) => to === card.id);
    const index = entries.findIndex((other) => keyOf(other) === keyOf(link));
    return { x: (sizes.get(card.id)!.width * (index + 1)) / (entries.length + 1), y: 0 };
  };

  const toNode = (card: Card): ElkNode => {
    const { width, height } = sizes.get(card.id)!;
    return {
      id: card.id,
      width,
      height,
      ports: wires.flatMap((link) => [
        ...(link.source === card
          ? [
              exitOf(link).y < height
                ? {
                    id: `${link.id}>`,
                    x: width,
                    y: exitOf(link).y,
                    layoutOptions: { "elk.port.side": "EAST" },
                  }
                : {
                    id: `${link.id}>`,
                    x: exitOf(link).x,
                    y: height,
                    layoutOptions: { "elk.port.side": "SOUTH" },
                  },
            ]
          : []),
        ...(link.target === card
          ? [
              {
                id: `${link.id}<`,
                x: entryOf(link).x,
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
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      ...(isTree && { "elk.layered.crossingMinimization.forceNodeModelOrder": "true" }),
      "elk.layered.cycleBreaking.strategy": "MODEL_ORDER",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.nodePlacement.favorStraightEdges": "true",
      "elk.layered.thoroughness": "40",
      "elk.edgeLabels.inline": "true",
    },
    children: (isTree ? orderTree(cards, wires) : cards).map(toNode),
    edges: wires.map((link): ElkExtendedEdge => ({
      id: link.id,
      sources: [`${link.id}>`],
      targets: [`${link.id}<`],
      ...(wordsOf(link) && {
        labels: [
          {
            id: `${link.id}#`,
            text: wordsOf(link),
            // A message's box has a notch to make room for, and a border.
            width:
              Math.max(
                ...wordsOf(link)
                  .split("\n")
                  .map((line) => measure(line, 12)),
              ) + (link.tone === "message" ? 30 : 12),
            height: wordsOf(link).split("\n").length * 16 + (link.tone === "message" ? 8 : 2),
            layoutOptions: { "elk.edgeLabels.inline": "true" },
          },
        ],
      }),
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
    const pin = move(boxes.get(link.source.id)!, exitOf(link));
    // A row joins the line of the last row to the same place; an arrow is that line, its words on the last.
    const isShared = edge.id !== link.id && isRow(link);
    const corner = points[1]!;
    const [label] = edge.id === link.id ? (edge.labels ?? []) : [];
    routes.set(link.id, {
      isShared,
      points: isShared
        ? [pin, { x: corner.x, y: pin.y }, { x: corner.x, y: points[0]!.y + 8 }]
        : [pin, ...points.slice(1, -1), move(boxes.get(link.target.id)!, entryOf(link))],
      ...(label && {
        label: {
          x: label.x ?? 0,
          y: label.y ?? 0,
          width: label.width ?? 0,
          height: label.height ?? 0,
          text: label.text ?? "",
        },
      }),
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
