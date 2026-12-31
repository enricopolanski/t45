import { type CSSProperties, type ReactNode, useEffect, useMemo, useState } from "react";

import type { Blueprint, ProgramImplementation } from "../model/blueprint.ts";
import {
  type Card,
  type Link,
  makeOutline,
  makePicture,
  type Picture,
  type Row,
  type Style,
} from "./graph.ts";
import {
  type Box,
  footOf,
  getHeadLines,
  getQuestionLines,
  headOf,
  OPEN_FAILURE,
  HEADER,
  layout,
  type Placed,
  ROW,
  rowTop,
  sizeOf,
} from "./layout.ts";
import { getProgramLook } from "./programLooks.ts";

const ink = "#1f2933";
const colors = {
  message: "#2458b8",
  timer: "#7a5a00",
  answer: "#0f7a64",
  stop: "#b3432f",
  join: "#5b4bb0",
  program: "#0f7a64",
  question: "#8a3fa0",
  option: "#8a3fa0",
} satisfies Record<Row["kind"], string>;

const back = "#a35200";

const RADIUS = 8;
function toPath(points: readonly { x: number; y: number }[]) {
  const [start, ...rest] = points;
  if (!start) return "";
  let path = `M ${start.x} ${start.y}`;
  rest.forEach((corner, index) => {
    const next = rest[index + 1];
    const previous = rest[index - 1] ?? start;
    if (!next) {
      path += ` L ${corner.x} ${corner.y}`;
      return;
    }
    const approach = (point: { x: number; y: number }) => {
      const length = Math.hypot(point.x - corner.x, point.y - corner.y) || 1;
      const share = Math.min(RADIUS, length / 2) / length;
      return `${corner.x + (point.x - corner.x) * share} ${corner.y + (point.y - corner.y) * share}`;
    };
    path += ` L ${approach(previous)} Q ${corner.x} ${corner.y} ${approach(next)}`;
  });
  return path;
}

/** The depths at which a line runs past a row, from the question above it to its last answer. */
function guidesOf(rows: readonly Row[], index: number) {
  const row = rows[index]!;
  if (row.kind !== "question" && row.kind !== "option") return [];
  return Array.from({ length: row.depth }, (_, depth) => depth).filter((depth) => {
    if (depth === row.depth - 1) return true;
    const next = rows.slice(index + 1).find((other) => other.depth <= depth + 1);
    return next !== undefined && next.depth === depth + 1 && next.kind === "option";
  });
}

/** An arrow that a run took: every branch to where it went. */
type Taken = { readonly transition: string; readonly branches: readonly number[] };
/** Where a run stands, and the way it came. */
export type Standing = {
  readonly active: ReadonlySet<string>;
  /** The arrow it took last. */
  readonly last?: Taken | undefined;
  /** Every arrow it took. */
  readonly taken?: readonly Taken[];
  /** How often it came to each step. */
  readonly visits?: ReadonlyMap<string, number>;
  /** The active steps where somebody or something is at work, and those where work went wrong. */
  readonly working?: ReadonlySet<string>;
  readonly failed?: ReadonlySet<string>;
};
const live = "#e07b00";
const wentWrong = "#b3432f";
/** Where a run has been. */
const past = "#dba45c";
export const pointed = "#2458b8";
/** The rows a run went through. In a drawing with questions, that is each answer it gave. */
function findTaken({ cards, links }: Picture, taken: Taken | undefined) {
  if (taken === undefined) return new Set<string>();
  const { transition, branches } = taken;
  const isTaken = (branch: number | undefined) => branch !== undefined && branches.includes(branch);
  return new Set([
    ...cards
      .flatMap(({ rows }) => rows)
      .flatMap(({ id }) =>
        id === transition || branches.some((branch) => id === `${transition}/${branch}`)
          ? [id]
          : [],
      ),
    ...links
      .filter(
        (link) =>
          link.transition === transition && (link.open?.some(isTaken) ?? isTaken(link.branch)),
      )
      .map(({ row }) => row),
  ]);
}

