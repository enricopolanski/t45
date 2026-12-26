import type { Fields } from "@t45/contracts/models/Field";

import { nameField, toLabel } from "../reading/words.ts";
import type { Field, FieldType } from "./blueprint.ts";

/** A collection's field as it is stored. */
export type CollectionField = (typeof Fields.Encoded)[number];
type SelectField = Extract<CollectionField, { readonly type: "select" }>;

const kinds = {
  string: "text",
  number: "number",
  boolean: "boolean",
  date: "date",
  file: "file",
  url: "url",
} as const;

/** Names alone can be too short for the id of a field. */
const PREFIX = "data-";
const toId = ({ name }: Field) => `${PREFIX}${name}`;

/** The fields of a collection whose records are what the data describes: exactly those. */
export function toCollectionFields(
  fields: readonly Field[],
  /** The fields it has: they keep how they show. */
  current: readonly CollectionField[] = [],
  isTopLevel = true,
): readonly CollectionField[] {
  const next = fields.flatMap(
    (field) =>
      toCollectionField(
        field,
        current.find(({ id }) => id === toId(field)),
        isTopLevel,
      ) ?? [],
  );
  return next.map((field) => {
    if (field.type !== "url" || next.some(({ id }) => id === field.displayLinkOn)) return field;
    const { displayLinkOn: _, ...rest } = field;
    return rest;
  });
}

function toCollectionField(
  field: Field,
  current: CollectionField | undefined,
  isTopLevel: boolean,
): CollectionField | undefined {
  const { type } = field;
  const id = toId(field);
  const words = toLabel(field);
  const label = words.charAt(0).toUpperCase() + words.slice(1);
  /** With what people chose about how it shows, as long as it is the same kind of field. */
  const keep = <Kind extends CollectionField>(next: Kind): Kind => {
    if (current?.type !== next.type) return next;
    const { translations, ...rest } = current;
    return { ...rest, ...(label === current.label && translations && { translations }), ...next };
  };
  const makeGroup = (fields: readonly Field[], repeatable: boolean) => {
    const inside = current?.type === "group" ? current.fields : [];
    return keep({
      id,
      label,
      type: "group",
      repeatable,
      fields: toCollectionFields(fields, inside, false),
    });
  };
  const makeSelect = (options: readonly string[], isMultiple: boolean): CollectionField => {
    const {
      defaultValue,
      tones,
      isMultiple: _,
      ...select
    } = keep<SelectField>({ id, label, type: "select", options });
    const known = Object.entries(tones ?? {}).filter(([option]) => options.includes(option));
    return {
      ...select,
      ...(options.some((option) => option === defaultValue) && { defaultValue }),
      ...(known.length > 0 && { tones: Object.fromEntries(known) }),
      ...(isMultiple && { isMultiple }),
    };
  };

  // Nobody can fill in what code alone knows.
  if (type === "unknown") return undefined;
  if (typeof type === "string") return keep({ id, label, type: kinds[type] });
  if (type.type === "choice") return makeSelect(type.options, false);
  if (type.type === "link")
    return keep({ id, label, type: "foreignKey", collectionId: type.collectionId });
  if (type.type === "group") return makeGroup(type.fields, false);
  const { of } = type;
  if (typeof of !== "string" && of.type === "group") return makeGroup(of.fields, true);
  // Only a collection itself can hold several choices in one field.
  if (typeof of !== "string" && of.type === "choice" && isTopLevel)
    return makeSelect(of.options, true);
  return makeGroup([{ name: "value", type: of, label }], true);
}

const simpleTypes = {
  text: "string",
  number: "number",
  boolean: "boolean",
  date: "date",
  file: "file",
  url: "url",
} as const;

/** What a field of any collection holds, whether or not its records are of a data type. */
export function readFieldType(field: CollectionField): FieldType {
  switch (field.type) {
    case "select": {
      const choice: FieldType = { type: "choice", options: field.options };
      return field.isMultiple ? { type: "list", of: choice } : choice;
    }
    case "foreignKey":
      return { type: "link", collectionId: field.collectionId };
    case "records":
      return { type: "list", of: { type: "link", collectionId: field.collectionId } };
    case "group": {
      const fields = readCollectionFields(field.fields);
      return field.repeatable
        ? { type: "list", of: { type: "group", fields } }
        : { type: "group", fields };
    }
    default:
      return simpleTypes[field.type];
  }
}

/** The fields of any collection as data, by names that code can have. */
export function readCollectionFields(fields: readonly CollectionField[]): readonly Field[] {
  const read: Field[] = [];
  for (const field of fields) {
    const taken = read.map(({ name }) => name);
    read.push({ ...nameField(field.label, taken), type: readFieldType(field) });
  }
  return read;
}
