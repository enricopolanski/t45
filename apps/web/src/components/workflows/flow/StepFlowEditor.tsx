import "@xyflow/react/dist/base.css";

import { generateId } from "@t45/contracts/models/primitives";
import {
  type FlowPath,
  type FlowProblem,
  getCoveringPaths,
  getFlowPathCase,
  getFlowPaths,
  getFlowProblems,
} from "@t45/contracts/models/StepFlow";
import { readMermaidFlow } from "@t45/core/mermaidFlow";
import {
  Background,
  BackgroundVariant,
  type Connection,
  MarkerType,
  type NodeChangeset,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from "@xyflow/react";
import * as Option from "effect/Option";
import {
  CircleAlertIcon,
  DiamondIcon,
  FlagIcon,
  LocateFixedIcon,
  MaximizeIcon,
  MinimizeIcon,
  OctagonPauseIcon,
  PlayIcon,
  RectangleHorizontalIcon,
  Trash2Icon,
  Undo2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Translate, useTranslation } from "~/i18n/locale";
import { cn } from "~/lib/utils";

import { stepAutomationList } from "../../../state/agents";
import { useApiQuery } from "../../../state/rpc";
import { FieldsEditor } from "../../fields/FieldsEditor";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { Textarea } from "../../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { FlowCasesDialog } from "./FlowCasesDialog";
import { decodeFlow, type FlowDraft, type FlowDraftIssue, getFlowDraftIssues } from "./flowDraft";
import { layoutFlow, type Size } from "./flowLayout";
import {
  describeSpot,
  FlowCaseList,
  FlowResultsControls,
  FlowSpotDetails,
  useFlowResults,
} from "./FlowResults";
import {
  DECISION_SIZE,
  edgeTypes,
  type FlowCanvasEdge,
  type FlowCanvasNode,
  nodeTypes,
} from "./FlowNodes";

type FlowNodeDraft = FlowDraft["nodes"][number];
type FlowEdgeDraft = FlowDraft["edges"][number];
type Selection = { readonly kind: "node" | "edge"; readonly id: string } | null;

const EMPTY_FLOW: FlowDraft = { nodes: [], edges: [] };
/** How far out the chart may zoom when shown whole, so its text stays readable. */
const READABLE_ZOOM = 0.75;
/** The side panel's width and margin, which cover the canvas's right side. */
const PANEL_WIDTH = 336;
/** How many edits back undo reaches. */
const UNDO_DEPTH = 50;

const guessSize = (node: FlowNodeDraft): Size =>
  node._tag === "decision"
    ? DECISION_SIZE
    : node._tag === "box"
      ? { width: 256, height: 60 }
      : { width: 220, height: 40 };

const nodeTitle = (node: FlowNodeDraft) => (node._tag === "decision" ? node.question : node.title);
const isEnding = (node: FlowNodeDraft) => node._tag === "stop" || node._tag === "end";

const describeProblem = (problem: FlowProblem | FlowDraftIssue, flow: FlowDraft, t: Translate) => {
  if (problem._tag === "startCount")
    return problem.count === 0
      ? t("The flow needs a start.")
      : t("The flow has more than one start.");
  if (problem._tag === "invalid") return t("Some of the flow can't be saved as it is.");
  const node = flow.nodes.find(({ id }) => id === problem.nodeId);
  const title = node === undefined ? "" : nodeTitle(node).split("\n")[0]!;
  switch (problem._tag) {
    case "decisionWithoutChoice":
      return t("“{0}” needs at least two arrows out.", title);
    case "deadEnd":
      return t("“{0}” leads nowhere: add an arrow to the next box, a stop or the end.", title);
    case "unreachable":
      return t("Nothing leads to “{0}”.", title);
    case "leavesEnding":
      return t("“{0}” ends the step, so only a resume arrow may leave it.", title);
    case "entersStart":
      return t("An arrow leads back into the start “{0}”.", title);
    case "resumeWithoutStop":
      return t("A resume arrow leaves “{0}”, but only a stop can be resumed.", title);
    case "loop":
      return t(
        "An arrow leads back to “{0}”, so no path takes it. Go back through a stop with a resume arrow.",
        title,
      );
    case "emptyTitle":
      return t("A node needs a title.");
    case "longText":
      return t("“{0}” is longer than 200 characters.", title.slice(0, 40));
    case "incompleteOutputs":
      return t("Every output of “{0}” needs a label.", title);
    case "invalidLabel":
      return t("An arrow from “{0}” has a label that is empty or too long.", title);
  }
};

/** Whether `to` is reached from `from` along arrows that aren't resume arrows. */
const leadsTo = (flow: FlowDraft, from: string, to: string) => {
  const seen = new Set([from]);
  const pending = [from];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (id === to) return true;
    for (const edge of flow.edges)
      if (edge.from === id && edge.isResume !== true && !seen.has(edge.to)) {
        seen.add(edge.to);
        pending.push(edge.to);
      }
  }
  return false;
};

