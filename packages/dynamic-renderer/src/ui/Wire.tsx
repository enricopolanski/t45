import { BaseEdge, type Edge, type EdgeProps } from "@xyflow/react";

import type { Trigger } from "../model/blueprint.ts";
import { type Box, findLane, type Point, REACH } from "./geometry.ts";

export type WireEdge = Edge<{
  readonly on: Trigger;
  /** Set on the wire the actor took last, and new for every time it takes it. */
  readonly pulse: number | undefined;
  /** The cards it connects. */
  readonly ends: readonly Box[];
  /** The other cards, which it goes around. */
  readonly obstacles: readonly Box[];
  readonly offset: number;
}>;

const RADIUS = 12;

/** Straight runs through the points, with rounded corners. */
function roundCorners([start, ...points]: readonly [Point, ...Point[]]) {
  let path = `M ${start.x} ${start.y}`;
  points.forEach((corner, index) => {
    const next = points[index + 1];
    const previous = points[index - 1] ?? start;
    if (!next) {
      path += ` L ${corner.x} ${corner.y}`;
      return;
    }
    const approach = (point: Point) => {
      const length = Math.hypot(point.x - corner.x, point.y - corner.y) || 1;
      const share = Math.min(RADIUS, length / 2) / length;
      return `${corner.x + (point.x - corner.x) * share} ${corner.y + (point.y - corner.y) * share}`;
    };
    path += ` L ${approach(previous)} Q ${corner.x} ${corner.y} ${approach(next)}`;
  });
  return path;
}

function makePath(from: Point, to: Point, lane: number | undefined) {
  if (lane === undefined) {
    const bend = Math.max(40, (to.x - from.x) * 0.5);
    return `M ${from.x} ${from.y} C ${from.x + bend} ${from.y} ${to.x - bend} ${to.y} ${to.x} ${to.y}`;
  }
  const right = from.x + REACH;
  const left = to.x - REACH;
  return roundCorners([
    from,
    { x: right, y: from.y },
    { x: right, y: lane },
    { x: left, y: lane },
    { x: left, y: to.y },
    to,
  ]);
}

const colors = {
  message: "var(--color-wire)",
  outcome: "var(--color-program)",
  completion: "var(--color-program)",
  failure: "var(--color-fail)",
} satisfies Record<Trigger["type"], string>;

export function Wire({ sourceX, sourceY, targetX, targetY, data, selected }: EdgeProps<WireEdge>) {
  if (!data) return null;
  const { on, pulse, ends, obstacles, offset } = data;
  const from = { x: sourceX, y: sourceY };
  const to = { x: targetX, y: targetY };
  const lane = findLane(from, to, ends, obstacles);
  const path = makePath(from, to, lane && lane + offset);
  const isLit = pulse !== undefined;
  return (
    <>
      <BaseEdge
        path={path}
        interactionWidth={16}
        style={{
          stroke: isLit ? "var(--color-live)" : selected ? "var(--color-ink)" : colors[on.type],
          strokeWidth: isLit || selected ? 3 : 2,
          opacity: isLit || selected ? 1 : 0.75,
        }}
      />
      {isLit ? (
        <g key={pulse}>
          <path
            d={path}
            pathLength={1}
            fill="none"
            stroke="var(--color-live)"
            strokeWidth={7}
            strokeOpacity={0.35}
            strokeDasharray="1 1"
            className="animate-trail"
          />
          <circle
            r={6}
            fill="#fff"
            stroke="var(--color-live)"
            strokeWidth={3}
            className="animate-travel"
            style={{ offsetPath: `path("${path}")` }}
          />
        </g>
      ) : null}
    </>
  );
}
