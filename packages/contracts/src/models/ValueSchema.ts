import * as JsonSchema from "effect/JsonSchema";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";

/** Longer patterns are refused when a schema is saved: every pattern runs on each checked value. */
const MAX_PATTERN_LENGTH = 256;

const patternsOf = (value: unknown): ReadonlyArray<string> => {
  if (Array.isArray(value)) return value.flatMap(patternsOf);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, nested]) =>
    key === "pattern" && typeof nested === "string" ? [nested] : patternsOf(nested),
  );
};

/** The runtime schema of a JSON Schema (draft 2020-12). Every constraint it states is applied. */
const fromJsonSchema = (jsonSchema: JsonSchema.JsonSchema) =>
  SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(jsonSchema), {
    patterns: "apply",
  });

/**
 * The JSON Schema of a value a program takes, accepts, emits or returns, as it is stored. A schema
 * T45 cannot apply in full is invalid, never checked in part: a keyword it can't translate or an
 * overlong pattern refuses the whole schema. A schema defined now must also keep to T45's dialect
 * (`findDialectProblems`); one stored before is read as it was saved.
 */
export const ValueSchema = Schema.Record(Schema.String, Schema.Json).check(
  Schema.makeFilter(
    (jsonSchema: JsonSchema.JsonSchema) =>
      (patternsOf(jsonSchema).every((pattern) => pattern.length <= MAX_PATTERN_LENGTH) &&
        Result.isSuccess(Result.try(() => fromJsonSchema(jsonSchema)))) ||
      `a JSON Schema (draft 2020-12) whose every keyword T45 applies, with patterns of at most ${MAX_PATTERN_LENGTH} characters`,
  ),
);
export type ValueSchema = typeof ValueSchema.Type;

/**
 * The keywords a schema defined now may use. Unknown keywords would be accepted and silently
 * ignored, so a misspelled constraint would check nothing. `anyOf` and `allOf` are here because
 * T45's own protocols, which a chart may copy, are written with them; `$defs` and `$ref` because
 * a result schema may name a shape once and refer to it, and both are applied.
 */
const DIALECT = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
  "anyOf",
  "allOf",
  "title",
  "description",
  "$defs",
  "$ref",
]);

/**
 * What in a schema leaves T45's dialect, each with the path of its keyword: a keyword outside it,
 * or an `additionalProperties` that isn't true or false. Empty when the schema keeps to it.
 */
export const findDialectProblems = (schema: Schema.Json): ReadonlyArray<string> => {
  const walk = (node: Schema.Json, at: string): ReadonlyArray<string> => {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return [];
    return Object.entries(node).flatMap(([keyword, value]): ReadonlyArray<string> => {
      const path = at === "" ? keyword : `${at}.${keyword}`;
      if (!DIALECT.has(keyword)) return [`${path} is not a keyword T45 applies`];
      if (keyword === "additionalProperties" && typeof value !== "boolean")
        return [`${path} takes only true or false`];
      if (keyword === "items") return walk(value, path);
      if ((keyword === "anyOf" || keyword === "allOf") && Array.isArray(value))
        return value.flatMap((nested, index) => walk(nested, `${path}.${index}`));
      if (
        (keyword === "properties" || keyword === "$defs") &&
        value !== null &&
        typeof value === "object"
      )
        return Object.entries(value).flatMap(([name, nested]) => walk(nested, `${path}.${name}`));
      return [];
    });
  };
  return walk(schema, "");
};

// Schemas are compiled once per schema object: the same protocol checks every event a program takes.
const decoders = new WeakMap<ValueSchema, (value: unknown) => Result.Result<Schema.Json, string>>();

/**
 * A value checked against its schema: the value as it decodes, or what does not match. A schema
 * that closes its object (`additionalProperties: false`) refuses any other property rather than
 * dropping it, so the decoded value is the value checked.
 */
export const checkValue = (valueSchema: ValueSchema, value: unknown) => {
  let decode = decoders.get(valueSchema);
  if (decode === undefined) {
    const decodeSchema = Schema.decodeUnknownResult(Schema.toType(fromJsonSchema(valueSchema)), {
      onExcessProperty: "error",
    });
    // What a JSON Schema describes is JSON.
    decode = (each) =>
      Result.mapBoth(decodeSchema(each), {
        onSuccess: (decoded) => decoded as Schema.Json,
        onFailure: (issue) => issue.toString(),
      });
    decoders.set(valueSchema, decode);
  }
  return decode(value);
};

const decodeValueSchema = Schema.decodeUnknownSync(ValueSchema);

/** The JSON Schema of the values an Effect schema encodes to, as a protocol states them. */
export const valueSchemaOf = (schema: Schema.Top): ValueSchema => {
  const document = Schema.toJsonSchemaDocument(schema);
  return decodeValueSchema(
    Object.keys(document.definitions).length === 0
      ? document.schema
      : { ...document.schema, $defs: document.definitions },
  );
};
