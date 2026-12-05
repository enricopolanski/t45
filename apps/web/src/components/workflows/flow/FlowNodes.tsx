import {
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  Handle,
  type Node,
  type NodeProps,
  Position,
} from "@xyflow/react";
import { FlagIcon, OctagonPauseIcon, PlayIcon, RotateCcwIcon } from "lucide-react";
import { useTranslation } from "~/i18n/locale";
import { cn } from "~/lib/utils";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";

import type { FlowDraft } from "./flowDraft";
import { type Point, roundedPath } from "./flowLayout";
import { type FlowSpotBubble, ResultBubble } from "./FlowResults";

type FlowNodeDraft = FlowDraft["nodes"][number];
type FlowEdgeDraft = FlowDraft["edges"][number];

export type FlowNodeData = {
  readonly node: FlowNodeDraft;
  /** The owning automation's title, for a box that names one. */
  readonly ownerTitle: string | null;
  readonly hasProblem: boolean;
  readonly isEditable: boolean;
  /** Whether another path than the node's is highlighted. */
  readonly isDimmed: boolean;
  /** What a chosen benchmark run did here. */
  readonly result: FlowSpotBubble | null;
};
export type FlowCanvasNode = Node<FlowNodeData>;

export type FlowEdgeData = {
  readonly edge: FlowEdgeDraft;
  readonly points: ReadonlyArray<Point>;
  readonly labelAt: Point;
  /** Whether the arrow is on the highlighted path, or off it while one is. */
  readonly highlight: "on" | "off" | null;
  /** What a chosen benchmark run did along the arrow, shown beside its label: an unlabelled
   * arrow leads on from or into a node that shows the same. */
  readonly result: FlowSpotBubble | null;
  readonly onSelect: () => void;
};
export type FlowCanvasEdge = Edge<FlowEdgeData>;

/** Connection points: hidden while reading, shown on hover while editing. */
function Handles({ isEditable }: { readonly isEditable: boolean }) {
  const handle = cn(
    "!size-2 !min-h-0 !min-w-0 !rounded-full !border !border-background !bg-border-strong transition-opacity",
    isEditable ? "opacity-0 group-hover:opacity-100" : "!pointer-events-none opacity-0",
  );
  return (
    <>
      <Handle type="target" position={Position.Top} className={handle} isConnectable={isEditable} />
      <Handle
        type="source"
        position={Position.Bottom}
        className={handle}
        isConnectable={isEditable}
      />
    </>
  );
}

const ring = (selected: boolean, hasProblem: boolean) =>
  selected
    ? "ring-2 ring-primary/60 ring-offset-2 ring-offset-background"
    : hasProblem
      ? "ring-2 ring-warning/50 ring-offset-2 ring-offset-background"
      : "";

