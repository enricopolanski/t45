import type { Blueprint, BlueprintTransition, Field, Stop, Trigger } from "../model/blueprint.ts";
import { getFields, isAnswer } from "../model/blueprint.ts";
import { makeUnique } from "../model/editBlueprint.ts";

/** "InReview", "in_review" and "IN-REVIEW" all read "in review". */
export function toWords(name: string) {
  const isShouted = name === name.toUpperCase();
  return (isShouted ? name.toLowerCase() : name)
    .replaceAll(/[_-]+/g, " ")
    .replaceAll(/([a-z\d])([A-Z])/g, "$1 $2")
    .replaceAll(/([A-Za-z])(\d)/g, "$1 $2")
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(" ")
    .map((word) => (word.length > 1 && word === word.toUpperCase() ? word : word.toLowerCase()))
    .map((word) => (word === "i" ? "I" : word))
    .join(" ");
}
const plainLetters: Readonly<Record<string, string>> = { ä: "ae", ö: "oe", ü: "ue", ß: "ss" };
/** Without the letters that names in code can't have: "Prüfung" becomes "Pruefung". */
const toPlainLetters = (words: string) =>
  words
    .normalize("NFC")
    .replaceAll(/[äöüß]/g, (letter) => plainLetters[letter]!)
    .replaceAll(/[ÄÖÜ]/g, (letter) => toUpperFirst(plainLetters[letter.toLowerCase()]!))
    .normalize("NFD")
    .replaceAll(/\p{M}/gu, "");
const toUpperFirst = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** Words as the name of a state or a program: "is it paid" becomes "IsItPaid". */
export const toName = (words: string) =>
  toPlainLetters(words)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(toUpperFirst)
    .join("");
/** Words as the name of a message: "is it paid" becomes "IS_IT_PAID". */
export const toMessageName = (words: string) =>
  toPlainLetters(words)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join("_")
    .toUpperCase();
/** What people call a field. */
export const toLabel = ({ name, label }: Field) => label ?? toWords(name);
/** A field's name from what people call it: "Due date" becomes `dueDate`, and "Fälligkeit" keeps its label. */
export const nameField = (
  words: string,
  /** The names it can't have. */
  taken: readonly string[] = [],
  /** The name it keeps, whatever people call it. */
  kept?: string,
): Pick<Field, "name" | "label"> => {
  const joined = toName(words);
  const name = kept ?? makeUnique(joined.charAt(0).toLowerCase() + joined.slice(1), taken);
  return { name, ...(toWords(name) !== words.toLowerCase() && { label: words }) };
};
export const toTitle = (name: string) => {
  const words = toWords(name);
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export function toDuration(after: string) {
  const [amount = "", unit = ""] = after.split(" ");
  const number = Number(amount);
  if (number === 0) return "right away";
  if (unit.startsWith("milli")) return toDuration(`${number / 1000} seconds`);
  if (unit.startsWith("second") && number >= 60 && number % 60 === 0)
    return toDuration(`${number / 60} minutes`);
  return `after ${number} ${number === 1 ? unit.replace(/s$/, "") : unit}`;
}

const numbers = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];
/** "a week", "two days" and "14" (with the unit it had) as the engine wants them. */
export function readDuration(text: string, before: string) {
  const [amount = "", unit = before.split(" ")[1]!] = text.trim().toLowerCase().split(/\s+/);
  const number = /^an?$/.test(amount)
    ? 1
    : numbers.includes(amount)
      ? numbers.indexOf(amount)
      : Number(amount);
  if (Number.isNaN(number) || !/^(second|minute|hour|day|week)s?$/.test(unit)) return undefined;
  return `${number} ${unit.replace(/s$/, "")}${number === 1 ? "" : "s"}`;
}

/** "A", "A and B", "A, B and C". */
export const toList = (words: readonly string[]) =>
  words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** What a stop means to a reader depends on which other ways out the chart names. */
function toStopWords(stop: Stop, others: ReadonlySet<Stop>, hasAnswers: boolean) {
  switch (stop) {
    case "Ended":
      return hasAnswers ? "this work ends without an answer" : "this work is done";
    case "Failed":
      return "this work fails";
    case "Cancelled":
      return "this work is cancelled";
    case "Lost":
      return "this work gets lost";
    case "Stopped":
      return others.has("Ended") || hasAnswers
        ? "this work goes wrong"
        : "this work is done or fails";
  }
}

const MOST_NAMES = 3;
/** What a message comes with, as UML writes it after the message: "(amount, supplier)". */
export function toDataWords({ messages }: Blueprint, { on }: BlueprintTransition) {
  const message =
    on.type === "message" ? messages.find(({ name }) => name === on.message) : undefined;
  const names = message ? getFields(message.payload).map(toLabel) : [];
  if (names.length === 0) return "";
  const more = names.length > MOST_NAMES ? ["…"] : [];
  return ` (${[...names.slice(0, MOST_NAMES), ...more].join(", ")})`;
}

export function toEventWords(
  blueprint: Blueprint,
  { from, all, on }: BlueprintTransition,
): { readonly kind: "message" | "timer" | "answer" | "stop" | "join"; readonly text: string } {
  if (all) {
    const parts = all.map((id) => {
      const [region = "", state = ""] = id.split("/").slice(-2).map(toWords);
      return { region, state };
    });
    const ends = new Set(parts.map(({ state }) => state));
    const words = parts.map(({ region, state }) =>
      ends.size === 1 ? region : `${region} is ${state}`,
    );
    return {
      kind: "join",
      text: `${toList(words)}${ends.size === 1 ? ` are ${[...ends][0]}` : ""}`,
    };
  }
  if (on.type === "message") {
    if (on.after !== undefined) {
      // As UML writes a time event: "after 2 days".
      return { kind: "timer", text: toDuration(on.after) };
    }
    return {
      kind: isAnswer(blueprint, from, on.message) ? "answer" : "message",
      text: toWords(on.message),
    };
  }
  const siblings = blueprint.transitions.filter((other) => other.from === from);
  const stops = new Set(
    siblings.flatMap(({ on: other }) => (isSameProgram(other, on.program) ? [other.stop] : [])),
  );
  const program = blueprint.programs.find(({ name }) => name === on.program);
  const hasAnswers = siblings.some(
    ({ on: other }) => other.type === "message" && program?.emits.includes(other.message),
  );
  const text = toStopWords(on.stop, stops, hasAnswers);
  return { kind: text.startsWith("this work is done") ? "answer" : "stop", text };
}

const isSameProgram = (on: Trigger, program: string): on is Extract<Trigger, { type: "stop" }> =>
  on.type === "stop" && on.program === program;
