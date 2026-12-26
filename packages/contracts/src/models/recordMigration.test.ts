import { assert, it } from "@effect/vitest";

import { type Field, GroupField, valuesProblem } from "./Field.ts";
import { migrateValues } from "./recordMigration.ts";

const text = (id: string): Field => ({ id, label: id, type: "text" });
const number = (id: string): Field => ({ id, label: id, type: "number" });
const boolean = (id: string): Field => ({ id, label: id, type: "boolean" });
const select = (id: string, options: ReadonlyArray<string>, isMultiple = false): Field => ({
  id,
  label: id,
  type: "select",
  options,
  ...(isMultiple && { isMultiple }),
});
const group = (id: string, repeatable: boolean, fields: ReadonlyArray<Field>): Field =>
  GroupField.make({ id, label: id, type: "group", repeatable, fields });

/** What a record becomes, which always fits the new fields. */
const migrate = (
  before: ReadonlyArray<Field>,
  after: ReadonlyArray<Field>,
  values: Parameters<typeof migrateValues>[2],
) => {
  assert.isNull(valuesProblem(before, values));
  const migrated = migrateValues(before, after, values);
  assert.isNull(valuesProblem(after, migrated.values));
  return migrated;
};

it("values stay where they fit, and what has no field any more is lost by name", () => {
  const { values, losses } = migrate(
    [text("company"), text("website")],
    [text("company"), text("supplier-phone")],
    { company: "Acme", website: "acme.example" },
  );
  assert.deepEqual(values, { company: "Acme" });
  assert.deepEqual(losses, [{ label: "website", value: "acme.example" }]);
});

it("a value turns into another kind only when that says the same", () => {
  const become = (from: Field, to: Field, value: string | number | boolean) =>
    migrate([from], [to], { rating: value }).values.rating;
  assert.strictEqual(become(text("rating"), number("rating"), " 2.5 "), 2.5);
  assert.strictEqual(become(number("rating"), text("rating"), 2.5), "2.5");
  assert.strictEqual(become(text("rating"), boolean("rating"), "Yes"), true);
  assert.strictEqual(become(text("rating"), select("rating", ["Good"]), "good"), "Good");
  // A comma means thousands to some and decimals to others.
  assert.isUndefined(become(text("rating"), number("rating"), "1,234"));
  assert.isUndefined(become(number("rating"), boolean("rating"), 1));
  assert.deepEqual(migrate([text("rating")], [number("rating")], { rating: "1,234" }).losses, [
    { label: "rating", value: "1,234" },
  ]);
});

it("one becomes a list, and a list becomes one when it has no more", () => {
  const remarks = group("remarks", true, [text("detail")]);
  const one = migrate([text("remarks")], [remarks], { remarks: "pays late" });
  assert.deepEqual(one.values, { remarks: ["row-first"], "remarks.row-first.detail": "pays late" });
  assert.deepEqual(migrate([remarks], [text("remarks")], one.values), {
    values: { remarks: "pays late" },
    losses: [],
  });
  const several = {
    remarks: ["row-aa", "row-bb"],
    "remarks.row-aa.detail": "first",
    "remarks.row-bb.detail": "second",
  };
  assert.deepEqual(migrate([remarks], [text("remarks")], several), {
    values: { remarks: "first" },
    losses: [{ label: "remarks", value: "second" }],
  });
});

it("groups change inside, in every row, and become lists", () => {
  const address = (repeatable: boolean, ...fields: ReadonlyArray<Field>) => [
    group("address", repeatable, fields),
  ];
  assert.deepEqual(
    migrate(
      address(true, text("locality"), text("postcode")),
      address(true, text("locality"), number("postcode")),
      {
        address: ["row-aa", "row-bb"],
        "address.row-aa.locality": "Rome",
        "address.row-aa.postcode": "100",
        "address.row-bb.postcode": "none",
      },
    ),
    {
      values: {
        address: ["row-aa", "row-bb"],
        "address.row-aa.locality": "Rome",
        "address.row-aa.postcode": 100,
      },
      losses: [{ label: "address › postcode", value: "none" }],
    },
  );
  assert.deepEqual(
    migrate(address(false, text("locality")), address(true, text("locality"), text("postcode")), {
      "address.locality": "Rome",
    }),
    { values: { address: ["row-first"], "address.row-first.locality": "Rome" }, losses: [] },
  );
});

it("of several choices, those that are still there stay", () => {
  assert.deepEqual(
    migrate([select("tags", ["a", "b"], true)], [select("tags", ["a"], true)], {
      tags: ["a", "b"],
    }),
    { values: { tags: ["a"] }, losses: [{ label: "tags", value: "b" }] },
  );
});