function BoxNode({ data, selected }: NodeProps<FlowCanvasNode>) {
  const t = useTranslation();
  const { node, ownerTitle, hasProblem, isEditable, isDimmed, result } = data;
  if (node._tag !== "box") return null;
  const outputs = node.outputs ?? [];
  return (
    <div
      className={cn(
        "group relative w-64 rounded-xl border border-border bg-card px-3.5 py-2.5 shadow-xs transition-[box-shadow,opacity] hover:shadow-sm",
        ring(selected, hasProblem),
        isDimmed && "opacity-35",
      )}
    >
      <Handles isEditable={isEditable} />
      {result === null ? null : (
        <ResultBubble bubble={result} className="absolute -top-2.5 right-2" />
      )}
      <p className="text-sm leading-snug whitespace-pre-line text-foreground">{node.title}</p>
      {ownerTitle !== null || outputs.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border/70 pt-2">
          {ownerTitle !== null ? (
            <span className="max-w-full truncate rounded-sm bg-primary/8 px-1.5 py-0.5 text-xs font-medium text-primary">
              {node.phase === undefined ? ownerTitle : t("{0} · phase {1}", ownerTitle, node.phase)}
            </span>
          ) : null}
          {outputs.length > 0 ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="rounded-sm bg-info/8 px-1.5 py-0.5 text-xs font-medium text-info-foreground" />
                }
              >
                {t(outputs.length === 1 ? "{0} output" : "{0} outputs", outputs.length)}
              </TooltipTrigger>
              <TooltipPopup side="bottom" className="max-w-72">
                {outputs.map(({ label }) => label).join(", ")}
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export const DECISION_SIZE = { width: 260, height: 150 } as const;
const { width: W, height: H } = DECISION_SIZE;

function DecisionNode({ data, selected }: NodeProps<FlowCanvasNode>) {
  const { node, hasProblem, isEditable, isDimmed, result } = data;
  if (node._tag !== "decision") return null;
  return (
    <div
      className={cn(
        "group relative flex items-center justify-center transition-opacity",
        isDimmed && "opacity-35",
      )}
      style={{ width: W, height: H }}
    >
      <Handles isEditable={isEditable} />
      <svg className="absolute inset-0 overflow-visible" viewBox={`0 0 ${W} ${H}`} aria-hidden>
        <polygon
          points={`${W / 2},1 ${W - 1},${H / 2} ${W / 2},${H - 1} 1,${H / 2}`}
          strokeLinejoin="round"
          className={cn(
            "fill-card transition-colors",
            selected ? "stroke-primary" : hasProblem ? "stroke-warning" : "stroke-warning/55",
          )}
          strokeWidth={selected || hasProblem ? 2 : 1.25}
        />
        <polygon
          points={`${W / 2},1 ${W - 1},${H / 2} ${W / 2},${H - 1} 1,${H / 2}`}
          className="fill-warning/8"
        />
      </svg>
      <p className="relative line-clamp-3 max-w-32 text-center text-sm leading-snug font-medium whitespace-pre-line text-warning-foreground">
        {node.question}
      </p>
      {result === null ? null : (
        <ResultBubble bubble={result} className="absolute bottom-6 left-1/2 -translate-x-1/2" />
      )}
    </div>
  );
}

function PillNode({ data, selected }: NodeProps<FlowCanvasNode>) {
  const { node, hasProblem, isEditable, isDimmed, result } = data;
  if (node._tag === "box" || node._tag === "decision") return null;
  const tone = {
    start: "border-primary/25 bg-primary/6 text-primary",
    stop: "border-destructive/25 bg-destructive/8 text-destructive-foreground",
    end: "border-success/30 bg-success/10 text-success-foreground",
  }[node._tag];
  const Icon = { start: PlayIcon, stop: OctagonPauseIcon, end: FlagIcon }[node._tag];
  return (
    <div
      className={cn(
        "group relative flex max-w-64 items-center gap-2 rounded-full border bg-card px-3.5 py-2 shadow-xs transition-opacity",
        tone,
        ring(selected, hasProblem),
        isDimmed && "opacity-35",
      )}
    >
      <Handles isEditable={isEditable} />
      {result === null ? null : (
        <ResultBubble bubble={result} className="absolute -top-2.5 right-3" />
      )}
      <Icon className="size-3.5 shrink-0 opacity-80" aria-hidden />
      <p className="text-sm leading-snug font-medium whitespace-pre-line">{node.title}</p>
    </div>
  );
}

export const nodeTypes = {
  start: PillNode,
  box: BoxNode,
  decision: DecisionNode,
  stop: PillNode,
  end: PillNode,
};

/** Above the arrows, which xyflow raises up to 1000 while selected. */
const LABEL_LAYER = 1001;

/** An arrow along its laid-out route; a resume arrow is dotted and names itself on hover. */
function FlowArrow({ data, selected, markerEnd }: EdgeProps<FlowCanvasEdge>) {
  if (data === undefined || data.points.length === 0) return null;
  const { edge, points, labelAt, highlight, result, onSelect } = data;
  const isResume = edge.isResume === true;
  const path = roundedPath(points);
  const isOn = selected || highlight === "on";
  return (
    <>
      <path
        d={path}
        fill="none"
        className={cn(
          "transition-[stroke,opacity]",
          isOn
            ? "stroke-primary"
            : isResume
              ? "stroke-muted-foreground/60"
              : "stroke-border-strong/80",
          highlight === "off" && "opacity-30",
        )}
        strokeWidth={isOn ? 2 : 1.4}
        strokeDasharray={isResume ? "3 5" : undefined}
        strokeLinecap="round"
        markerEnd={markerEnd}
      />
      {/* A wide invisible stroke so the arrow is easy to pick. */}
      <path d={path} fill="none" stroke="transparent" strokeWidth={14} />
      {isResume ? (
        <EdgeLabelRenderer>
          <div
            className="pointer-events-auto absolute"
            style={{
              transform: `translate(-50%, -50%) translate(${labelAt.x}px, ${labelAt.y}px)`,
              // Above every arrow, whose wide picking stroke may pass under the label.
              zIndex: LABEL_LAYER,
            }}
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    onClick={onSelect}
                    aria-label={edge.label}
                    className={cn(
                      "flex items-center rounded-full border bg-background p-1 text-muted-foreground",
                      isOn ? "border-primary/40 text-primary" : "border-dashed border-border",
                      highlight === "off" && "opacity-30",
                    )}
                  />
                }
              >
                <RotateCcwIcon className="size-3.5" aria-hidden />
              </TooltipTrigger>
              {edge.label === undefined ? null : (
                <TooltipPopup side="top">{edge.label}</TooltipPopup>
              )}
            </Tooltip>
          </div>
        </EdgeLabelRenderer>
      ) : edge.label !== undefined ? (
        <EdgeLabelRenderer>
          <button
            type="button"
            onClick={onSelect}
            className={cn(
              "pointer-events-auto absolute max-w-52 rounded-md border bg-background px-1.5 py-0.5 text-center text-xs leading-tight shadow-xs transition-opacity",
              isOn ? "border-primary/40 text-foreground" : "border-border text-muted-foreground",
              highlight === "off" && "opacity-30",
            )}
            style={{
              transform: `translate(-50%, -50%) translate(${labelAt.x}px, ${labelAt.y}px)`,
              // Above every arrow, whose wide picking stroke may pass under the label.
              zIndex: LABEL_LAYER,
            }}
          >
            {edge.label}
            {result === null ? null : <ResultBubble bubble={result} className="ms-1.5" />}
          </button>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}

export const edgeTypes = { flow: FlowArrow };
