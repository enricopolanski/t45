import * as Effect from "effect/Effect";
import * as Graph from "effect/Graph";
import * as Schema from "effect/Schema";

import { AutomationId } from "./Automation.ts";
import { PhaseNumber } from "./ChatOrigin.ts";
import { type Field, Fields, hasDistinctIds } from "./Field.ts";
import { StringId, Title, TrimmedNonEmptyString } from "./primitives.ts";

/**
 * A step's flow as people draw it: where it starts, the work boxes, the decisions between them,
 * and where it ends, either done or stopped until someone acts. For now it specifies the step and
 * its benchmark cases; automations don't follow it yet.
 */
const FlowNode = Schema.Union([
  Schema.TaggedStruct("start", { id: StringId, title: Title }),
  Schema.TaggedStruct("box", {
    id: StringId,
    title: Title,
    /** The automation, and optionally its phase, responsible for the box's work. */
    automationId: Schema.optionalKey(AutomationId),
    phase: Schema.optionalKey(PhaseNumber),
    /** The data the box must produce. */
    outputs: Fields.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  }),
  Schema.TaggedStruct("decision", { id: StringId, question: Title }),
  /** The step waits here for someone; whoever stops it leaves a comment, containing `comment` when given. */
  Schema.TaggedStruct("stop", {
    id: StringId,
    title: Title,
    comment: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.TaggedStruct("end", { id: StringId, title: Title }),
]);
export type FlowNode = typeof FlowNode.Type;

export const FlowEdge = Schema.Struct({
  id: StringId,
  from: StringId,
  to: StringId,
  label: Schema.optionalKey(Title),
  /** An arrow back to an earlier node once someone has acted on a stop: a later attempt, not part of a path. */
  isResume: Schema.optionalKey(Schema.Boolean),
});
export type FlowEdge = typeof FlowEdge.Type;

const hasKnownEnds = ({
  nodes,
  edges,
}: {
  readonly nodes: ReadonlyArray<{ readonly id: string }>;
  readonly edges: ReadonlyArray<FlowEdge>;
}) => {
  const ids = new Set(nodes.map(({ id }) => id));
  return edges.every(({ from, to }) => ids.has(from) && ids.has(to));
};

export const StepFlow = Schema.Struct({
  nodes: Schema.Array(FlowNode),
  edges: Schema.Array(FlowEdge),
}).check(
  Schema.makeFilter(({ nodes }) => hasDistinctIds(nodes.map(({ id }) => id)), {
    expected: "distinct node ids",
  }),
  Schema.makeFilter(({ edges }) => hasDistinctIds(edges.map(({ id }) => id)), {
    expected: "distinct arrow ids",
  }),
  Schema.makeFilter(hasKnownEnds, { expected: "arrows between nodes of the flow" }),
);
export type StepFlow = typeof StepFlow.Type;

const isEnding = (node: FlowNode) => node._tag === "stop" || node._tag === "end";

/** Arrows that make up paths: every arrow but resume arrows. */
const getPathEdges = (flow: StepFlow) => flow.edges.filter((edge) => edge.isResume !== true);

/** What keeps the flow from describing every way through the step. */
export type FlowProblem =
  | { readonly _tag: "startCount"; readonly count: number }
  | { readonly _tag: "decisionWithoutChoice"; readonly nodeId: string }
  | { readonly _tag: "deadEnd"; readonly nodeId: string }
  | { readonly _tag: "unreachable"; readonly nodeId: string }
  /** A stop or the end leads on; only a resume arrow leaves a stop. */
  | { readonly _tag: "leavesEnding"; readonly nodeId: string }
  | { readonly _tag: "entersStart"; readonly nodeId: string }
  /** A resume arrow that doesn't leave a stop. */
  | { readonly _tag: "resumeWithoutStop"; readonly nodeId: string }
  /** A way back to the node that isn't a resume arrow, so no path can take it. */
  | { readonly _tag: "loop"; readonly nodeId: string };

/** The nodes that arrows other than resume arrows lead back to: each closes a loop. */
const getLoopTargets = (flow: StepFlow) => {
  const edges = getPathEdges(flow);
  const done = new Set<string>();
  const onWay = new Set<string>();
  const targets = new Set<string>();
  const visit = (id: string) => {
    onWay.add(id);
    for (const { from, to } of edges)
      if (from === id) {
        if (onWay.has(to)) targets.add(to);
        else if (!done.has(to)) visit(to);
      }
    onWay.delete(id);
    done.add(id);
  };
  for (const { id } of flow.nodes) if (!done.has(id)) visit(id);
  return targets;
};

export const getFlowProblems = (flow: StepFlow): ReadonlyArray<FlowProblem> => {
  const edges = getPathEdges(flow);
  const outgoing = (id: string) => edges.filter(({ from }) => from === id);
  const starts = flow.nodes.filter(({ _tag }) => _tag === "start");
  const reached = new Set(starts.map(({ id }) => id));
  const pending = [...reached];
  for (let id = pending.pop(); id !== undefined; id = pending.pop())
    for (const { to } of outgoing(id))
      if (!reached.has(to)) {
        reached.add(to);
        pending.push(to);
      }
  const loopTargets = getLoopTargets(flow);
  return [
    ...(starts.length === 1 ? [] : [{ _tag: "startCount" as const, count: starts.length }]),
    ...flow.nodes.flatMap((node): ReadonlyArray<FlowProblem> => {
      const count = outgoing(node.id).length;
      if (node._tag === "decision" && count < 2)
        return [{ _tag: "decisionWithoutChoice", nodeId: node.id }];
      if (isEnding(node) && count > 0) return [{ _tag: "leavesEnding", nodeId: node.id }];
      if (!isEnding(node) && count === 0) return [{ _tag: "deadEnd", nodeId: node.id }];
      if (node._tag === "start" && edges.some(({ to }) => to === node.id))
        return [{ _tag: "entersStart", nodeId: node.id }];
      if (
        flow.edges.some(
          ({ from, isResume }) => from === node.id && isResume === true && node._tag !== "stop",
        )
      )
        return [{ _tag: "resumeWithoutStop", nodeId: node.id }];
      if (loopTargets.has(node.id)) return [{ _tag: "loop", nodeId: node.id }];
      if (starts.length === 1 && !reached.has(node.id))
        return [{ _tag: "unreachable", nodeId: node.id }];
      return [];
    }),
  ];
};

/** One way through the flow, from its start to a stop or the end, by node and arrow ids. */
export const FlowPath = Schema.Struct({
  nodeIds: Schema.NonEmptyArray(StringId),
  edgeIds: Schema.Array(StringId),
});
export type FlowPath = typeof FlowPath.Type;

/**
 * Every path from the start to each stop and end, ordered by ending as the flow lists its nodes.
 * Resume arrows are left out, so each path is one attempt. A flow with no single start has none.
 */
export const getFlowPaths = (flow: StepFlow): ReadonlyArray<FlowPath> => {
  const starts = flow.nodes.filter(({ _tag }) => _tag === "start");
  if (starts.length !== 1) return [];
  const indexes = new Map<string, Graph.NodeIndex>();
  const graph = Graph.directed<string, FlowEdge>((mutable) => {
    for (const { id } of flow.nodes) indexes.set(id, Graph.addNode(mutable, id));
    for (const edge of getPathEdges(flow))
      Graph.addEdge(mutable, indexes.get(edge.from)!, indexes.get(edge.to)!, edge);
  });
  const source = indexes.get(starts[0]!.id)!;
  return flow.nodes.filter(isEnding).flatMap(({ id }) =>
    Array.from(Graph.simplePaths(graph, { source, target: indexes.get(id)! }), ({ costs }) => ({
      nodeIds: [starts[0]!.id, ...costs.map(({ to }) => to)] as const,
      edgeIds: costs.map((edge) => edge.id),
    })),
  );
};

/**
 * Paths that together take every arrow a path can take, picking first the path with the most
 * arrows not yet taken: the cases worth running when running every path costs too much.
 */
export const getCoveringPaths = (paths: ReadonlyArray<FlowPath>): ReadonlyArray<FlowPath> => {
  const untaken = new Set(paths.flatMap(({ edgeIds }) => edgeIds));
  const chosen: Array<FlowPath> = [];
  const countNew = ({ edgeIds }: FlowPath) => new Set(edgeIds.filter((id) => untaken.has(id))).size;
  while (untaken.size > 0) {
    const best = paths.reduce((top, path) => (countNew(path) > countNew(top) ? path : top));
    chosen.push(best);
    for (const id of best.edgeIds) untaken.delete(id);
  }
  return paths.filter((path) => chosen.includes(path));
};

/** How a step ends on a path: blocked with a comment at a stop, or completed at the end. */
export const FlowEnding = Schema.Union([
  Schema.TaggedStruct("stop", {
    nodeId: StringId,
    comment: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.TaggedStruct("end", { nodeId: StringId }),
]);
export type FlowEnding = typeof FlowEnding.Type;

/** A benchmark case drawn from a path, before anyone gives its inputs. */
export interface FlowPathCase {
  readonly title: string;
  readonly path: FlowPath;
  readonly ending: FlowEnding;
  /** The outputs of the boxes on the path, by box. */
  readonly outputs: ReadonlyArray<{
    readonly boxTitle: string;
    readonly fields: ReadonlyArray<Field>;
  }>;
  readonly description: string;
}

const clip = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1).trimEnd()}…`;

/** How much of a decision's question a case's title keeps before its answer. */
const QUESTION_LENGTH = 24;
const TITLE_LENGTH = 200;

const firstLine = (text: string) => text.split("\n")[0]!;
const oneLine = (text: string) => text.replace(/\s*\n\s*/gu, " ");

/**
 * The case a path yields: titled by each answer it takes after its question, and its ending;
 * expecting the step to end as the path does. Its description spells out each decision taken and
 * the outputs on the way.
 */
export const getFlowPathCase = (flow: StepFlow, path: FlowPath): FlowPathCase => {
  const node = (id: string) => flow.nodes.find((candidate) => candidate.id === id)!;
  const last = node(path.nodeIds.at(-1)!);
  const ending: FlowEnding =
    last._tag === "stop"
      ? {
          _tag: "stop",
          nodeId: last.id,
          ...(last.comment === undefined ? {} : { comment: last.comment }),
        }
      : { _tag: "end", nodeId: last.id };
  const endingTitle = oneLine(last._tag === "decision" ? last.question : last.title);
  const arrows = path.edgeIds.flatMap((id) => flow.edges.filter((edge) => edge.id === id));
  const decisions = arrows.flatMap(({ from, label }) => {
    const source = node(from);
    return source._tag === "decision" && label !== undefined
      ? [`${oneLine(source.question)} ${oneLine(label)}`]
      : [];
  });
  const outputs = path.nodeIds.flatMap((id) => {
    const box = node(id);
    return box._tag === "box" && box.outputs.length > 0
      ? [{ boxTitle: oneLine(box.title), fields: box.outputs }]
      : [];
  });
  const endingName = firstLine(last._tag === "decision" ? last.question : last.title);
  /** The answers on the way, each named after its question when it has one, then the ending. */
  const makeTitle = (nameAnswer: (question: string, answer: string) => string) =>
    [
      arrows
        .flatMap(({ from, label }) => {
          if (label === undefined) return [];
          const source = node(from);
          return [
            source._tag === "decision"
              ? nameAnswer(firstLine(source.question), oneLine(label))
              : oneLine(label),
          ];
        })
        .join(" · "),
      endingName,
    ]
      .filter((part) => part !== "")
      .join(" → ");
  const titleWithQuestions = makeTitle(
    (question, answer) => `${clip(question, QUESTION_LENGTH)} ${answer}`,
  );
  const expected =
    ending._tag === "stop"
      ? `The step stops at "${endingTitle}" with a comment${ending.comment === undefined ? "" : ` containing "${ending.comment}"`}.`
      : `The step completes at "${endingTitle}".`;
  const route = decisions.length === 0 ? "" : ` Route: ${decisions.join("; ")}.`;
  const produced =
    outputs.length === 0
      ? ""
      : ` Produced on the way: ${outputs.map(({ boxTitle, fields }) => `${boxTitle} (${fields.map(({ label }) => label).join(", ")})`).join("; ")}.`;
  return {
    // Each answer after its question when that fits, else the answers alone.
    title: clip(
      titleWithQuestions.length <= TITLE_LENGTH
        ? titleWithQuestions
        : makeTitle((_, answer) => answer),
      TITLE_LENGTH,
    ),
    path,
    ending,
    outputs,
    description: clip(`${expected}${route}${produced}`, 4000),
  };
};
