import {
  Background,
  BackgroundVariant,
  type Connection,
  Controls,
  type FinalConnectionState,
  type InternalNode,
  type NodeChangeset,
  ReactFlow,
  useReactFlow,
} from "@xyflow/react";
import { type MouseEvent as ReactMouseEvent, useMemo, useRef } from "react";

import { type Blueprint, findState, getPins, getStatePath, getTag } from "../model/blueprint.ts";
import { addState, connect, findTrigger } from "../model/editBlueprint.ts";
import type { Problem } from "../model/findProblems.ts";
import { type ActorView, getChildActor } from "../run/trace.ts";
import { editDraft, moveStates, openActor, remember, select, type Selection } from "../store.ts";
import {
  clampToContainer,
  layoutStates,
  measureStates,
  type Point,
  type Positions,
} from "./geometry.ts";
import { NEW_PIN, StateCard, type StateNode } from "./StateCard.tsx";
import { Wire, type WireEdge } from "./Wire.tsx";

const nodeTypes = { state: StateCard };
const edgeTypes = { wire: Wire };

/** The innermost state under a point on screen. */
function findStateAt(blueprint: Blueprint, { x, y }: Point) {
  const id = document
    .elementsFromPoint(x, y)
    .flatMap((element) => element.closest<HTMLElement>(".react-flow__node")?.dataset.id ?? [])[0];
  return id === undefined ? undefined : findState(blueprint, id);
}