/**
 * A step's flow drawn as a chart, laid out on its own: boxes of work, decisions, stops and the
 * end. While editable, people add nodes from the palette, drag from a node's bottom to another's
 * top to connect them, and edit what's selected in the side panel.
 */
export function StepFlowEditor(props: {
  readonly flow: FlowDraft | undefined;
  readonly automationIds: ReadonlyArray<string>;
  readonly workflowId: string;
  readonly stepId: string;
  readonly onChange: (flow: FlowDraft | undefined) => void;
  readonly disabled: boolean;
}) {
  return (
    <ReactFlowProvider>
      <FlowEditor {...props} />
    </ReactFlowProvider>
  );
}

function FlowEditor({
  flow: savedFlow,
  automationIds,
  workflowId,
  stepId,
  onChange,
  disabled,
}: Parameters<typeof StepFlowEditor>[0]) {
  const t = useTranslation();
  const flow = savedFlow ?? EMPTY_FLOW;
  const isEditable = !disabled;
  const reactFlow = useReactFlow();
  const automations = useApiQuery(stepAutomationList).data ?? [];
  const [selection, setSelection] = useState<Selection>(null);
  const [sizes, setSizes] = useState<ReadonlyMap<string, Size>>(new Map());
  const [isExpanded, setIsExpanded] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [history, setHistory] = useState<ReadonlyArray<FlowDraft>>([]);
  const [pinnedPath, setPinnedPath] = useState<FlowPath | null>(null);
  const [hoveredPath, setHoveredPath] = useState<FlowPath | null>(null);

  // Paths multiply with every choice, so they follow typing a moment later.
  const deferredFlow = useDeferredValue(savedFlow);
  const decoded = useMemo(
    () => (deferredFlow === undefined ? null : Option.getOrNull(decodeFlow(deferredFlow))),
    [deferredFlow],
  );
  const draftIssues = useMemo(
    () => (deferredFlow === undefined ? [] : getFlowDraftIssues(deferredFlow)),
    [deferredFlow],
  );
  const problems = useMemo(
    () => [...draftIssues, ...(decoded === null ? [] : getFlowProblems(decoded))],
    [decoded, draftIssues],
  );
  const paths = useMemo(() => (decoded === null ? [] : getFlowPaths(decoded)), [decoded]);
  const covering = useMemo(() => getCoveringPaths(paths), [paths]);
  const results = useFlowResults(workflowId, stepId, decoded);
  // A path pointed at or chosen, or else every path that has a case while coverage is shown.
  const highlighted = hoveredPath ?? pinnedPath ?? results.coverage;
  const problemNodeIds = new Set(
    problems.flatMap((problem) => ("nodeId" in problem ? [problem.nodeId] : [])),
  );

  // Nodes are laid out at their measured size, or a guess at it until they've rendered.
  const layout = useMemo(
    () =>
      flow.nodes.length === 0
        ? null
        : layoutFlow(
            flow,
            new Map(flow.nodes.map((node) => [node.id, sizes.get(node.id) ?? guessSize(node)])),
          ),
    [flow, sizes],
  );
  const isMeasured = flow.nodes.every(({ id }) => sizes.has(id));

  // Show the chart from its start, as large as fits its frame's width but readable: once first
  // measured, after an import, when the frame grows or shrinks, and on request.
  const frame = useRef<HTMLDivElement>(null);
  const hasShownStart = useRef(false);
  const size = layout?.size;
  const startId = flow.nodes.find(({ _tag }) => _tag === "start")?.id;
  const startAt = startId === undefined ? undefined : layout?.nodes.get(startId);
  const startWidth = startId === undefined ? 0 : (sizes.get(startId)?.width ?? 0);
  const showStart = useCallback(() => {
    const box = frame.current?.getBoundingClientRect();
    if (size === undefined || box === undefined) return;
    const zoom = Math.min(
      1,
      Math.max(READABLE_ZOOM, Math.min(box.width / size.width, box.height / size.height)),
    );
    const isWhole = size.height * zoom <= box.height;
    // A chart wider than its frame shows its start in the middle, as far as its edges allow.
    const x =
      size.width * zoom <= box.width || startAt === undefined
        ? (box.width - size.width * zoom) / 2
        : Math.min(
            0,
            Math.max(
              box.width - size.width * zoom,
              box.width / 2 - (startAt.x + startWidth / 2) * zoom,
            ),
          );
    void reactFlow.setViewport({
      x,
      y: isWhole ? (box.height - size.height * zoom) / 2 : 24,
      zoom,
    });
  }, [size, startAt, startWidth, reactFlow]);
  useEffect(() => {
    if (!isMeasured || hasShownStart.current) return;
    hasShownStart.current = true;
    showStart();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the first measurement is the trigger
  }, [isMeasured]);
  const toggleExpanded = useCallback(() => {
    setIsExpanded((current) => !current);
    // Fit once the frame has its new size.
    requestAnimationFrame(() => requestAnimationFrame(showStart));
  }, [showStart]);
  useEffect(() => {
    if (!isExpanded) return;
    const leave = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) toggleExpanded();
    };
    window.addEventListener("keydown", leave);
    return () => window.removeEventListener("keydown", leave);
  }, [isExpanded, toggleExpanded]);

  // Bring what's selected into the part of the canvas the side panel leaves free, once per
  // selection: later edits keep the view.
  const revealedId = useRef<string | null>(null);
  useEffect(() => {
    if (selection === null) revealedId.current = null;
    const box = frame.current?.getBoundingClientRect();
    if (selection === null || layout === null || box === undefined) return;
    if (revealedId.current === selection.id) return;
    revealedId.current = selection.id;
    const node = flow.nodes.find(({ id }) => id === selection.id);
    const position =
      node !== undefined ? layout.nodes.get(node.id) : layout.edges.get(selection.id)?.label;
    if (position === undefined) return;
    const { width, height } =
      node === undefined ? { width: 0, height: 0 } : (sizes.get(node.id) ?? guessSize(node));
    const { x, y, zoom } = reactFlow.getViewport();
    const left = position.x * zoom + x;
    const top = position.y * zoom + y;
    const isVisible =
      left >= 12 &&
      left + width * zoom <= box.width - PANEL_WIDTH - 12 &&
      top >= 12 &&
      top + height * zoom <= box.height - 12;
    if (!isVisible)
      void reactFlow.setCenter(
        position.x + width / 2 + PANEL_WIDTH / 2 / zoom,
        position.y + height / 2,
        { zoom, duration: 250 },
      );
  }, [selection, layout, flow.nodes, sizes, reactFlow]);

  const nodes: ReadonlyArray<FlowCanvasNode> = flow.nodes.map((node) => ({
    id: node.id,
    type: node._tag,
    position: layout?.nodes.get(node.id) ?? { x: 0, y: 0 },
    data: {
      node,
      ownerTitle:
        node._tag === "box" && node.automationId !== undefined
          ? (automations.find(({ id }) => id === node.automationId)?.title ??
            t("Unavailable automation"))
          : null,
      hasProblem: problemNodeIds.has(node.id),
      isEditable,
      isDimmed: highlighted !== null && !highlighted.nodeIds.includes(node.id),
      result:
        results.spots === null
          ? null
          : describeSpot(results.spots.nodes.get(node.id), results.metric),
    },
    selected: selection?.kind === "node" && selection.id === node.id,
    draggable: false,
    ...(sizes.has(node.id) ? {} : { style: { opacity: 0 } }),
    ...(node._tag === "decision"
      ? { width: DECISION_SIZE.width, height: DECISION_SIZE.height }
      : {}),
  }));
  const edges: ReadonlyArray<FlowCanvasEdge> = flow.edges.map((edge) => {
    const route = layout?.edges.get(edge.id);
    const isOnPath = highlighted?.edgeIds.includes(edge.id) === true;
    return {
      id: edge.id,
      source: edge.from,
      target: edge.to,
      type: "flow",
      selected: selection?.kind === "edge" && selection.id === edge.id,
      markerEnd: {
        type: MarkerType.ArrowClosed,
        width: 14,
        height: 14,
        color: isOnPath
          ? "var(--primary)"
          : edge.isResume
            ? "var(--muted-foreground)"
            : "var(--border-strong)",
      },
      data: {
        edge,
        points: route?.points ?? [],
        labelAt: route?.label ?? { x: 0, y: 0 },
        highlight: highlighted === null ? null : isOnPath ? "on" : "off",
        result:
          results.spots === null
            ? null
            : describeSpot(results.spots.edges.get(edge.id), results.metric),
        onSelect: () => {
          setSelection({ kind: "edge", id: edge.id });
          // The label loses focus as the chart redraws; the canvas keeps the keys.
          frame.current?.focus({ preventScroll: true });
        },
      },
    };
  });

  const onNodesChange = (changes: NodeChangeset<FlowCanvasNode>) => {
    const measured = changes
      .getByType("dimensions")
      .flatMap(({ id, dimensions }) =>
        dimensions === undefined ? [] : [[id, dimensions] as const],
      );
    if (measured.length === 0) return;
    setSizes((current) => {
      const isSame = measured.every(([id, size]) => {
        const known = current.get(id);
        return known?.width === size.width && known.height === size.height;
      });
      return isSame ? current : new Map([...current, ...measured]);
    });
  };

  const update = (next: FlowDraft) => onChange(next.nodes.length === 0 ? undefined : next);
  /** Changes the chart's shape, which undo can take back. */
  const reshape = (next: FlowDraft) => {
    setHistory((past) => [...past.slice(-(UNDO_DEPTH - 1)), flow]);
    setPinnedPath(null);
    update(next);
  };
  const undo = () => {
    const previous = history.at(-1);
    if (previous === undefined) return;
    setHistory(history.slice(0, -1));
    setSelection(null);
    setPinnedPath(null);
    update(previous);
  };
  const updateNode = (node: FlowNodeDraft) =>
    update({ ...flow, nodes: flow.nodes.map((other) => (other.id === node.id ? node : other)) });
  const updateEdge = (edge: FlowEdgeDraft) =>
    update({ ...flow, edges: flow.edges.map((other) => (other.id === edge.id ? edge : other)) });

  const addNode = (kind: FlowNodeDraft["_tag"]) => {
    const id = generateId();
    const node: FlowNodeDraft =
      kind === "decision"
        ? { _tag: "decision", id, question: t("Question?") }
        : kind === "box"
          ? { _tag: "box", id, title: t("New box"), outputs: [] }
          : {
              _tag: kind,
              id,
              title: { start: t("Start point"), stop: t("STOP"), end: t("END") }[kind],
            };
    // A node added while another is chosen follows it; a box or decision goes in between when
    // the chosen node leads on to a single node.
    const after =
      selection?.kind === "node" ? flow.nodes.find(({ id }) => id === selection.id) : undefined;
    const isFollowing = after !== undefined && !isEnding(after) && kind !== "start";
    const onward = flow.edges.filter(
      ({ from, isResume }) => from === after?.id && isResume !== true,
    );
    const spliced = isFollowing && onward.length === 1 && !isEnding(node) ? onward[0] : undefined;
    reshape({
      nodes: [...flow.nodes, node],
      edges:
        spliced !== undefined
          ? [
              ...flow.edges.map((edge) => (edge.id === spliced.id ? { ...edge, to: id } : edge)),
              { id: generateId(), from: id, to: spliced.to },
            ]
          : isFollowing
            ? [...flow.edges, { id: generateId(), from: after.id, to: id }]
            : flow.edges,
    });
    setSelection({ kind: "node", id });
  };

  // An arrow joins two nodes once. It never leaves the end; out of a stop it resumes; any other
  // never leads back into the start or round a loop.
  const canConnect = ({ source, target }: { readonly source: string; readonly target: string }) => {
    const from = flow.nodes.find(({ id }) => id === source);
    const to = flow.nodes.find(({ id }) => id === target);
    if (from === undefined || to === undefined || source === target || from._tag === "end")
      return false;
    if (flow.edges.some((edge) => edge.from === source && edge.to === target)) return false;
    return from._tag === "stop" || (to._tag !== "start" && !leadsTo(flow, target, source));
  };
  const connect = (connection: Connection) => {
    if (!canConnect(connection)) return;
    const id = generateId();
    const isResume = flow.nodes.some(
      (node) => node.id === connection.source && node._tag === "stop",
    );
    reshape({
      ...flow,
      edges: [
        ...flow.edges,
        {
          id,
          from: connection.source,
          to: connection.target,
          ...(isResume ? { isResume } : {}),
        },
      ],
    });
    setSelection({ kind: "edge", id });
  };

  const removeSelection = () => {
    if (selection === null) return;
    reshape(
      selection.kind === "node"
        ? {
            nodes: flow.nodes.filter(({ id }) => id !== selection.id),
            edges: flow.edges.filter(
              ({ from, to }) => from !== selection.id && to !== selection.id,
            ),
          }
        : { ...flow, edges: flow.edges.filter(({ id }) => id !== selection.id) },
    );
    setSelection(null);
  };

  const selectedNode =
    selection?.kind === "node" ? flow.nodes.find(({ id }) => id === selection.id) : undefined;
  const selectedEdge =
    selection?.kind === "edge" ? flow.edges.find(({ id }) => id === selection.id) : undefined;
  const hasStart = flow.nodes.some(({ _tag }) => _tag === "start");

  const palette: ReadonlyArray<{
    kind: FlowNodeDraft["_tag"];
    label: string;
    icon: typeof PlayIcon;
  }> = [
    ...(hasStart ? [] : [{ kind: "start" as const, label: t("Start point"), icon: PlayIcon }]),
    { kind: "box", label: t("Box"), icon: RectangleHorizontalIcon },
    { kind: "decision", label: t("Decision"), icon: DiamondIcon },
    { kind: "stop", label: t("Stop point"), icon: OctagonPauseIcon },
    { kind: "end", label: t("End"), icon: FlagIcon },
  ];

  const canvas = (
    <div
      ref={frame}
      tabIndex={-1}
      className={cn(
        "relative overflow-hidden rounded-xl border border-border bg-background outline-none",
        isExpanded
          ? "fixed inset-3 z-50 shadow-2xl sm:inset-6"
          : flow.nodes.length > 0 && "h-[640px]",
      )}
      onKeyDown={(event) => {
        // Keys typed in the side panel or a form control are theirs.
        if (
          event.target instanceof HTMLElement &&
          event.target.closest("aside, input, textarea, [role=combobox], [contenteditable]")
        )
          return;
        if (event.key === "Escape" && selection !== null) {
          // Escape first clears the selection, then leaves full screen.
          event.preventDefault();
          setSelection(null);
        } else if (isEditable && (event.key === "Delete" || event.key === "Backspace"))
          removeSelection();
        else if (isEditable && event.key === "z" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          undo();
        }
      }}
    >
      {flow.nodes.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3">
          <p className="max-w-md text-xs text-muted-foreground">
            {isEditable
              ? t(
                  "Draw how work moves through this step: where it starts, the work, the decisions, and where it stops or ends.",
                )
              : t("This step has no flow yet.")}
          </p>
          {isEditable ? (
            <div className="flex gap-1.5">
              {history.length > 0 ? (
                <Button size="xs" variant="ghost" onClick={undo}>
                  <Undo2Icon />
                  {t("Undo")}
                </Button>
              ) : null}
              <Button size="xs" variant="outline" onClick={() => addNode("start")}>
                <PlayIcon />
                {t("Start drawing")}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setIsImporting(true)}>
                <UploadIcon />
                {t("Import Mermaid")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <ReactFlow<FlowCanvasNode, FlowCanvasEdge>
          nodes={nodes as Array<FlowCanvasNode>}
          edges={edges as Array<FlowCanvasEdge>}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={onNodesChange}
          onConnect={connect}
          isValidConnection={canConnect}
          onNodeClick={(_, node) => setSelection({ kind: "node", id: node.id })}
          onEdgeClick={(_, edge) => setSelection({ kind: "edge", id: edge.id })}
          onPaneClick={() => setSelection(null)}
          nodesDraggable={false}
          nodesConnectable={isEditable}
          edgesReconnectable={false}
          deleteKeyCode={null}
          panOnScroll
          minZoom={0.5}
          maxZoom={1.6}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="var(--border)" />
          <Panel position="top-left" className="!m-2.5">
            {isEditable ? (
              <div className="flex items-center gap-0.5 rounded-lg border border-border bg-background/90 p-0.5 shadow-xs backdrop-blur">
                {palette.map(({ kind, label, icon: Icon }) => (
                  <Button
                    key={kind}
                    size="xs"
                    variant="ghost"
                    onClick={() => addNode(kind)}
                    title={t("Add {0}", label)}
                  >
                    <Icon />
                    {label}
                  </Button>
                ))}
                <span className="mx-0.5 h-4 w-px bg-border" />
                <Button size="xs" variant="ghost" onClick={() => setIsImporting(true)}>
                  <UploadIcon />
                  {t("Import")}
                </Button>
                <CanvasButton label={t("Undo")} onClick={undo} disabled={history.length === 0}>
                  <Undo2Icon />
                </CanvasButton>
              </div>
            ) : null}
          </Panel>
          <Panel position="top-right" className="!m-2.5">
            <FlowResultsControls results={results} />
          </Panel>
          <Panel position="bottom-left" className="!m-2.5">
            <div className="flex items-center gap-0.5 rounded-lg border border-border bg-background/90 p-0.5 shadow-xs backdrop-blur">
              <CanvasButton label={t("Back to the start")} onClick={showStart}>
                <LocateFixedIcon />
              </CanvasButton>
              <CanvasButton
                label={isExpanded ? t("Exit full screen") : t("Full screen")}
                onClick={toggleExpanded}
              >
                {isExpanded ? <MinimizeIcon /> : <MaximizeIcon />}
              </CanvasButton>
            </div>
          </Panel>
          <Panel position="bottom-right" className="!m-2.5">
            <div className="flex items-center gap-3 rounded-lg border border-border bg-background/90 px-2.5 py-1 text-xs text-muted-foreground shadow-xs backdrop-blur">
              <span>{t(paths.length === 1 ? "1 path" : "{0} paths", paths.length)}</span>
              {paths.length > 0 ? <span>{t("{0} cover every arrow", covering.length)}</span> : null}
              {problems.length > 0 ? (
                <span className="flex items-center gap-1 text-warning-foreground">
                  <CircleAlertIcon className="size-3" />
                  {t(problems.length === 1 ? "1 problem" : "{0} problems", problems.length)}
                </span>
              ) : null}
            </div>
          </Panel>
        </ReactFlow>
      )}
      {selectedNode !== undefined || selectedEdge !== undefined ? (
        <aside
          className={cn(
            "absolute right-2.5 bottom-2.5 flex w-80 flex-col overflow-hidden rounded-xl border border-border bg-background shadow-lg",
            // Below the results controls, which stay at hand while a node is inspected.
            results.hasCases ? "top-14" : "top-2.5",
          )}
        >
          <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
            <span className="flex-1 text-xs font-medium text-muted-foreground">
              {selectedEdge !== undefined
                ? t("Arrow")
                : {
                    start: t("Start point"),
                    box: t("Box"),
                    decision: t("Decision"),
                    stop: t("Stop point"),
                    end: t("End"),
                  }[selectedNode!._tag]}
            </span>
            {isEditable ? (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={t("Delete")}
                onClick={removeSelection}
              >
                <Trash2Icon />
              </Button>
            ) : null}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("Close")}
              onClick={() => setSelection(null)}
            >
              <XIcon />
            </Button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3.5 py-3">
            {results.spots === null ? null : (
              <FlowSpotDetails
                results={results}
                spot={
                  selectedNode !== undefined
                    ? results.spots.nodes.get(selectedNode.id)
                    : results.spots.edges.get(selectedEdge!.id)
                }
              />
            )}
            {selectedNode !== undefined ? (
              <NodeInspector
                node={selectedNode}
                flow={flow}
                automations={automations.filter(({ id }) => automationIds.includes(id))}
                onChange={updateNode}
                onChangeEdge={updateEdge}
                disabled={disabled}
              />
            ) : (
              <EdgeInspector
                edge={selectedEdge!}
                flow={flow}
                onChange={updateEdge}
                disabled={disabled}
              />
            )}
          </div>
        </aside>
      ) : null}
    </div>
  );

  return (
    <div className="flex flex-col gap-2">
      {isExpanded ? (
        <>
          <div
            className="fixed inset-0 z-40 bg-black/20 backdrop-blur-xs"
            onClick={toggleExpanded}
          />
          <div className="flex h-[640px] items-center justify-center rounded-xl border border-dashed border-border text-xs text-muted-foreground">
            {t("Shown in full screen")}
          </div>
        </>
      ) : null}
      {canvas}
      {problems.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {problems.map((problem) => (
            <li key={JSON.stringify(problem)}>
              <button
                type="button"
                className="flex items-start gap-1.5 text-left text-xs text-warning-foreground hover:underline"
                onClick={() =>
                  "nodeId" in problem && setSelection({ kind: "node", id: problem.nodeId })
                }
              >
                <CircleAlertIcon className="mt-px size-3.5 shrink-0" />
                {describeProblem(problem, flow, t)}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <FlowCaseList
        results={results}
        highlighted={hoveredPath ?? pinnedPath}
        onHover={setHoveredPath}
        onPin={(path) => setPinnedPath(path === pinnedPath ? null : path)}
      />
      {/* While results are shown, their case list stands for the paths. */}
      {decoded !== null && paths.length > 0 && results.shown === null ? (
        <FlowPathList
          paths={paths}
          coveringPaths={covering}
          describe={(path) => getFlowPathCase(decoded, path).title}
          highlighted={hoveredPath ?? pinnedPath}
          onHover={setHoveredPath}
          onPin={(path) => setPinnedPath(path === pinnedPath ? null : path)}
        />
      ) : null}
      {paths.length > 0 && isEditable && savedFlow !== undefined ? (
        <FlowCasesDialog workflowId={workflowId} stepId={stepId} draft={savedFlow} />
      ) : null}
      <MermaidImportDialog
        isOpen={isImporting}
        hasFlow={flow.nodes.length > 0}
        onClose={() => setIsImporting(false)}
        onImport={(imported) => {
          setSelection(null);
          setSizes(new Map());
          hasShownStart.current = false;
          reshape(imported);
          setIsImporting(false);
        }}
      />
    </div>
  );
}

function CanvasButton({
  label,
  onClick,
  disabled = false,
  children,
}: {
  readonly label: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={label}
            onClick={onClick}
            disabled={disabled}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Every path through the flow as a list, those of the set that takes every arrow first: pointing
 * at one highlights it on the chart, choosing one keeps it highlighted.
 */
function FlowPathList({
  paths,
  coveringPaths,
  describe,
  highlighted,
  onHover,
  onPin,
}: {
  readonly paths: ReadonlyArray<FlowPath>;
  readonly coveringPaths: ReadonlyArray<FlowPath>;
  readonly describe: (path: FlowPath) => string;
  readonly highlighted: FlowPath | null;
  readonly onHover: (path: FlowPath | null) => void;
  readonly onPin: (path: FlowPath) => void;
}) {
  const t = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const ordered = [...coveringPaths, ...paths.filter((path) => !coveringPaths.includes(path))];
  return (
    <div className="flex flex-col gap-1.5">
      <Button size="xs" variant="ghost" className="w-fit" onClick={() => setIsOpen(!isOpen)}>
        {isOpen ? t("Hide paths") : t("Show paths")}
      </Button>
      {isOpen ? (
        <ol
          className="flex max-h-72 flex-col gap-0.5 overflow-y-auto rounded-lg border border-border p-1"
          onMouseLeave={() => onHover(null)}
        >
          {ordered.map((path, index) => (
            <li key={path.edgeIds.join(" ")}>
              <button
                type="button"
                className={cn(
                  "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent",
                  path === highlighted && "bg-accent",
                )}
                onMouseEnter={() => onHover(path)}
                onFocus={() => onHover(path)}
                onBlur={() => onHover(null)}
                onClick={() => onPin(path)}
              >
                <span className="w-5 shrink-0 text-right text-muted-foreground tabular-nums">
                  {index + 1}
                </span>
                <span className="flex-1">{describe(path)}</span>
                {coveringPaths.includes(path) ? (
                  <span className="shrink-0 rounded-sm bg-primary/8 px-1.5 py-0.5 text-primary">
                    {t("Covering")}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

function NodeInspector({
  node,
  flow,
  automations,
  onChange,
  onChangeEdge,
  disabled,
}: {
  readonly node: FlowNodeDraft;
  readonly flow: FlowDraft;
  readonly automations: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly onChange: (node: FlowNodeDraft) => void;
  readonly onChangeEdge: (edge: FlowEdgeDraft) => void;
  readonly disabled: boolean;
}) {
  const t = useTranslation();
  const outgoing = flow.edges.filter(({ from, isResume }) => from === node.id && isResume !== true);
  return (
    <>
      {node._tag === "decision" ? (
        <Field label={t("Question")} size="xs">
          <Textarea
            value={node.question}
            onChange={(event) => onChange({ ...node, question: event.target.value })}
            disabled={disabled}
          />
        </Field>
      ) : (
        <Field label={t("Title")} size="xs">
          <Textarea
            value={node.title}
            onChange={(event) => onChange({ ...node, title: event.target.value })}
            disabled={disabled}
          />
        </Field>
      )}
      {node._tag === "stop" ? (
        <Field label={t("Expected comment")} size="xs">
          <Input
            placeholder={t("Any comment")}
            value={node.comment ?? ""}
            onChange={(event) => {
              const { comment: _, ...rest } = node;
              onChange(event.target.value === "" ? rest : { ...rest, comment: event.target.value });
            }}
            disabled={disabled}
          />
          <p className="text-xs text-muted-foreground">
            {t(
              "A case ending here passes when the step is blocked with a comment containing this text.",
            )}
          </p>
        </Field>
      ) : null}
      {node._tag === "box" ? (
        <>
          <div className="flex gap-2">
            <Field label={t("Owner")} size="xs" className="min-w-0 flex-1">
              <Select
                value={node.automationId ?? ""}
                disabled={disabled}
                onValueChange={(automationId) => {
                  const { automationId: _, phase: __, ...rest } = node;
                  onChange(
                    typeof automationId === "string" && automationId !== ""
                      ? { ...rest, automationId }
                      : rest,
                  );
                }}
              >
                <SelectTrigger size="sm" aria-label={t("Owner")}>
                  <SelectValue>
                    {(id: string) =>
                      id === ""
                        ? t("Nobody yet")
                        : (automations.find((automation) => automation.id === id)?.title ??
                          t("Unavailable automation"))
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="">{t("Nobody yet")}</SelectItem>
                  {automations.map(({ id, title }) => (
                    <SelectItem key={id} value={id}>
                      {title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>
            {node.automationId !== undefined ? (
              <Field label={t("Phase")} size="xs" className="w-20">
                <Input
                  type="number"
                  min={1}
                  placeholder={t("Any")}
                  value={node.phase === undefined ? "" : String(node.phase)}
                  onChange={(event) => {
                    const { phase: _, ...rest } = node;
                    const phase = Number.parseInt(event.target.value, 10);
                    onChange(Number.isInteger(phase) && phase > 0 ? { ...rest, phase } : rest);
                  }}
                  disabled={disabled}
                />
              </Field>
            ) : null}
          </div>
          <div className="flex flex-col gap-2">
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-muted-foreground">{t("Outputs")}</span>
              <p className="text-xs text-muted-foreground">
                {t("The data this box must produce.")}
              </p>
            </div>
            <FieldsEditor
              fields={node.outputs ?? []}
              depth={0}
              areColumns={false}
              onChange={(outputs) => onChange({ ...node, outputs })}
              disabled={disabled}
            />
          </div>
        </>
      ) : null}
      {node._tag === "decision" && outgoing.length > 0 ? (
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-muted-foreground">{t("Answers")}</span>
          {outgoing.map((edge) => {
            const target = flow.nodes.find(({ id }) => id === edge.to);
            return (
              <Field
                key={edge.id}
                label={t("To “{0}”", target === undefined ? "" : nodeTitle(target).split("\n")[0])}
                size="xs"
              >
                <Input
                  placeholder={t("Yes, No…")}
                  value={edge.label ?? ""}
                  onChange={(event) => onChangeEdge(withLabel(edge, event.target.value))}
                  disabled={disabled}
                />
              </Field>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

const withLabel = (edge: FlowEdgeDraft, label: string): FlowEdgeDraft => {
  const { label: _, ...rest } = edge;
  return label === "" ? rest : { ...rest, label };
};

function EdgeInspector({
  edge,
  flow,
  onChange,
  disabled,
}: {
  readonly edge: FlowEdgeDraft;
  readonly flow: FlowDraft;
  readonly onChange: (edge: FlowEdgeDraft) => void;
  readonly disabled: boolean;
}) {
  const t = useTranslation();
  const title = (id: string) => {
    const node = flow.nodes.find((candidate) => candidate.id === id);
    return node === undefined ? "" : nodeTitle(node).split("\n")[0]!;
  };
  return (
    <>
      <p className="flex flex-col gap-0.5 text-sm leading-snug">
        <span>{t("From “{0}”", title(edge.from))}</span>
        <span>{t("To “{0}”", title(edge.to))}</span>
      </p>
      <Field label={t("Label")} size="xs">
        <Input
          placeholder={t("Yes, No…")}
          value={edge.label ?? ""}
          onChange={(event) => onChange(withLabel(edge, event.target.value))}
          autoFocus={!disabled && edge.label === undefined}
          disabled={disabled}
        />
      </Field>
      <label className="flex w-fit items-center gap-2 text-sm">
        <Switch
          size="sm"
          checked={edge.isResume === true}
          onCheckedChange={(isResume) => {
            const { isResume: _, ...rest } = edge;
            onChange(isResume ? { ...rest, isResume } : rest);
          }}
          disabled={disabled}
        />
        {t("Resumes after a stop")}
      </label>
      <p className="text-xs text-muted-foreground">
        {t("A resume arrow is a later attempt once someone acted on a stop; paths leave it out.")}
      </p>
    </>
  );
}

function MermaidImportDialog({
  isOpen,
  hasFlow,
  onClose,
  onImport,
}: {
  readonly isOpen: boolean;
  readonly hasFlow: boolean;
  readonly onClose: () => void;
  readonly onImport: (flow: FlowDraft) => void;
}) {
  const t = useTranslation();
  const [source, setSource] = useState("");
  const read = useMemo(() => {
    if (source.trim() === "") return null;
    const { flow, unread } = readMermaidFlow(source);
    return { flow, unread, issues: flow.nodes.length === 0 ? [] : getFlowDraftIssues(flow) };
  }, [source]);
  const imported =
    read !== null && read.flow.nodes.length > 0 && read.issues.length === 0 ? read.flow : null;
  return (
    <Dialog open={isOpen} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="sm:max-w-2xl" aria-label={t("Import Mermaid")}>
        <DialogHeader>
          <DialogTitle>{t("Import a Mermaid flowchart")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-2">
            <p className="text-sm text-muted-foreground">
              {t(
                "Paste a flowchart. Diamonds become decisions, a rounded node nothing leads to becomes the start, nodes of class stop become stops, other rounded nodes the end, and dotted arrows resume arrows.",
              )}
            </p>
            <Textarea
              className="min-h-64"
              placeholder={"flowchart TD\n  A([Documents uploaded]) --> B[Read them]"}
              value={source}
              onChange={(event) => setSource(event.target.value)}
            />
            {read !== null ? (
              <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                <p>
                  {read.flow.nodes.length === 0
                    ? t("No flowchart found.")
                    : t(
                        "{0} nodes and {1} arrows.",
                        read.flow.nodes.length,
                        read.flow.edges.length,
                      )}
                  {imported !== null && hasFlow ? ` ${t("It replaces the current flow.")}` : ""}
                </p>
                {read.issues.map((issue) => (
                  <p key={JSON.stringify(issue)} className="text-warning-foreground">
                    {describeProblem(issue, read.flow, t)}
                  </p>
                ))}
                {read.unread.length > 0 ? (
                  <div className="flex flex-col gap-0.5">
                    <p className="text-warning-foreground">
                      {t(
                        read.unread.length === 1
                          ? "1 line couldn't be read and is left out:"
                          : "{0} lines couldn't be read and are left out:",
                        read.unread.length,
                      )}
                    </p>
                    <pre className="max-h-24 overflow-auto rounded-md bg-muted px-2 py-1 font-mono text-xs whitespace-pre-wrap">
                      {read.unread.join("\n")}
                    </pre>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button
            disabled={imported === null}
            onClick={() => imported !== null && onImport(imported)}
          >
            {t("Import")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
