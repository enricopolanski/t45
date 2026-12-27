import type * as Schema from "effect/Schema";

import { type Field, type FieldType, hasNamedFields, type Payload } from "./blueprint.ts";

type JsonObject = Readonly<Record<string, Schema.Json>>;

/** The same data, with each file in it changed, wherever its type says that there is one. */
export function mapFiles(
  payload: Payload,
  data: Schema.Json,
  change: (file: string) => string,
): Schema.Json {
  const mapFields = (fields: readonly Field[], value: Schema.Json): Schema.Json => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
    const held = value as JsonObject;
    const inside = fields.filter(({ name }) => name in held);
    return {
      ...held,
      ...Object.fromEntries(inside.map(({ name, type }) => [name, mapType(type, held[name]!)])),
    };
  };
  const mapType = (type: FieldType, value: Schema.Json): Schema.Json => {
    if (type === "file") return typeof value === "string" ? change(value) : value;
    if (typeof type === "string" || type.type === "choice") return value;
    if (type.type === "group") return mapFields(type.fields, value);
    if (type.type === "list")
      return Array.isArray(value) ? value.map((one) => mapType(type.of, one)) : value;
    // A record that is there already is a key.
    return type.orNew === undefined || typeof value === "string"
      ? value
      : mapType(type.orNew, value);
  };
  return hasNamedFields(payload) ? mapFields(payload, data) : mapType(payload, data);
}

/** The files that the data names, each once. Nothing was given where the text is empty. */
export function findFiles(payload: Payload, data: Schema.Json): readonly string[] {
  const found = new Set<string>();
  mapFiles(payload, data, (file) => {
    if (file !== "") found.add(file);
    return file;
  });
  return [...found];
}