export function Canvas({
  blueprint,
  placed,
  isEditable,
  selection,
  problems,
  actor,
  view,
  isLive,
  hasStopped,
  step,
  canOpenProgram,
  onSend,
}: {
  readonly blueprint: Blueprint;
  readonly placed: Positions | undefined;
  readonly isEditable: boolean;
  readonly selection: Selection | null;
  readonly problems: readonly Problem[];
  readonly actor: string;
  readonly view: ActorView | undefined;
  readonly isLive: boolean;
  readonly hasStopped: boolean;
  /** The frame on screen, which tells one pass over a wire from the next. */
  readonly step: number | undefined;
  readonly canOpenProgram: (program: string) => boolean;
  readonly onSend: (message: string) => void;
}) {
  const reactFlow = useReactFlow<StateNode, WireEdge>();
  const arranged = useMemo(() => layoutStates(blueprint, isEditable), [blueprint, isEditable]);
  const { positions, sizes } = useMemo(() => {
    const positions = Object.fromEntries(
      blueprint.states.map(({ id }) => [
        id,
        clampToContainer(blueprint, id, placed?.[id] ?? arranged[id]!, isEditable),
      ]),
    );
    return { positions, sizes: measureStates(blueprint, positions, isEditable) };
  }, [arranged, blueprint, isEditable, placed]);

  const paths = new Map(blueprint.states.map(({ id }) => [id, getStatePath(blueprint, id)]));
  const troubled = new Set(problems.map(({ state }) => state));
  const initials = new Set([
    blueprint.initial,
    ...blueprint.states.flatMap(({ initial }) => initial ?? []),
  ]);

  const nodes = blueprint.states.map((state): StateNode => {
    const size = sizes.get(state.id)!;
    return {
      id: state.id,
      type: "state",
      position: positions[state.id]!,
      ...size,
      measured: size,
      ...(state.parent !== null && { parentId: state.parent }),
      selected: selection?.type === "state" && selection.id === state.id,
      data: {
        state,
        ...getPins(blueprint, state),
        isInitial: initials.has(state.id),
        isEditable,
        hasProblem: troubled.has(state.id),
        view: view?.state === paths.get(state.id) ? view : undefined,
        isAroundActive: view?.state.startsWith(`${paths.get(state.id)}/`) === true,
        isLive,
        hasStopped,
        onSend,
        onOpenProgram: (program) =>
          canOpenProgram(program) ? () => openActor(getChildActor(actor, program)) : undefined,
      },
    };
  });

  const getAbsolute = (id: string): Point => {
    const { parent } = findState(blueprint, id);
    const { x, y } = positions[id]!;
    if (parent === null) return { x, y };
    const origin = getAbsolute(parent);
    return { x: origin.x + x, y: origin.y + y };
  };
  const boxes = new Map(
    blueprint.states.map(({ id }) => [id, { ...getAbsolute(id), ...sizes.get(id)! }]),
  );
  /** The cards a wire has to go around: all but the ones it connects and what's around those. */
  const getObstacles = (from: string, to: string) => {
    const getLineage = (id: string | null): readonly string[] =>
      id === null ? [] : [id, ...getLineage(findState(blueprint, id).parent)];
    const own = new Set([...getLineage(from), ...getLineage(to)]);
    return blueprint.states.flatMap(({ id }) => (own.has(id) ? [] : [boxes.get(id)!]));
  };
  let count = 0;
  const edges = blueprint.transitions.flatMap((transition) => {
    const { id, from, on, branches } = transition;
    const tag = getTag(blueprint, from, on);
    return branches.map(({ to }, index): WireEdge => {
      const isTaken =
        view?.lastMove?.tag === tag &&
        view.lastMove.from === paths.get(from) &&
        view.lastMove.to === paths.get(to);
      return {
        id: `${id}/${index}`,
        type: "wire",
        source: from,
        sourceHandle: tag,
        target: to,
        targetHandle: "in",
        selected: selection?.type === "transition" && selection.id === id,
        data: {
          on,
          pulse: isTaken ? step : undefined,
          ends: [boxes.get(from)!, boxes.get(to)!],
          obstacles: getObstacles(from, to),
          // Wires that go the same way around stay apart.
          offset: (count++ % 4) * 5,
        },
      };
    });
  });

  const onNodesChange = (changes: NodeChangeset<StateNode>) => {
    const moved = changes
      .getByType("position")
      .flatMap(({ id, position }) => (position ? [[id, position] as const] : []));
    if (moved.length > 0) moveStates(Object.fromEntries(moved));
  };

  // Dropping a wire on the card it left also clicks that card, which must not take the selection.
  const wiredAt = useRef(0);
  const connectPin = (blueprint: Blueprint, from: string, tag: string, to: string) =>
    connect(blueprint, from, tag === NEW_PIN ? undefined : findTrigger(blueprint, from, tag), to);
  const wire = (from: string, tag: string, to: string) => {
    wiredAt.current = performance.now();
    let created = "";
    editDraft((blueprint) => {
      const result = connectPin(blueprint, from, tag, to);
      created = result.id;
      return result.blueprint;
    });
    select({ type: "transition", id: created });
  };
  const onConnect = ({ source, sourceHandle, target }: Connection) => {
    if (sourceHandle) wire(source, sourceHandle, target);
  };

  /** Adds a state where the pointer is, inside the container it points at. */
  const addStateAt = (
    pointer: Point,
    use: (blueprint: Blueprint, id: string) => Blueprint = (blueprint) => blueprint,
  ) => {
    const parent = findStateAt(blueprint, pointer)?.id ?? null;
    const origin = parent === null ? { x: 0, y: 0 } : boxes.get(parent)!;
    const { x, y } = reactFlow.screenToFlowPosition(pointer);
    let created = "";
    editDraft((blueprint) => {
      const result = addState(blueprint, parent);
      created = result.id;
      return use(result.blueprint, created);
    });
    moveStates({ [created]: { x: x - origin.x, y: y - origin.y - 18 } });
    return created;
  };

  // A wire dropped on nothing makes the state it should lead to.
  const onConnectEnd = (
    event: MouseEvent | TouchEvent,
    { fromNode, fromHandle, toNode }: FinalConnectionState<InternalNode>,
  ) => {
    if (!(event instanceof MouseEvent) || !fromNode || !fromHandle?.id) return;
    if (fromHandle.type !== "source" || toNode) return;
    const pointer = { x: event.clientX, y: event.clientY };
    const { id: from } = fromNode;
    const { id: tag } = fromHandle;
    const dropped = findStateAt(blueprint, pointer);
    // A container takes a wire on its header. Its body is where new states go.
    const isOnHeader = document
      .elementsFromPoint(pointer.x, pointer.y)
      .some((element) => element.closest(".react-flow__node header"));
    if (dropped && (dropped.initial === undefined || isOnHeader)) {
      wire(from, tag, dropped.id);
      return;
    }
    const target = addStateAt(
      pointer,
      (blueprint, id) => connectPin(blueprint, from, tag, id).blueprint,
    );
    select({ type: "state", id: target });
  };
  const onDoubleClick = ({ target, clientX, clientY }: ReactMouseEvent) => {
    if (!isEditable || !(target instanceof Element)) return;
    if (!target.closest(".react-flow__pane, .react-flow__node")) return;
    const pointer = { x: clientX, y: clientY };
    const state = findStateAt(blueprint, pointer);
    if (!state || state.initial !== undefined) select({ type: "state", id: addStateAt(pointer) });
  };

  return (
    <div className="h-full w-full" onDoubleClick={onDoubleClick}>
      <ReactFlow<StateNode, WireEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStart={remember}
        onConnect={onConnect}
        onConnectEnd={onConnectEnd}
        onNodeClick={({ timeStamp }, { id }) => {
          if (timeStamp - wiredAt.current > 50) select({ type: "state", id });
        }}
        onEdgeClick={(_, { id }) =>
          select({ type: "transition", id: id.slice(0, id.lastIndexOf("/")) })
        }
        onPaneClick={() => select(null)}
        nodesConnectable={isEditable}
        deleteKeyCode={null}
        zoomOnDoubleClick={false}
        connectionRadius={40}
        connectionLineStyle={{ stroke: "var(--color-live)", strokeWidth: 3 }}
        minZoom={0.2}
        maxZoom={1.75}
        fitView
        fitViewOptions={{ padding: "56px", maxZoom: 1.1 }}
        proOptions={{ hideAttribution: true }}
      >
        <Background
          id="fine"
          variant={BackgroundVariant.Lines}
          gap={16}
          color="var(--color-grid)"
        />
        <Background
          id="coarse"
          variant={BackgroundVariant.Lines}
          gap={128}
          color="var(--color-grid-strong)"
        />
        <Controls showInteractive={false} className="overflow-hidden rounded border border-line" />
      </ReactFlow>
    </div>
  );
}
