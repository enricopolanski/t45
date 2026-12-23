import { DataType } from "@t45/contracts/models/DataType";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import type { Blueprint, Field, FieldType } from "../src/model/blueprint.ts";
import { compileBlueprint } from "../src/model/compileBlueprint.ts";
import {
  type NamedType,
  readDataTypes,
  updateDataTypes,
  writeDataType,
} from "../src/model/dataTypes.ts";
import { makeBlueprint, updateMessage, updateState } from "../src/model/editBlueprint.ts";
import { findProblems } from "../src/model/findProblems.ts";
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
