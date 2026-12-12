import * as JsonSchema from "effect/JsonSchema";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";

/** The runtime schema of a JSON Schema (draft 2020-12); patterns are not applied. */
const fromJsonSchema = (jsonSchema: JsonSchema.JsonSchema) =>
  SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(jsonSchema), {
    patterns: "ignore",
  });

/** The public JSON Schema of a message, argument or result. */
export const ValueSchema = Schema.Record(Schema.String, Schema.Json).check(
  Schema.makeFilter(
    (jsonSchema: JsonSchema.JsonSchema) =>
      Result.isSuccess(Result.try(() => fromJsonSchema(jsonSchema))) ||
      "a JSON Schema (draft 2020-12) that T45 can check results against",
  ),
);
export type ValueSchema = typeof ValueSchema.Type;

/** A value checked against its declared schema, with the mismatch on failure. */
export const checkValue = (valueSchema: ValueSchema, result: unknown) => {
  const shape = Schema.toType(fromJsonSchema(valueSchema));
  return Result.mapError(Schema.decodeUnknownResult(shape)(result), (issue) => issue.toString());
};
