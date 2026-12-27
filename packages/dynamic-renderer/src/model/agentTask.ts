/** What an agent that does the work of a program reads, and what it answers with. */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { toLabel } from "../reading/words.ts";
import { type Field, type FieldType, hasNamedFields, type Payload } from "./blueprint.ts";
import { mapFiles } from "./files.ts";
import type { Contract } from "./programs.ts";
import { makeFields, makeType } from "./types.ts";

/** A file of the task, by the name that the agent knows it by. No two have the same. */
type NamedFile = { readonly id: string; readonly name: string };
type JsonSchema = { readonly [key: string]: Schema.Json };

/** The files with names that tell them apart: the second "offer.pdf" becomes "2 offer.pdf". */
export function nameApart<File extends NamedFile>(files: readonly File[]): readonly File[] {
  const taken = new Set<string>();
  return files.map((file) => {
    let { name } = file;
    for (let number = 2; taken.has(name); number++) name = `${number} ${file.name}`;
    taken.add(name);
    return { ...file, name };
  });
}

const simpleSchemas = {
  string: { type: "string" },
  number: { type: "number" },
  boolean: { type: "boolean" },
  date: { type: "string", description: "a date such as 2026-12-31" },
  file: { type: "string", description: "the name of one of the files" },
  url: { type: "string", description: "a web address" },
  unknown: {},
} satisfies Record<Extract<FieldType, string>, JsonSchema>;

function writeSchema(type: FieldType): JsonSchema {
  if (typeof type === "string") return simpleSchemas[type];
  switch (type.type) {
    case "choice":
      return { type: "string", enum: type.options };
    case "list":
      return { type: "array", items: writeSchema(type.of) };
    case "group":
      return writeFields(type.fields);
    case "link": {
      const key = {
        type: "string",
        description: `the key of a record in the collection "${type.collectionId}"`,
      };
      return type.orNew ? { anyOf: [key, writeSchema(type.orNew)] } : key;
    }
  }
}
const writeFields = (fields: readonly Field[]): JsonSchema => ({
  type: "object",
  properties: Object.fromEntries(
    fields.map((field) => {
      const { description, ...schema } = writeSchema(field.type);
      const words = [toLabel(field), ...(typeof description === "string" ? [description] : [])];
      return [field.name, { ...schema, description: words.join(": ") }];
    }),
  ),
  required: fields.map(({ name }) => name),
  additionalProperties: false,
});

const isEmpty = (payload: Payload) => hasNamedFields(payload) && payload.length === 0;
const writeJson = (value: unknown) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

/** The agent's whole task, as its first message. `data` is what the program gets. */
export function writeTask({
  brief,
  contract: { input, answers },
  data,
  files,
}: {
  /** What the work is about, in people's words. */
  readonly brief: string;
  readonly contract: Contract;
  readonly data: Schema.Json;
  readonly files: readonly NamedFile[];
}): string {
  const named = mapFiles(
    input,
    data,
    (id) => files.find((file) => file.id === id)?.name ?? id,
  ) as Readonly<Record<string, Schema.Json>>;
  return [
    brief,
    "Work on your own: nobody answers questions meanwhile, and what comes next gets nothing but your answer.",
    ...(input.length > 0
      ? [
          "# What you get",
          ...input.map((field) => `${toLabel(field)}:\n\n${writeJson(named[field.name])}`),
        ]
      : []),
    ...(files.length > 0 ? ["The files are attached, and named here by their file names."] : []),
    ...(answers.length > 0 ? ["# Your answer", ...writeAnswers(answers)] : []),
  ].join("\n\n");
}

const writeAnswers = (answers: Contract["answers"]) => [
  `When your work is done, call run_return_result once, then end your turn. Its result is {"answer": ..., "data": ...}, with one of these answers:`,
  ...answers.map(({ name, payload }) => {
    if (isEmpty(payload)) return `"${name}", which has no data: give null.`;
    const schema = hasNamedFields(payload) ? writeFields(payload) : writeSchema(payload);
    return `"${name}", with data that matches this JSON Schema:\n\n${writeJson(schema)}`;
  }),
  "Fill in every field. Where you find nothing, give an empty text or 0, and never make a value up. Keep texts in the language of the documents. Give numbers as plain numbers, without units or separators for thousands.",
];

const makePayload = (payload: Payload) =>
  (hasNamedFields(payload)
    ? Schema.Struct(makeFields(payload))
    : makeType(payload)) as unknown as Schema.Codec<Schema.Json>;

const decodeReturned = Schema.decodeUnknownResult(
  Schema.Struct({ answer: Schema.String, data: Schema.optionalKey(Schema.Json) }),
);

/** What the agent returned as one of the program's answers, or what is wrong with it in words. */
export function readAnswer(
  { answers }: Contract,
  files: readonly NamedFile[],
  returned: Schema.Json,
): Result.Result<{ readonly answer: string; readonly data: Schema.Json }, string> {
  const decoded = decodeReturned(returned);
  if (Result.isFailure(decoded)) return Result.fail(decoded.failure.message);
  const { answer: name, data = null } = decoded.success;
  const answer = answers.find((one) => one.name === name);
  if (!answer) {
    const names = answers.map(({ name }) => `"${name}"`).join(", ");
    return Result.fail(`"${name}" isn't one of the answers, which are ${names}.`);
  }
  const { payload } = answer;
  if (isEmpty(payload)) return Result.succeed({ answer: name, data: null });
  const checked = Schema.decodeResult(makePayload(payload))(data, { errors: "all" });
  if (Result.isFailure(checked)) return Result.fail(`In "data": ${checked.failure.message}`);
  const unknown = new Set<string>();
  const withIds = mapFiles(payload, checked.success, (name) => {
    const file = files.find((one) => one.name === name);
    if (!file && name !== "") unknown.add(name);
    return file?.id ?? name;
  });
  return unknown.size === 0
    ? Result.succeed({ answer: name, data: withIds })
    : Result.fail(
        `There is no file ${[...unknown].map((name) => `"${name}"`).join(", ")}. The files are: ${files.map(({ name }) => `"${name}"`).join(", ")}.`,
      );
}
