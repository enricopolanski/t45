import * as Schema from "effect/Schema";

import type { Field, FieldType, SimpleType } from "./blueprint.ts";

const schemas = {
  string: Schema.String,
  number: Schema.Number,
  boolean: Schema.Boolean,
  unknown: Schema.Unknown,
} satisfies Record<SimpleType, Schema.Top>;

/** The schema of a type. A data type is named, and the same schema wherever it comes up in the type. */
export function makeType(type: FieldType, named = new Map<string, Schema.Top>()): Schema.Top {
  if (typeof type === "string") return schemas[type];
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