function CardView({
  card,
  box,
  standing,
  isPointed,
  taken,
  pointedRows,
  onPoint,
  onPointTitle,
  onFollow,
  onShowProgram,
  onShowStep,
}: {
  readonly card: Card;
  readonly box: Box;
  readonly standing: Standing | undefined;
  /** The row under the mouse leads here. */
  readonly isPointed: boolean;
  readonly taken: ReadonlySet<string>;
  readonly pointedRows: ReadonlySet<string>;
  readonly onPoint: (row: Row | undefined) => void;
  readonly onPointTitle: (isPointed: boolean) => void;
  readonly onFollow: (to: string) => void;
  readonly onShowProgram: ((state: string) => void) | undefined;
  readonly onShowStep: ((state: string) => void) | undefined;
}) {
  const visits = standing?.visits?.get(card.id) ?? 0;
  const isWorking = standing?.working?.has(card.id) === true;
  const ring = standing?.failed?.has(card.id)
    ? wentWrong
    : standing?.active.has(card.id)
      ? live
      : undefined;
  if (card.kind === "decision") {
    const { width, height } = box;
    return (
      <div
        data-card={card.id}
        className="absolute"
        style={{ left: box.x, top: box.y, width, height }}
      >
        <svg className="absolute overflow-visible" width={width} height={height}>
          <polygon
            points={`${width / 2},1 ${width - 1},${height / 2} ${width / 2},${height - 1} 1,${height / 2}`}
            fill="#f8effb"
            stroke={isPointed ? pointed : colors.question}
            strokeWidth={isPointed ? 3 : 1.5}
          />
        </svg>
        <div
          className="absolute inset-0 flex flex-col items-center justify-center text-center"
          style={{ fontSize: 12, lineHeight: "16px", whiteSpace: "pre", color: colors.question }}
        >
          {getQuestionLines(card.title).join("\n")}
        </div>
      </div>
    );
  }
  if (card.kind === "name")
    return (
      <div
        data-card={card.id}
        className="absolute rounded text-center whitespace-nowrap"
        onClick={() => card.to !== undefined && onFollow(card.to)}
        style={{
          left: box.x,
          top: box.y,
          width: box.width,
          height: box.height,
          cursor: "pointer",
          fontSize: 12,
          lineHeight: `${box.height}px`,
          background: card.isBack ? "#fdeeda" : "#e9edf2",
          color: card.isBack ? back : "#3e4c59",
        }}
      >
        {card.title}
      </div>
    );
  const isBox = card.kind === "group" || card.kind === "parallel";
  const isDecision = false;
  const said = isDecision ? [] : getHeadLines(card, sizeOf(card).width);
  return (
    <div
      data-card={card.id}
      className="absolute"
      onClick={onShowStep && (() => onShowStep(card.id))}
      style={{
        left: box.x,
        top: box.y,
        width: box.width,
        height: box.height,
        cursor: onShowStep && "pointer",
        color: ink,
        background: isDecision
          ? "#f8effb"
          : isBox
            ? "rgb(100 116 139 / 6%)"
            : card.isEnd
              ? "#eef1f4"
              : "#fff",
        border: isDecision
          ? "1.5px solid transparent"
          : card.kind === "group"
            ? "1.5px solid #d5dbe2"
            : `1.5px ${isBox ? "dashed" : "solid"} ${visits > 0 ? past : card.isEnd ? "#7b8794" : "#9aa5b1"}`,
        borderRadius: isDecision ? 16 : 10,
        boxShadow: isPointed
          ? `0 0 0 3px ${pointed}`
          : ring !== undefined
            ? `0 0 0 ${isBox ? 1.5 : 3}px ${ring}`
            : isBox || isDecision
              ? "none"
              : "0 1px 2px rgb(0 0 0 / 12%)",
      }}
    >
      {isWorking ? (
        <span
          className="pointer-events-none absolute -inset-1.5 rounded-[14px] motion-safe:animate-pulse"
          style={{ boxShadow: `0 0 0 5px ${live}59` }}
        />
      ) : null}
      {visits > 1 ? (
        <span
          className="absolute rounded-full px-1.5"
          style={{ top: -10, right: 10, background: past, color: "#fff", fontSize: 11 }}
        >
          {visits}×
        </span>
      ) : null}
      <div
        style={{
          height: isDecision ? undefined : headOf(card, sizeOf(card).width),
          borderBottom:
            card.rows.length > footOf(card) && !isDecision ? "1px solid #e4e7eb" : undefined,
        }}
      >
        <div
          className="flex items-center gap-2 px-3"
          onMouseEnter={() => onPointTitle(true)}
          onMouseLeave={() => onPointTitle(false)}
          style={{
            height: isDecision ? box.height - card.rows.length * ROW - 4 : HEADER,
            fontWeight: isDecision ? 400 : 650,
            fontSize: isDecision ? 13 : 15,
            color: isDecision ? colors.question : undefined,
            lineHeight: "16px",
            justifyContent: isDecision ? "center" : "flex-start",
            textAlign: isDecision ? "center" : "left",
          }}
        >
          {card.isStart && card.parent === null ? (
            <span
              className="rounded-full px-1.5"
              style={{ background: "#1f9d55", color: "#fff", fontSize: 11, lineHeight: "16px" }}
            >
              start
            </span>
          ) : card.isStart ? (
            <span
              className="rounded-full px-1.5"
              style={{
                border: "1px solid #1f9d55",
                color: "#13703b",
                fontSize: 11,
                lineHeight: "14px",
                fontWeight: 400,
              }}
            >
              first
            </span>
          ) : null}
          {onShowStep ? (
            // A click on it is one on the card.
            <button type="button" aria-label={`Show ${card.title}`}>
              {card.title}
            </button>
          ) : (
            card.title
          )}
          {card.note ? (
            <span
              className={isBox ? undefined : "ml-auto"}
              style={{ fontWeight: 400, fontSize: 12, color: "#616e7c" }}
            >
              {card.note}
            </span>
          ) : null}
          {card.isEnd && !isDecision ? (
            <span className="ml-auto" style={{ fontWeight: 400, fontSize: 11, color: "#616e7c" }}>
              end
            </span>
          ) : null}
        </div>
        {said.map((line, index) => (
          <div
            key={index}
            className="px-3 whitespace-nowrap"
            style={{
              fontSize: 12,
              lineHeight: "16px",
              color: "#616e7c",
              marginTop: index === 0 ? -4 : 0,
            }}
          >
            {line}
          </div>
        ))}
      </div>
      {card.does ? (
        <div
          className="px-3 whitespace-nowrap"
          style={{
            borderTop: "1px solid #e4e7eb",
            paddingTop: 3,
            paddingBottom: 5,
            fontSize: 12,
            lineHeight: "16px",
          }}
        >
          {card.does.map(({ title, by }) => (
            <div key={title} className="flex items-center gap-1">
              <span style={{ color: "#7b8794" }}>do /</span>
              {onShowProgram ? (
                <button
                  type="button"
                  aria-label={`Look into ${title}`}
                  className="underline decoration-dotted underline-offset-2 hover:decoration-solid"
                  onClick={() => onShowProgram(card.id)}
                >
                  {title}
                </button>
              ) : (
                title
              )}
              {onShowProgram || by ? <ProgramIcon by={by} /> : null}
            </div>
          ))}
          {card.isFailureOpen ? <div style={{ color: "#7b8794" }}>{OPEN_FAILURE}</div> : null}
        </div>
      ) : null}
      {card.rows.map((row, index) => (
        <div
          key={row.id}
          className="absolute right-0 left-0 flex items-center"
          onMouseEnter={() => onPoint(row)}
          onMouseLeave={() => onPoint(undefined)}
          onClick={() => row.to !== undefined && onFollow(row.to)}
          style={{
            cursor: row.to === undefined ? undefined : "pointer",
            top: rowTop(card, index, box.height) - 1.5,
            height: ROW,
            paddingLeft: 12 + row.depth * 14,
            paddingRight: 14,
            fontSize: 13,
            color: colors[row.kind],
            background: taken.has(row.id)
              ? "#fff0d9"
              : pointedRows.has(row.id)
                ? "#e3ecfb"
                : row.kind === "program"
                  ? "#e6f5f1"
                  : undefined,
            justifyContent:
              isDecision && !card.rows.some(({ note }) => note) ? "flex-end" : "flex-start",
            whiteSpace: "nowrap",
          }}
        >
          {guidesOf(card.rows, index).map((depth) => (
            <span
              key={depth}
              className="absolute"
              style={{
                left: 12 + depth * 14 + 4,
                top: 0,
                height:
                  card.rows[index + 1] && guidesOf(card.rows, index + 1).includes(depth)
                    ? ROW
                    : ROW / 2,
                // A question stands on the line its answers branch off from.
                width: depth === row.depth - 1 && row.kind === "option" ? 7 : 1,
                borderLeft: "1px solid #d3bfdc",
                borderBottom:
                  depth === row.depth - 1 &&
                  row.kind === "option" &&
                  !(card.rows[index + 1] && guidesOf(card.rows, index + 1).includes(depth))
                    ? "1px solid #d3bfdc"
                    : undefined,
              }}
            />
          ))}
          {row.kind === "program" ? <span style={{ width: 18, flex: "none" }}>⚙</span> : null}
          {row.kind === "program" && onShowProgram ? (
            <button
              type="button"
              className="underline decoration-dotted underline-offset-2 hover:decoration-solid"
              style={{ fontWeight: 600 }}
              onClick={() => onShowProgram(card.id)}
            >
              {row.text}
            </button>
          ) : (
            <span style={{ fontWeight: row.kind === "program" ? 600 : 400 }}>{row.text}</span>
          )}
          {row.note ? (
            <span
              className="ml-auto rounded px-1.5"
              style={{
                background: row.isBack ? "#fdeeda" : isBox ? "#fff" : "#e9edf2",
                color: row.isBack ? back : "#3e4c59",
                fontSize: 12,
                // In a box as wide as the steps inside it, the words and where they lead would lie far apart.
                marginLeft: isBox ? 10 : "auto",
              }}
            >
              {row.note}
            </span>
          ) : null}
          {row.hasPin ? (
            <span
              className="absolute"
              style={{
                right: -4,
                width: 7,
                height: 7,
                borderRadius: 9,
                background: colors[row.kind],
              }}
            />
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** A chart to read, not to edit: plain words, few kinds of boxes, arrows that keep apart. */
export function ReadingView({
  blueprint,
  style,
  standing,
  onFollow,
  onShowProgram,
  onShowStep,
  marked,
}: {
  readonly blueprint: Blueprint;
  readonly style: Style;
  readonly standing?: Standing;
  /** Someone clicked a name that stands for this step. */
  readonly onFollow?: (to: string) => void;
  /** Someone clicked the work that this step does. */
  readonly onShowProgram?: ((state: string) => void) | undefined;
  /** Someone clicked this step. */
  readonly onShowStep?: (state: string) => void;
  /** The step that something else on screen belongs to. */
  readonly marked?: string | undefined;
}) {
  const picture = useMemo(() => makePicture(blueprint, style), [blueprint, style]);
  const [done, setDone] = useState<{ readonly picture: object; readonly placed: Placed }>();
  /** The row or the title under the mouse. */
  const [under, setUnder] = useState<{ readonly row?: string; readonly card?: string }>({});
  useEffect(() => {
    let isCurrent = true;
    void layout(picture).then((placed) => {
      if (isCurrent) setDone({ picture, placed });
    });
    return () => {
      isCurrent = false;
    };
  }, [picture]);
  if (done?.picture !== picture) return null;
  const { placed } = done;
  const taken = findTaken(picture, standing?.last);
  const passed = new Set(
    (standing?.taken ?? []).flatMap((taken) => [...findTaken(picture, taken)]),
  );
  const rows = picture.cards.flatMap((card) =>
    card.rows.map((row, index) => ({ card, row, index })),
  );
  const isUnder = ({ id, to }: Row) => id === under.row || (to !== undefined && to === under.card);
  const pointedRows = new Set(rows.flatMap(({ row }) => (isUnder(row) ? [row.id] : [])));
  const pointedLinks = new Set(picture.links.filter((link) => pointedRows.has(link.row)));
  const targets = new Set([
    ...[...pointedLinks].map(({ to }) => to),
    ...rows.flatMap(({ row }) => (pointedRows.has(row.id) ? (row.to ?? []) : [])),
  ]);
  /** A row that only names its step gets its line while someone points at it, or when a run just took it. */
  const jumps = rows.flatMap(({ card, row, index }) => {
    const isPointed = pointedRows.has(row.id);
    if (row.to === undefined || row.hasPin || !(isPointed || taken.has(row.id))) return [];
    const from = placed.boxes.get(card.id)!;
    const to = placed.boxes.get(row.to)!;
    const isLeft = to.x + to.width < from.x;
    const isRight = to.x > from.x + from.width;
    const start = {
      x: isLeft ? from.x : from.x + from.width,
      y: from.y + rowTop(card, index, from.height) + ROW / 2,
    };
    const end = { x: isRight ? to.x : to.x + to.width, y: to.y + HEADER / 2 };
    const path = `M${start.x} ${start.y}C${start.x + (isLeft ? -60 : 60)} ${start.y} ${end.x + (isRight ? -60 : 60)} ${end.y} ${end.x} ${end.y}`;
    return [{ id: row.id, path, color: isPointed ? pointed : live }];
  });
  const weigh = (link: Link) =>
    pointedLinks.has(link) ? 3 : taken.has(link.row) ? 2 : Number(passed.has(link.row));
  const boxes = [
    ...placed.boxes.values(),
    ...[...placed.routes.values()].flatMap(({ label }) => label ?? []),
  ];
  const points = [...placed.routes.values()].flatMap(({ points }) => points);
  const width = Math.max(...boxes.map((b) => b.x + b.width), ...points.map((p) => p.x)) + 24;
  const height = Math.max(...boxes.map((b) => b.y + b.height), ...points.map((p) => p.y)) + 24;
  const left = Math.min(0, ...points.map((p) => p.x));
  const top = Math.min(0, ...points.map((p) => p.y));
  const cards = picture.cards.toSorted(
    (a, b) =>
      Number(b.kind !== "state" && b.kind !== "decision") -
      Number(a.kind !== "state" && a.kind !== "decision"),
  );
  return (
    <div
      className="relative"
      style={{
        width: width - left + 24,
        height: height - top + 24,
        background: "#f7f9fb",
        fontFamily: "Segoe UI, system-ui, sans-serif",
      }}
    >
      <div className="absolute" style={{ left: 24 - left, top: 24 - top }}>
        {cards.map((card) => (
          <CardView
            key={card.id}
            card={card}
            box={placed.boxes.get(card.id)!}
            standing={standing}
            isPointed={targets.has(card.id) || card.id === marked}
            taken={taken}
            pointedRows={pointedRows}
            onPoint={(row) => setUnder(row ? { row: row.id } : {})}
            onPointTitle={(isPointed) => setUnder(isPointed ? { card: card.id } : {})}
            onFollow={(to) => onFollow?.(to)}
            onShowProgram={onShowProgram}
            onShowStep={onShowStep}
          />
        ))}
        <svg
          className="pointer-events-none absolute overflow-visible"
          style={{ left: 0, top: 0 }}
          width={1}
          height={1}
        >
          <defs>
            {["#52606d", live, past, back, pointed].map((color) => (
              <marker
                key={color}
                id={`arrow${color.slice(1)}`}
                viewBox="0 0 10 10"
                refX={8.5}
                refY={5}
                markerWidth={7}
                markerHeight={7}
                orient="auto-start-reverse"
              >
                <path d="M0 0L10 5L0 10z" fill={color} />
              </marker>
            ))}
          </defs>
          {picture.links
            .toSorted((a, b) => weigh(a) - weigh(b))
            .map((link) => {
              const route = placed.routes.get(link.id);
              if (!route) return null;
              const isLit = taken.has(link.row);
              const isPointed = pointedLinks.has(link);
              const isPassed = passed.has(link.row);
              const color = isPointed
                ? pointed
                : isLit
                  ? live
                  : isPassed
                    ? past
                    : link.isBack
                      ? back
                      : "#52606d";
              return (
                <path
                  key={link.id}
                  d={toPath(route.points)}
                  fill="none"
                  stroke={color}
                  strokeWidth={isLit || isPointed ? 3 : isPassed ? 2.4 : 1.6}
                  strokeDasharray={link.isBack ? "6 4" : undefined}
                  markerEnd={route.isShared ? undefined : `url(#arrow${color.slice(1)})`}
                />
              );
            })}
          {jumps.map(({ id, path, color }) => (
            <path
              key={id}
              d={path}
              fill="none"
              stroke={color}
              strokeWidth={3}
              strokeDasharray="6 4"
              markerEnd={`url(#arrow${color.slice(1)})`}
            />
          ))}
        </svg>
        {picture.links.map((link) => {
          const label = placed.routes.get(link.id)?.label;
          // Two colours only: what a step waits for, and what a diamond decides.
          const isDecided = link.tone === undefined || link.tone === "option";
          if (label && link.tone === "message")
            return (
              <Signal
                key={link.id}
                className="absolute text-center"
                style={{
                  left: label.x,
                  top: label.y,
                  width: label.width,
                  height: label.height,
                  fontSize: 12,
                  lineHeight: "16px",
                  paddingTop: 4,
                  paddingLeft: NOTCH,
                  whiteSpace: "pre",
                }}
              >
                {label.text}
              </Signal>
            );
          return label ? (
            <span
              key={link.id}
              className="absolute rounded text-center whitespace-nowrap"
              style={{
                left: label.x,
                top: label.y,
                width: label.width,
                height: label.height,
                fontSize: 12,
                lineHeight: "16px",
                paddingTop: 1,
                whiteSpace: "pre",
                color: isDecided ? colors.option : colors.message,
                background: isDecided ? "#f8effb" : "#edf2fa",
              }}
            >
              {label.text}
            </span>
          ) : null;
        })}
      </div>
    </div>
  );
}

function ProgramIcon({ by }: { readonly by: ProgramImplementation["type"] | undefined }) {
  const { Icon, color, words } = getProgramLook(by);
  return (
    <Icon
      role="img"
      aria-label={words}
      aria-hidden={false}
      size={13}
      color={color}
      className="ml-0.5"
    />
  );
}

const NOTCH = 9;
const notched = `polygon(0 0, 100% 0, 100% 100%, 0 100%, ${NOTCH}px 50%)`;
/** A message arriving, in UML's receive-signal shape: a box with a V cut into its left side. */
function Signal({
  className,
  style,
  children,
}: {
  readonly className: string;
  readonly style: CSSProperties;
  readonly children: ReactNode;
}) {
  return (
    <span className={className} style={{ ...style, background: colors.message, clipPath: notched }}>
      <span className="absolute" style={{ inset: 1.3, background: "#edf2fa", clipPath: notched }} />
      <span className="relative" style={{ color: colors.message }}>
        {children}
      </span>
    </span>
  );
}

/** Explains the signs and words this process uses. */
export function Legend({
  blueprint,
  style,
  isWriting = false,
}: {
  readonly blueprint: Blueprint;
  readonly style: Style | undefined;
  readonly isWriting?: boolean;
}) {
  const { cards, messages, links } = makePicture(
    blueprint,
    style ?? { decisions: "rows", loops: "wire", names: true },
  );
  /** The words of this process's first arrow of a kind, to show it as it is drawn. */
  const sample = (isKind: (link: Link) => boolean) =>
    links.find((link) => isKind(link) && link.label)?.label;
  const rows = cards.flatMap(({ rows }) => rows);
  const names = cards.flatMap(({ kind, title }) => (kind === "name" ? [title] : []));
  const hasNote = (words: string) =>
    rows.some(({ note }) => note?.includes(words)) || names.some((title) => title.includes(words));
  const isArrows = messages === "arrows";
  const hasDiamond = cards.some(({ kind }) => kind === "decision");
  type Entry = readonly [sign: string, color: string, text: string, isSignal?: boolean];
  const entries = (
    [
      [
        "Title",
        ink,
        isArrows
          ? "a step; the process waits there until one of the arrows out of it happens"
          : "a step; the process waits there until one of its lines happens",
      ],
      isArrows &&
        cards.some(({ does }) => does) && [
          "do /",
          ink,
          "work that runs by itself while the process is in the step; the arrows that start with its name come from it",
        ],
      isArrows &&
        sample(({ tone }) => tone === "message") && [
          sample(({ tone }) => tone === "message")!,
          colors.message,
          "a message arrives; the arrow is taken when it does",
          true,
        ],
      isArrows &&
        sample(({ tone, label }) => tone === "timer" && label !== "right away") && [
          sample(({ tone, label }) => tone === "timer" && label !== "right away")!,
          colors.message,
          "time passes",
        ],
      isArrows &&
        sample(({ tone }) => tone === "stop" || tone === "answer") && [
          sample(({ tone }) => tone === "stop" || tone === "answer")!,
          colors.message,
          "work the step started ends",
        ],
      hasDiamond && [
        "\u25c7",
        colors.question,
        "a question, answered at once from what is already known, with nobody to wait for; each line out of it is an answer",
      ],
      style &&
        rows.some(({ kind }) => kind === "program") && [
          "\u2699",
          colors.program,
          "runs by itself while the step waits",
        ],
      (rows.some(({ to, note }) => to !== undefined && note) ||
        names.some((title) => title.startsWith("\u2192"))) && [
        "\u2192 a name",
        "#3e4c59",
        style?.isTree && !isArrows
          ? "goes on at the step with that name, with or without a line"
          : "goes on at the step with that name",
      ],
      hasNote("back to") && [
        "back to",
        back,
        "an earlier step begins anew, with its work and its waiting time",
      ],
      (isWriting || hasNote("stays here") || hasNote("stays in")) && [
        "stays",
        "#3e4c59",
        "keeps waiting, the time runs on",
      ],
      (isWriting || hasNote("again")) && [
        "starts again",
        "#3e4c59",
        "the step begins anew, with its work and its waiting time",
      ],
    ] satisfies (Entry | false | undefined | "")[]
  ).flatMap((entry): Entry[] => (entry ? [entry] : []));
  return (
    <div className="flex flex-wrap gap-x-5 px-6 pb-4" style={{ fontSize: 12, color: "#616e7c" }}>
      {entries.map(([sign, color, text, isSignal]) => (
        <span key={sign}>
          {isSignal ? (
            <Signal
              className="relative inline-block"
              style={{ padding: `1px 8px 1px ${NOTCH + 6}px`, marginRight: 5 }}
            >
              {sign}
            </Signal>
          ) : (
            <span style={{ color, marginRight: 5, fontWeight: 600 }}>{sign}</span>
          )}
          {text}
        </span>
      ))}
    </div>
  );
}

/** What happens, with the name of the step it leads to standing out. */
function Outcome({ note, name }: Row) {
  if (!note) return null;
  const lead = name === undefined ? note : note.slice(0, -name.length);
  return (
    <span style={{ color: "#3e4c59" }}>
      {lead.startsWith("\u2192") ? " " : " \u2013 "}
      {lead}
      <b style={{ color: ink, fontWeight: 600 }}>{name}</b>
    </span>
  );
}

export function Outline({ blueprint }: { readonly blueprint: Blueprint }) {
  return (
    <div
      style={{
        maxWidth: 660,
        padding: 24,
        background: "#fff",
        color: ink,
        fontFamily: "Segoe UI, system-ui, sans-serif",
      }}
    >
      {makeOutline(blueprint).map((card) => (
        <div key={card.id} style={{ marginLeft: card.depth * 18, marginBottom: 12 }}>
          {card.title ? (
            <div style={{ fontWeight: 650, fontSize: 15 }}>
              {card.title}
              <span style={{ fontWeight: 400, fontSize: 12, color: "#616e7c" }}>
                {[
                  card.isStart && card.parent === null && "the start",
                  card.isStart && card.parent !== null && "first here",
                  card.isEnd && "the end",
                  card.note,
                ]
                  .filter(Boolean)
                  .map((note) => ` \u00b7 ${note}`)}
              </span>
            </div>
          ) : null}
          {[...card.rows, ...card.foot].map((row) => (
            <div
              key={row.id}
              style={{ marginLeft: 14 + row.depth * 16, fontSize: 13, lineHeight: "21px" }}
            >
              {row.kind === "program" ? "automatically: " : ""}
              <span style={{ color: colors[row.kind] }}>{row.text}</span>
              {row.note || row.kind === "program" ? <Outcome {...row} /> : ":"}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
