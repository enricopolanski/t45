import dagre from "@dagrejs/dagre";

import { type Blueprint, type BlueprintState, getChildren, getPins } from "../model/blueprint.ts";

export type Point = { readonly x: number; readonly y: number };
export type Size = { readonly width: number; readonly height: number };
export type Box = Point & Size;
/** Where states are, relative to their parent, by state id. */
export type Positions = Readonly<Record<string, Point>>;

// Cards have fixed row heights, so a chart can be laid out without measuring it first.
export const HEADER = 38;
export const FIELD_ROW = 20;
export const PIN_ROW = 26;
const FIELDS_PADDING = 12;
const PINS_PADDING = 8;
const CONTAINER_PADDING = 24;

/** How far a wire goes straight out of a pin before it turns. */
export const REACH = 26;
const CLEARANCE = 22;

/**
 * The height at which a wire can pass the cards between its pins, or nothing when it can go
 * straight to a pin on its right.
 */
export function findLane(
  from: Point,
  to: Point,
  ends: readonly Box[],
  obstacles: readonly Box[],
): number | undefined {
  const isForward = to.x > from.x + REACH;
  const [left, right] = isForward ? [from.x, to.x] : [to.x - REACH, from.x + REACH];
  const passed = (isForward ? obstacles : [...ends, ...obstacles]).filter(
    ({ x, width }) => x < right && x + width > left,
  );
  const isFree = (height: number) =>
    passed.every((box) => height < box.y - 4 || height > box.y + box.height + 4);
  if (isForward) {
    const isInTheWay = ({ x, y, width, height }: Box) =>
      [x, x + width / 2, x + width].some((at) => {
        const share = Math.min(Math.max((at - from.x) / (to.x - from.x), 0), 1);
        const passing = from.y + (to.y - from.y) * share * share * (3 - 2 * share);
        return passing > y && passing < y + height;
      });
    if (!passed.some(isInTheWay)) return undefined;
  }
  const getDetour = (height: number) => Math.abs(height - from.y) + Math.abs(height - to.y);
  return passed
    .flatMap(({ y, height }) => [y - CLEARANCE, y + height + CLEARANCE])
    .filter(isFree)
    .toSorted((a, b) => getDetour(a) - getDetour(b))[0];
}

function countRows(blueprint: Blueprint, state: BlueprintState) {
  const { exits, programs } = getPins(blueprint, state);
  return programs.reduce((rows, { pins }) => rows + 1 + pins.length, exits.length);
}

function getHeaderHeight(blueprint: Blueprint, state: BlueprintState, isEditable: boolean) {
  const isCompound = state.initial !== undefined;
  const rows = countRows(blueprint, state) + (isEditable && !isCompound && !state.isFinal ? 1 : 0);
  return (
    HEADER +
    (state.fields.length > 0 ? state.fields.length * FIELD_ROW + FIELDS_PADDING : 0) +
    (rows > 0 ? rows * PIN_ROW + PINS_PADDING : 0)
  );
}

function getCardWidth(blueprint: Blueprint, state: BlueprintState) {
  const { exits, programs } = getPins(blueprint, state);
  const pins = [...exits, ...programs.flatMap(({ pins }) => pins)].map(({ on, tag }) => {
    if (on.type === "message") return tag.length + (on.after?.length ?? 0) + (on.after ? 4 : 0);
    return on.type === "outcome" ? on.outcome.length + 2 : 12;
  });
  const longest = Math.max(
    state.name.length * 1.2 + 8,
    ...state.fields.map(({ name, type }) => name.length + type.length + 2),
    ...programs.map(({ program }) => program.name.length + 12),
    ...pins.map((length) => length + 4),
  );
  return Math.min(Math.max(longest * 7.5 + 24, 190), 360);
}

/** Keeps a nested state below its container's own header and pins. */
export function clampToContainer(
  blueprint: Blueprint,
  id: string,
  { x, y }: Point,
  isEditable: boolean,
): Point {
  const parent = blueprint.states.find((state) => state.id === id)?.parent;
  const container = blueprint.states.find((state) => state.id === parent);
  if (!container) return { x, y };
  const top = getHeaderHeight(blueprint, container, isEditable) + 8;
  return { x: Math.max(x, CONTAINER_PADDING), y: Math.max(y, top) };
}

export function measureStates(blueprint: Blueprint, positions: Positions, isEditable: boolean) {
  const sizes = new Map<string, Size>();
  function measure(state: BlueprintState): Size {
    const header = getHeaderHeight(blueprint, state, isEditable);
    const size = { width: getCardWidth(blueprint, state), height: header };
    for (const child of getChildren(blueprint, state.id)) {
      const { width, height } = measure(child);
      const { x, y } = positions[child.id] ?? { x: 0, y: 0 };
      size.width = Math.max(size.width, x + width + CONTAINER_PADDING);
      size.height = Math.max(size.height, y + height + CONTAINER_PADDING);
    }
    sizes.set(state.id, size);
    return size;
  }
  getChildren(blueprint, null).forEach(measure);
  return sizes;
}

/**
 * Lays each container out on its own, innermost first, left to right. A wire that crosses
 * containers counts as one between the siblings that hold its ends.
 */
export function layoutStates(blueprint: Blueprint, isEditable: boolean): Positions {
  const positions: Record<string, Point> = {};
  const parents = new Map(blueprint.states.map(({ id, parent }) => [id, parent]));
  function liftTo(container: string | null, id: string): string | undefined {
    const parent = parents.get(id);
    if (parent === undefined) return undefined;
    if (parent === container) return id;
    return parent === null ? undefined : liftTo(container, parent);
  }
  function layout(container: BlueprintState | null) {
    const children = getChildren(blueprint, container?.id ?? null);
    children.forEach((child) => layout(child));
    if (children.length === 0) return;
    const sizes = measureStates(blueprint, positions, isEditable);
    const graph = new dagre.graphlib.Graph();
    graph.setGraph({ rankdir: "LR", nodesep: 44, ranksep: 84 });
    graph.setDefaultEdgeLabel(() => ({}));
    for (const { id } of children) graph.setNode(id, { ...sizes.get(id)! });
    for (const { from, branches } of blueprint.transitions) {
      for (const { to } of branches) {
        const source = liftTo(container?.id ?? null, from);
        const target = liftTo(container?.id ?? null, to);
        if (source && target && source !== target) graph.setEdge(source, target);
      }
    }
    dagre.layout(graph);
    const top = container ? getHeaderHeight(blueprint, container, isEditable) + 16 : 0;
    const left = container ? CONTAINER_PADDING : 0;
    for (const { id } of children) {
      const { x, y, width, height } = graph.node(id);
      positions[id] = { x: left + x - width / 2, y: top + y - height / 2 };
    }
  }
  layout(null);
  return positions;
}
