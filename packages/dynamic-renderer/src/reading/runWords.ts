import {
  type Blueprint,
  type BlueprintMessage,
  type Field,
  findState,
  getFields,
} from "../model/blueprint.ts";
import {
  type ActiveState,
  type ChartProgress,
  hasOwnNews,
  listAwaited,
  type Move,
} from "../model/readRun.ts";
import type * as Schema from "effect/Schema";

import { toDuration, toTitle, toWords } from "./words.ts";

/** Where something goes on now, in the drawing it belongs to. */
export type Now = { readonly progress: ChartProgress; readonly step: ActiveState };

/** What goes on now in a drawing, and in the statecharts that do the work of its steps. */
export function listNow(
  progress: ChartProgress,
  charts: ReadonlyMap<string, ChartProgress>,
): readonly Now[] {
  return progress.active.flatMap((step) => {
    const inside = step.working && charts.get(step.working.run);
    if (inside) return listNow(inside, charts);
    return hasOwnNews(progress, step) ? [{ progress, step }] : [];
  });
}

/** What goes on in a step, in a sentence. */
export function tellNow({ progress, step: { state, working } }: Now) {
  const { blueprint, programs } = progress.drawing;
  if (!working) {
    const awaited = listAwaited(progress, state).map(({ name }) => toWords(name));
    if (awaited.length > 0) return `Waiting for: ${awaited.join(", or ")}`;
    const timer = blueprint.transitions.find(
      ({ from, on }) => from === state && on.type === "message" && on.after !== undefined,
    )?.on;
    return timer?.type === "message" && timer.after !== undefined
      ? `Waiting: goes on ${toDuration(timer.after)}`
      : "Waiting";
  }
  const program = programs[working.program];
  if (program?.type === "user") return "Waiting for a person";
  const who =
    program?.type === "agent"
      ? program.name
      : program?.type === "statechart"
        ? program.drawing.title
        : program?.type === "browser"
          ? "The browser"
          : "T45";
  const { name } = findState(blueprint, state);
  const doing = toWords(name);
  // Most steps are called by what is done there: "reading documents".
  return /^\w+ing\b/.test(doing) ? `${who} is ${doing}` : `${who} is at work: ${toTitle(name)}`;
}

/** An entry of a list by what tells it from the others: its own text, or the first that it has. */
export function nameEntry(entry: Schema.Json): string {
  if (typeof entry !== "object" || entry === null) return String(entry);
  const text = Object.values(entry).find((value) => typeof value === "string" && value !== "");
  return typeof text === "string" ? text : JSON.stringify(entry);
}

/** What happened, in words, and the data that came with it. */
export function tellMove(blueprint: Blueprint, move: Move) {
  const { transition, tag, payload, from, to, isUpdate, branches } = move;
  const on = blueprint.transitions.find(({ id }) => id === transition)?.on;
  const target = toTitle(findState(blueprint, to).name);
  const reasons = branches.flatMap(({ path = [] }) =>
    path.length > 0 ? [path.map(({ question, answer }) => `${question} ${answer}`).join(", ")] : [],
  );
  if (on === undefined) return { title: `${target}: tried again`, reasons, fields: [], values: {} };
  const result = isUpdate ? "" : from === to ? ` → starts again` : ` → ${target}`;
  if (on.type === "stop") {
    const isDone = tag.endsWith(".Ended");
    const error = isDone ? undefined : readError(payload);
    return {
      title: `${toTitle(on.program)} ${isDone ? "ended" : "went wrong"}${result}`,
      reasons: [...(error === undefined ? [] : [error]), ...reasons],
      isWrong: !isDone,
      fields: [],
      values: {},
    };
  }
  const message = blueprint.messages.find(({ name }) => name === on.message);
  const title = on.after === undefined ? toTitle(on.message) : toUpperFirst(toDuration(on.after));
  return { title: `${title}${result}`, reasons, ...readPayload(message, payload) };
}

/** What a message brought, by the names of its fields. A value without one is called by the message. */
export function readPayload(message: BlueprintMessage | undefined, payload: unknown) {
  if (!message) return { fields: [], values: {} };
  const { name, payload: type } = message;
  if (Array.isArray(type)) return { fields: getFields(type), values: payload };
  const fields: readonly Field[] = getFields(type).map((field) => ({
    ...field,
    label: toWords(name),
  }));
  return { fields, values: { [fields[0]!.name]: payload } };
}

const readError = (payload: unknown) => {
  const { error, reason } = (payload ?? {}) as {
    readonly error?: string;
    readonly reason?: string;
  };
  return error ?? reason;
};
const toUpperFirst = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);
