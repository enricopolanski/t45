import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import type * as SchemaRepresentation from "effect/SchemaRepresentation";

import type { Field, FieldType, SimpleType } from "./blueprint.ts";

/** What tells a date, a file and a web address from any other text. */
export const formats = { date: "date", file: "file", url: "uri" } as const;
/** How a link to a record of a collection is told from any other text. */
const makeLinkFormat = (collectionId: string) => ({
  format: "record",
  collection: collectionId,
});

const schemas = {
  string: Schema.String,
  number: Schema.Number,
  boolean: Schema.Boolean,
  date: Schema.String.annotate({ format: formats.date }),
  file: Schema.String.annotate({ format: formats.file }),
  url: Schema.String.annotate({ format: formats.url }),
  unknown: Schema.Unknown,
} satisfies Record<SimpleType, Schema.Top>;

/** The type that a schema stands for, when it has no other types inside; else "unknown". */
export function readSimpleType(
  schema: SchemaAST.AST | SchemaRepresentation.Representation,
): FieldType {
  switch (schema._tag) {
    case "String": {
      const { format, collection } = schema.annotations ?? {};
      if (format === "record" && typeof collection === "string")
        return { type: "link", collectionId: collection };
      return (
        (["date", "file", "url"] as const).find((type) => formats[type] === format) ?? "string"
      );
    }
    case "Number":
      return "number";
    case "Boolean":
      return "boolean";
    case "Union": {
      const options = [...schema.types].flatMap((type) =>
        type._tag === "Literal" && typeof type.literal === "string" ? [type.literal] : [],
      );
      return options.length === schema.types.length ? { type: "choice", options } : "unknown";
    }
    default:
      return "unknown";
  }
}

/** The schema of a type. A data type is named, and the same schema wherever it comes up in the type. */
export function makeType(type: FieldType, named = new Map<string, Schema.Top>()): Schema.Top {
  if (typeof type === "string") return schemas[type];
  if (type.type === "choice") return Schema.Literals(type.options);
  if (type.type === "link") {
    const key = Schema.String.annotate(makeLinkFormat(type.collectionId));
    return type.orNew ? Schema.Union([key, makeType(type.orNew, named)]) : key;
  }
  if (type.type === "list") return Schema.Array(makeType(type.of, named));
  const { dataType, fields } = type;
  if (dataType === undefined) return Schema.Struct(makeFields(fields, named));
  const schema =
    named.get(dataType) ??
    Schema.Struct(makeFields(fields, named)).annotate({ identifier: dataType });
  named.set(dataType, schema);
  return schema;
}

export const makeFields = (
  fields: readonly Field[],
  named?: Map<string, Schema.Top>,
): Schema.Struct.Fields =>
  Object.fromEntries(
    fields.map(({ name, type, label }) => {
      const schema = makeType(type, named);
      return [name, label === undefined ? schema : schema.annotateKey({ title: label })];
    }),
  );
