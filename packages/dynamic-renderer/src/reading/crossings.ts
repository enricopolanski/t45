import type { Box, Placed } from "./layout.ts";

type Line = { readonly id: string; readonly from: Point; readonly to: Point };
type Point = { readonly x: number; readonly y: number };

/** Lines this close only touch, such as two that leave from the same point. */
const TOUCH = 1.5;

const spanOf = (axis: "x" | "y", { from, to }: Line) =>
  [Math.min(from[axis], to[axis]), Math.max(from[axis], to[axis])] as const;
const isBetween = (value: number, [low, high]: readonly [number, number]) =>
  value > low + TOUCH && value < high - TOUCH;

function cross(one: Line, other: Line) {
  const isFlat = (line: Line) => Math.abs(line.from.y - line.to.y) < TOUCH;
  if (isFlat(one) === isFlat(other)) return false;
  const [flat, upright] = isFlat(one) ? [one, other] : [other, one];
  return (
    isBetween(upright.from.x, spanOf("x", flat)) && isBetween(flat.from.y, spanOf("y", upright))
  );
}

function runsThrough(line: Line, { x, y, width, height }: Box) {
  const [left, right] = spanOf("x", line);
  const [top, bottom] = spanOf("y", line);
  return (
    right > x + TOUCH && left < x + width - TOUCH && bottom > y + TOUCH && top < y + height - TOUCH
  );
}

/**
 * What makes the arrows of a drawing hard to follow, in words: two that cross, and one that runs
 * through a box or through the words on another. Arrows that share a line share its points. `outer`
 * are the boxes that hold others: arrows go in and out of those.
 */
export function findCrossings({ boxes, routes }: Placed, outer: ReadonlySet<string | null>) {
  const drawn = [...new Map([...routes].map(([id, { points }]) => [points, id]))];
  const lines = drawn.flatMap(([points, id]) =>
    points.slice(1).map((to, index): Line => ({ id, from: points[index]!, to })),
  );
  const words = [...routes].flatMap(([id, { points, label }]) =>
    label ? [{ id, label, points }] : [],
  );
  return [
    ...lines.flatMap((one, index) =>
      lines
        .slice(index + 1)
        .flatMap((other) =>
          other.id !== one.id && cross(one, other) ? [`${one.id} crosses ${other.id}`] : [],
        ),
    ),
    ...lines.flatMap((line) => [
      ...[...boxes].flatMap(([id, box]) =>
        !outer.has(id) && runsThrough(line, box) ? [`${line.id} runs through ${id}`] : [],
      ),
      ...words.flatMap(({ id, label, points }) =>
        routes.get(line.id)!.points !== points && runsThrough(line, label)
          ? [`${line.id} runs through the words of ${id}`]
          : [],
      ),
    ]),
  ];
}
