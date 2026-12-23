/**
 * A `DataType` describes one kind of thing by its details, such as a supplier with a name and an
 * address, so that it is defined once and used wherever such a thing comes up.
 */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";
import * as Struct from "effect/Struct";

import { ClassName } from "./Blueprint.ts";

/** Reads a schema's JSON. It names the other data types it is made of, which `references` has. */
export const readDocument = (
  representation: Schema.Json,
  references: Readonly<Record<string, Schema.Json>> = {},
) => SchemaRepresentation.fromJson({ representation, references });

const isStruct = (json: Schema.Json) => {
  const document = Result.try(() => readDocument(json));
  return Result.isSuccess(document) && document.success.representation._tag === "Objects";
};

export const DataType = Schema.Struct({
  /** What drawings, other data types and code call it: it stays the same. */
  name: ClassName,
  description: Schema.String,
  /** An Effect schema as Effect writes it in JSON, a struct. Other data types are references by name. */
  schema: Schema.Json.check(
    Schema.makeFilter(isStruct, { expected: "a struct schema as SchemaRepresentation JSON" }),
  ),
});
export type DataType = typeof DataType.Type;

/** The names of the data types that a schema is made of. */
export function findReferences(schema: Schema.Json): ReadonlySet<string> {
  if (typeof schema !== "object" || schema === null) return new Set();
  if (!Array.isArray(schema) && "$ref" in schema) return new Set([String(schema.$ref)]);
  return new Set(Object.values(schema).flatMap((inside) => [...findReferences(inside)]));
}

const REFUSALS = {
  unknown_data_type: "It is made of a data type that doesn't exist.",
  in_use: "Another data type is made of this one.",
};

export class Refused extends Schema.TaggedError<Refused>()("DataTypeRefused", {
  reason: Schema.Literals(Struct.keys(REFUSALS)),
}) {
  override get message(): string {
    return REFUSALS[this.reason];
  }
}
