import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AutomationId } from "./Automation.ts";
import { PhaseNumber } from "./ChatOrigin.ts";
import { Fields, hasDistinctIds } from "./Field.ts";
import { StringId, Title, TrimmedNonEmptyString } from "./primitives.ts";

/**
 * A step's flow as people draw it: where it starts, the work boxes, the decisions between them,
 * and where it ends, either done or stopped until someone acts. It specifies the step for people
 * and agents to read; automations don't follow it, so benchmark cases come from what runs instead.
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
