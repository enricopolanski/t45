import { DataType } from "@t45/contracts/models/DataType";
import { Fields } from "@t45/contracts/models/Field";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import type { Blueprint, Field, FieldType } from "../src/model/blueprint.ts";
import { toCollectionFields } from "../src/model/collectionFields.ts";
import { compileBlueprint } from "../src/model/compileBlueprint.ts";
import {
  findLinks,
  type NamedType,
  readDataTypes,
  updateDataTypes,
  writeDataType,
} from "../src/model/dataTypes.ts";
import { makeBlueprint, updateMessage, updateState } from "../src/model/editBlueprint.ts";
import { findFieldProblems } from "../src/model/findFieldProblems.ts";
import { findOpenPoints, findProblems } from "../src/model/findProblems.ts";
import { writeChart } from "../src/model/writeSource.ts";

const use = (dataType: string, fields: readonly Field[]): FieldType => ({
  type: "group",
  fields,
  dataType,
});
const city: Field = { name: "city", type: "string" };
const address = { name: "Address", description: "", fields: [city] };
const supplier = {
  name: "Supplier",
  description: "Who we buy from",
  fields: [
    { name: "faelligkeit", type: "number", label: "Fälligkeit" },
    { name: "isKnown", type: "boolean" },
    { name: "seat", type: use("Address", [city]), label: "Größter Sitz" },
    { name: "others", type: { type: "list", of: use("Address", [city]) } },
    { name: "contact", type: { type: "group", fields: [{ name: "phone", type: "string" }] } },
    { name: "since", type: "date" },
    { name: "contract", type: "file" },
    { name: "website", type: "url" },
    { name: "standing", type: { type: "choice", options: ["new", "trusted"] } },
    { name: "tags", type: { type: "list", of: { type: "choice", options: ["only"] } } },
    { name: "notes", type: { type: "list", of: "string" } },
    { name: "parent", type: { type: "link", collectionId: "suppliers" } },
    { name: "partners", type: { type: "list", of: { type: "link", collectionId: "suppliers" } } },
  ],
} satisfies NamedType;

/** As it comes back from the database. */
const store = (types: readonly NamedType[]) =>
  types.map((type) =>
    Schema.decodeUnknownSync(DataType)(JSON.parse(JSON.stringify(writeDataType(type)))),
  );

it("a data type is the same after it was stored as a schema", () => {
  assert.deepEqual(readDataTypes(store([address, supplier])), [address, supplier]);
});

it("data can be named before anyone says what it is made of", () => {
  const article = { name: "Article", description: "", fields: [] };
  assert.deepEqual(readDataTypes(store([article])), [article]);

  const draft = makeBlueprint("Job");
  const named = updateMessage(draft, draft.messages[0]!.name, {
    payload: [{ name: "articles", type: { type: "list", of: use("Article", []) } }],
  });
  assert.deepEqual(findProblems(named), []);
  assert.lengthOf(findOpenPoints(named), 1);
  assert.deepEqual(findOpenPoints(updateDataTypes(named, [{ ...article, fields: [city] }])), []);
});

it("a data type follows the ones it is made of", () => {
  const zip: Field = { name: "zip", type: "string" };
  const [, read] = readDataTypes(store([{ ...address, fields: [city, zip] }, supplier]));
  assert.deepEqual(read?.fields[2]?.type, use("Address", [city, zip]));
});

it("a data type inside itself comes to an end", () => {
  const part: NamedType = {
    name: "Part",
    description: "",
    fields: [{ name: "parts", type: { type: "list", of: use("Part", []) } }],
  };
  assert.deepEqual(readDataTypes(store([part]))[0]?.fields, [
    { name: "parts", type: { type: "list", of: "unknown" } },
  ]);
});

const drawSupplier = (): Blueprint => {
  const draft = makeBlueprint("Invoice");
  const fields: readonly Field[] = [{ name: "supplier", type: use("Supplier", supplier.fields) }];
  return updateState(
    updateMessage(draft, "SOMETHING_HAPPENS", { payload: fields }),
    draft.states[1]!.id,
    { fields },
  );
};

it("a drawing takes a data type as it is now, and stays the same when nothing changed", () => {
  const drawing = drawSupplier();
  assert.strictEqual(updateDataTypes(drawing, [address, supplier]), drawing);
  // A data type that is gone stays in the drawing as it was.
  assert.strictEqual(updateDataTypes(drawing, []), drawing);
  const changed = updateDataTypes(drawing, [{ ...supplier, fields: [city] }]);
  assert.deepEqual(changed.states[1]?.fields[0]?.type, use("Supplier", [city]));
  assert.deepEqual(changed.messages[0]?.payload, changed.states[1]?.fields);
  assert.deepEqual(findProblems(changed), []);
});

it("code gets each data type once, after those it is made of", () => {
  const drawing = drawSupplier();
  assert.deepEqual(findProblems(drawing), []);
  assert.isDefined(compileBlueprint(drawing));
  const source = writeChart(drawing);
  const names = [...source.matchAll(/^export const (\w+) = Schema\.Struct/gm)].map(
    ([, name]) => name,
  );
  assert.deepEqual(names, ["Address", "Supplier"]);
  assert.include(source, "supplier: Supplier");
});

it("names are used once, also by what people read, and a choice has options", () => {
  const phone: Field = { name: "phone", type: "string" };
  assert.deepEqual(findFieldProblems(supplier.fields, "Supplier"), []);
  assert.deepEqual(
    findFieldProblems([phone, { name: "phone2", type: "number", label: "Phone" }], "Supplier"),
    ['"Phone" is used more than once in Supplier.'],
  );
  assert.deepEqual(
    findFieldProblems([{ name: "standing", type: { type: "choice", options: [] } }], "Supplier"),
    ['"standing" has nothing to choose from.'],
  );
});

it("a collection has a field for each detail of its data type", () => {
  const fields = toCollectionFields(supplier.fields);
  // The fields of a real collection, with all their rules.
  Schema.decodeUnknownSync(Fields)(fields);
  assert.deepEqual(
    fields.map(({ label, type }) => [label, type]),
    [
      ["Fälligkeit", "number"],
      ["Is known", "boolean"],
      ["Größter Sitz", "group"],
      ["Others", "group"],
      ["Contact", "group"],
      ["Since", "date"],
      ["Contract", "file"],
      ["Website", "url"],
      ["Standing", "select"],
      ["Tags", "select"],
      ["Notes", "group"],
      ["Parent", "foreignKey"],
      ["Partners", "group"],
    ],
  );
});

it("a collection's fields are those of the data type, and keep how they show", () => {
  const name: Field = { name: "name", type: "string" };
  const website: Field = { name: "website", type: "url" };
  const shown = {
    id: "data-name",
    label: "Name",
    type: "text",
    description: "As on the invoice",
  } as const;
  const link = { id: "data-website", label: "Website", type: "url", isDetailOnly: true } as const;
  const current = [shown, { ...link, displayLinkOn: "data-name" }];
  assert.deepEqual(toCollectionFields([name, website], current), current);
  assert.deepEqual(toCollectionFields([{ ...name, label: "Firma" }], current), [
    { ...shown, label: "Firma" },
  ]);
  // What the data type lost goes, and with it the place where the link showed.
  assert.deepEqual(toCollectionFields([website], current), [link]);
});

it("a data type says which collections it links", () => {
  assert.deepEqual(findLinks(supplier.fields), ["suppliers"]);
});
