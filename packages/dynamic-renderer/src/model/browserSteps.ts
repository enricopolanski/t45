import type { BrowserStep, Reading } from "@t45/contracts/models/BrowserStep";

import {
  type BlueprintMessage,
  type BlueprintProgram,
  describeType,
  type Field,
  type FieldType,
  hasNamedFields,
} from "./blueprint.ts";

/** What may stand in for a login in the commands, which the browser fills in. */
const loginFields: readonly Field[] = [
  { name: "username", type: "string" },
  { name: "password", type: "string" },
  { name: "customerNumber", type: "string" },
  { name: "email", type: "string" },
];

const findType = (type: FieldType, [name, ...rest]: readonly string[]): FieldType | undefined => {
  if (name === undefined || type === "unknown") return type;
  const fields = typeof type !== "string" && type.type === "group" ? type.fields : [];
  const field = fields.find((one) => one.name === name);
  return field && findType(field.type, rest);
};

/** What a reading brings doesn't fit its field, if it doesn't, in words. */
function findReadingProblem(reading: Reading, type: FieldType): string | undefined {
  if (type === "unknown") return undefined;
  if (reading.read !== "list") {
    const isAddress = reading.read === "address" || reading.read === "attribute";
    return type === "string" || (type === "url" && isAddress)
      ? undefined
      : `is read as text, but is a ${describeType(type)}`;
  }
  if (typeof type === "string" || type.type !== "list")
    return `is read as a list, but is a ${describeType(type)}`;
  const { of } = type;
  if (reading.each === undefined)
    return of === "string"
      ? undefined
      : `is read as a list of texts, but is a ${describeType(type)}`;
  if (typeof of === "string" || of.type !== "group")
    return of === "unknown"
      ? undefined
      : `is read as a list of groups, but is a ${describeType(type)}`;
  return findReadingsProblem(reading.each, of.fields);
}
function findReadingsProblem(
  readings: Readonly<Record<string, Reading>>,
  fields: readonly Field[],
): string | undefined {
  const lacking = fields.find(({ name }) => !Object.hasOwn(readings, name));
  if (lacking) return `doesn't read "${lacking.name}"`;
  for (const [name, reading] of Object.entries(readings)) {
    const field = fields.find((one) => one.name === name);
    if (!field) return `reads "${name}", which has no place there`;
    const problem = findReadingProblem(reading, field.type);
    if (problem !== undefined) return `"${name}" ${problem}`;
  }
  return undefined;
}

/** What keeps a step in the browser from doing its work, by what it gets and answers with. */
export function findBrowserStepProblems(
  { name, input, emits }: BlueprintProgram,
  { login, commands, pages }: BrowserStep,
  messages: readonly BlueprintMessage[],
): readonly string[] {
  const given: FieldType = {
    type: "group",
    fields: [
      ...input,
      ...(login?.by === "password"
        ? [{ name: "login", type: { type: "group", fields: loginFields } } as const]
        : []),
    ],
  };
  const texts = JSON.stringify([commands, pages]);
  const placeholders = new Set([...texts.matchAll(/\{\{(.*?)\}\}/gu)].map(([, path]) => path!));
  const answers = new Set(pages.map(({ answer }) => answer));
  return [
    ...[...placeholders].flatMap((path) => {
      const type = findType(given, path.split("."));
      if (type === undefined) return [`${name} uses {{${path}}}, which it doesn't get.`];
      return typeof type === "string" || type.type === "choice" || type.type === "link"
        ? []
        : [`${name} uses {{${path}}}, which is a ${describeType(type)}: name one value.`];
    }),
    ...pages.flatMap(({ answer, reads = {} }) => {
      const message = messages.find((one) => one.name === answer);
      if (!message || !emits.includes(answer))
        return [`${name} knows a page for "${answer}", which isn't one of its answers.`];
      if (!hasNamedFields(message.payload))
        return [`"${answer}" has to carry fields with names for ${name} to read them.`];
      const problem = findReadingsProblem(reads, message.payload);
      return problem === undefined ? [] : [`${name}, on the page for "${answer}": it ${problem}.`];
    }),
    ...emits
      .filter((answer) => !answers.has(answer))
      .map((answer) => `${name} doesn't say on which page it answers "${answer}".`),
    ...(pages.filter(({ when }) => when === undefined).length > 1
      ? [`${name} has more than one page without "when".`]
      : []),
  ];
}
