import { type DataType, readDocument } from "@t45/contracts/models/DataType";
import type * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";

import { type Blueprint, type Field, type FieldType, hasNamedFields } from "./blueprint.ts";
import { makeType, readSimpleType } from "./types.ts";

/** A data type as the fields that people see and edit. */
export type NamedType = Pick<DataType, "name" | "description"> & {
  readonly fields: readonly Field[];
};

/** Whatever people can't draw, such as a data type inside itself, reads as "unknown". */
export function readDataTypes(dataTypes: readonly DataType[]): readonly NamedType[] {
  const references = Object.fromEntries(dataTypes.map(({ name, schema }) => [name, schema]));
  const read = (
    document: SchemaRepresentation.Document,
    type: SchemaRepresentation.Representation,
    around: readonly string[],
  ): FieldType => {
    if (type._tag === "Arrays" && type.elements.length === 0 && type.rest.length === 1)
      return { type: "list", of: read(document, type.rest[0]!, around) };
    if (type._tag === "Objects")
      return { type: "group", fields: readFields(document, type, around) };
    if (type._tag === "Reference" && !around.includes(type.$ref)) {
      const inside = document.references[type.$ref];
      const group = inside && read(document, inside, [...around, type.$ref]);
      if (typeof group === "object" && group.type === "group")
        return { ...group, dataType: type.$ref };
    }
    return readSimpleType(type);
  };
  const readFields = (
    document: SchemaRepresentation.Document,
    { propertySignatures }: SchemaRepresentation.Objects,
    around: readonly string[],
  ) =>
    propertySignatures.map(({ name, type, annotations }): Field => {
      const label = annotations?.title;
      return {
        name: String(name),
        type: read(document, type, around),
        ...(typeof label === "string" && { label }),
      };
    });
  return dataTypes.map(({ name, description, schema }) => {
    const document = readDocument(schema, references);
    const type = document.representation;
    return {
      name,
      description,
      fields: type._tag === "Objects" ? readFields(document, type, [name]) : [],
    };
  });
}

/** The schema of a data type with these fields. The data types in it are references by name. */
export function writeDataType({ name, description, fields }: NamedType): DataType {
  const { ast } = makeType({ type: "group", dataType: name, fields });
  const document = SchemaRepresentation.toJson(SchemaRepresentation.toRepresentation(ast));
  const { references } = document as unknown as {
    readonly references: Readonly<Record<string, Schema.Json>>;
  };
  return { name, description, schema: references[name]! };
}

type Drawn = Partial<Pick<Blueprint, "states" | "messages" | "programs">>;

/** A drawing, or changes to one, with each data type in it as `dataTypes` has it now. */
export function updateDataTypes<Part extends Drawn>(
  part: Part,
  dataTypes: readonly NamedType[],
): Part {
  const update = (type: FieldType): FieldType => {
    if (typeof type === "string" || type.type === "choice") return type;
    if (type.type === "link") return type.orNew ? { ...type, orNew: update(type.orNew) } : type;
    if (type.type === "list") return { ...type, of: update(type.of) };
    const known = dataTypes.find(({ name }) => name === type.dataType);
    return { ...type, fields: known?.fields ?? updateFields(type.fields) };
  };
  const updateFields = (fields: readonly Field[]) =>
    fields.map((field) => ({ ...field, type: update(field.type) }));
  const { states, messages, programs } = part;
  const next = {
    ...part,
    ...(states && {
      states: states.map((one) => ({
        ...one,
        fields: updateFields(one.fields),
        ...(one.needs && { needs: updateFields(one.needs) }),
      })),
    }),
    ...(messages && {
      messages: messages.map(({ name, payload }) => ({
        name,
        payload: hasNamedFields(payload) ? updateFields(payload) : update(payload),
      })),
    }),
    ...(programs && {
      programs: programs.map((one) => ({ ...one, input: updateFields(one.input) })),
    }),
  };
  // The same object when nothing changed, so that nobody takes it for an edit.
  return JSON.stringify(next) === JSON.stringify(part) ? part : next;
}

/** The collections whose records the data links, by id. */
export const findLinks = (fields: readonly Field[]): readonly string[] => {
  const visit = (type: FieldType): readonly string[] => {
    if (typeof type === "string" || type.type === "choice") return [];
    if (type.type === "link") return [type.collectionId];
    return type.type === "list" ? visit(type.of) : findLinks(type.fields);
  };
  return [...new Set(fields.flatMap(({ type }) => visit(type)))];
};
