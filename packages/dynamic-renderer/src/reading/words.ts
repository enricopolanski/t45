import type { Blueprint, BlueprintTransition, Stop, Trigger } from "../model/blueprint.ts";
import { isAnswer } from "../model/blueprint.ts";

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
