import { assert, describe, it } from "@effect/vitest";

import { enteredItemFields, itemStatus, withItemEdits } from "./CalculationItems.ts";
import type { Field } from "./Field.ts";

const fields: ReadonlyArray<Field> = [
  { id: "cost", label: "Cost", type: "number" },
  { id: "discount", label: "Discount", type: "number" },
  {
    id: "units",
    label: "Units",
    type: "group",
    repeatable: true,
    fields: [
      { id: "quantity", label: "Quantity", type: "number" },
      { id: "surcharge", label: "Surcharge", type: "number" },
    ],
  },
];
const config = {
  input: "articles",
  fields: ["cost", "discount", "units"],
  optional: ["units.surcharge"],
};
const record = {
  cost: 2,
  discount: 0.1,
  units: ["entry-a", "entry-b"],
  "units.entry-a.quantity": 1,
  title: "Tape",
};

describe("data people enter per record", () => {
  it("replaces whole fields of the record and keeps the others", () => {
    const edits = { discount: 0.2, units: ["entry-c"], "units.entry-c.quantity": 6 };
    assert.deepStrictEqual(withItemEdits(record, edits), {
      cost: 2,
      title: "Tape",
      discount: 0.2,
      units: ["entry-c"],
      "units.entry-c.quantity": 6,
    });
    assert.deepStrictEqual(enteredItemFields(edits), ["discount", "units"]);
    assert.strictEqual(withItemEdits(record, undefined), record);
  });

  it("is ready once every value that isn't optional is there, in each row too", () => {
    assert.deepStrictEqual(itemStatus(config, fields, record, false), {
      status: "missing",
      missing: ["Quantity"],
    });
    assert.deepStrictEqual(itemStatus(config, fields, { ...record, units: ["entry-a"] }, false), {
      status: "ready",
      missing: [],
    });
    assert.deepStrictEqual(itemStatus(config, fields, { cost: 2, units: [] }, false), {
      status: "missing",
      missing: ["Discount", "Units"],
    });
  });

  it("leaves an excluded record out whatever it lacks", () => {
    assert.deepStrictEqual(itemStatus(config, fields, {}, true), {
      status: "excluded",
      missing: [],
    });
  });
});
