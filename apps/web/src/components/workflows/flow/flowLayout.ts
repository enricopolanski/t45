import dagre from "@dagrejs/dagre";

import type { FlowDraft } from "./flowDraft";

export interface Size {
  readonly width: number;
  readonly height: number;
}
export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Room an arrow's label takes at the canvas's text size, so the layout leaves it free. */
const getLabelSize = (edge: FlowDraft["edges"][number]): Size => {
  if (edge.label === undefined) return { width: 0, height: 0 };
  const lines = Math.ceil(edge.label.length / LABEL_LINE_LENGTH);
  return {
    width: Math.min(edge.label.length, LABEL_LINE_LENGTH) * 7 + 20,
    height: lines * 16 + 8,
  };
};
/** How many characters an arrow's label holds on a line. */
const LABEL_LINE_LENGTH = 26;
/** Room between the chart and the first lane resume arrows run in, and between lanes. */
const GUTTER = 36;
const LANE = 14;
const MARGIN = 24;

/** The route through the points in straight runs: down, across halfway, and down again. */
const makeOrthogonal = (points: ReadonlyArray<Point>) =>
  points.flatMap((point, index): ReadonlyArray<Point> => {
    const previous = points[index - 1];
    if (previous === undefined || Math.abs(previous.x - point.x) < 1) return [point];
    const middle = (previous.y + point.y) / 2;
    return [{ x: previous.x, y: middle }, { x: point.x, y: middle }, point];
  });

/**
 * Where each node goes, top-left, and the route of each arrow with its label's centre, top to
 * bottom. Arrows leave a node's bottom and enter the next one's top in straight runs; resume
 * arrows stay out of the layout and run back up a lane beside the chart, on the side they leave.
 */
export function layoutFlow(flow: FlowDraft, sizes: ReadonlyMap<string, Size>) {
  const resumes = flow.edges.filter(({ isResume }) => isResume === true);
  const margin = MARGIN + (resumes.length === 0 ? 0 : GUTTER + resumes.length * LANE);
  const graph = new dagre.graphlib.Graph({ multigraph: true });
  graph.setGraph({
    rankdir: "TB",
    nodesep: 48,
    ranksep: 56,
    edgesep: 24,
    marginx: margin,
    marginy: MARGIN,
  });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of flow.nodes) graph.setNode(node.id, { ...sizes.get(node.id)! });
  for (const edge of flow.edges)
    if (edge.isResume !== true)
      graph.setEdge(edge.from, edge.to, { ...getLabelSize(edge), labelpos: "c" }, edge.id);
  dagre.layout(graph);
  const box = (id: string) => graph.node(id);
  const nodes = new Map(
    flow.nodes.map(({ id }) => {
      const { x, y, width, height } = box(id);
      return [id, { x: x - width / 2, y: y - height / 2 }] as const;
    }),
  );
  const { width = 0, height = 0 } = graph.graph();
  const boxes = flow.nodes.map(({ id }) => box(id));
  const left = Math.min(...boxes.map(({ x, width }) => x - width / 2));
  const right = Math.max(...boxes.map(({ x, width }) => x + width / 2));
  let lanes = { left: 0, right: 0 };
  const edges = new Map(
    flow.edges.map((edge) => {
      const from = box(edge.from);
      const to = box(edge.to);
      if (edge.isResume === true) {
        const isLeft = from.x < (left + right) / 2;
        const side = isLeft ? -1 : 1;
        const lane = isLeft ? lanes.left : lanes.right;
        lanes = isLeft ? { ...lanes, left: lane + 1 } : { ...lanes, right: lane + 1 };
        const x = (isLeft ? left : right) + side * (GUTTER + lane * LANE);
        const points = [
          { x: from.x + (side * from.width) / 2, y: from.y },
          { x, y: from.y },
          { x, y: to.y },
          { x: to.x + (side * to.width) / 2, y: to.y },
        ];
        return [edge.id, { points, label: { x, y: (from.y + to.y) / 2 } }] as const;
      }
      const { points = [], x, y } = graph.edge(edge.from, edge.to, edge.id);
      const route = makeOrthogonal([
        { x: from.x, y: from.y + from.height / 2 },
        ...points.slice(1, -1),
        { x: to.x, y: to.y - to.height / 2 },
      ]);
      return [edge.id, { points: route, label: { x: x ?? 0, y: y ?? 0 } }] as const;
    }),
  );
  return { nodes, edges, size: { width, height } };
}

/** A path through the points with softly rounded corners. */
export function roundedPath(points: ReadonlyArray<Point>, radius = 10) {
  if (points.length === 0) return "";
  const [first, ...rest] = points;
  let path = `M ${first!.x} ${first!.y}`;
  rest.forEach((point, index) => {
    const next = rest[index + 1];
    if (next === undefined) {
      path += ` L ${point.x} ${point.y}`;
      return;
    }
    const previous = index === 0 ? first! : rest[index - 1]!;
    const toward = (from: Point, to: Point, length: number) => {
      const distance = Math.hypot(to.x - from.x, to.y - from.y) || 1;
      const step = Math.min(length, distance / 2) / distance;
      return { x: from.x + (to.x - from.x) * step, y: from.y + (to.y - from.y) * step };
    };
    const before = toward(point, previous, radius);
    const after = toward(point, next, radius);
    path += ` L ${before.x} ${before.y} Q ${point.x} ${point.y} ${after.x} ${after.y}`;
  });
  return path;
}
