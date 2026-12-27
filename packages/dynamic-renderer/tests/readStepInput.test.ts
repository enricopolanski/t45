import { assert, it } from "@effect/vitest";
import type { Field as StepField, FieldValues } from "@t45/contracts/models/Field";

import type { Field } from "../src/model/blueprint.ts";
import { readStepInput, type StepSource } from "../src/model/readStepInput.ts";

const file = (id: string, label: string): StepField => ({ id, label, type: "file" });
const group = (id: string, label: string, fields: readonly StepField[]) =>
  ({ id, label, type: "group", repeatable: true, fields }) as const;
const hold = (values: FieldValues, ...fields: readonly StepField[]): readonly StepSource[] =>
  fields.map((field) => ({ field, values }));

const documents: Field = { name: "documents", type: { type: "list", of: "file" } };
const uploads = group("uploads_group", "Uploads", [
  file("upload_file", "File"),
  { id: "upload_note", label: "Note", type: "text" },
]);
const uploaded = {
  uploads_group: ["first_row", "second_row"],
  "uploads_group.first_row.upload_file": "a.pdf",
  "uploads_group.first_row.upload_note": "from Monday",
  "uploads_group.second_row.upload_file": "b.pdf",
};

it("takes the files of each row of the only group that has any", () => {
  const { input, missing } = readStepInput([documents], {
    inputs: hold(uploaded, uploads, { id: "customer", label: "Customer", type: "text" }),
    fields: hold({ report: "c.pdf" }, file("report", "Report")),
  });
  assert.deepEqual(input, { documents: ["a.pdf", "b.pdf"] });
  assert.deepEqual(missing, []);
});

it("prefers what is called the same, by its name or its label", () => {
  const { input } = readStepInput(
    [
      documents,
      { name: "dueDate", type: "date" },
      { name: "faelligkeit", type: "date", label: "Fälligkeit" },
    ],
    {
      inputs: hold(
        { ...uploaded, offer: "offer.pdf", due_date: "2026-12-31", field_1: "2027-01-31" },
        uploads,
        file("offer", "DOCUMENTS"),
        { id: "due_date", label: "Payment", type: "date" },
        { id: "field_1", label: "Fälligkeit", type: "date" },
      ),
      fields: [],
    },
  );
  assert.deepEqual(input, {
    documents: ["offer.pdf"],
    dueDate: "2026-12-31",
    faelligkeit: "2027-01-31",
  });
});

it("reads every kind of value as it is", () => {
  const suppliers = { type: "link", collectionId: "suppliers" } as const;
  const { input, missing } = readStepInput(
    [
      { name: "customer", type: "string" },
      { name: "amount", type: "number" },
      { name: "isUrgent", type: "boolean" },
      { name: "website", type: "url" },
      { name: "size", type: { type: "choice", options: ["small", "large"] } },
      { name: "suppliers", type: { type: "list", of: suppliers } },
    ],
    {
      inputs: hold(
        { customer: "ACME", amount: 0 },
        { id: "customer", label: "Customer", type: "text" },
        { id: "amount", label: "Amount", type: "number" },
      ),
      fields: hold(
        { is_urgent: false, website: "https://t45.test", size: "large", suppliers: ["k1", "k2"] },
        { id: "is_urgent", label: "Is urgent", type: "boolean" },
        { id: "website", label: "Website", type: "url" },
        { id: "size", label: "Size", type: "select", options: ["medium", "large"] },
        { id: "suppliers", label: "Suppliers", type: "records", collectionId: "suppliers" },
      ),
    },
  );
  assert.deepEqual(missing, []);
  assert.deepEqual(input, {
    customer: "ACME",
    amount: 0,
    isUrgent: false,
    website: "https://t45.test",
    size: "large",
    suppliers: ["k1", "k2"],
  });
});

it("says what the step has nothing for, rather than guessing", () => {
  const contract: Field = { name: "contract", type: "file" };
  const amount: Field = { name: "amount", type: "number" };
  const { input, missing } = readStepInput([documents, contract, amount], {
    inputs: hold(
      { offer: "offer.pdf", amount: "a lot" },
      file("offer", "Offer"),
      file("order", "Order"),
      { id: "amount", label: "Amount", type: "text" },
    ),
    fields: hold({ documents: [] }, group("documents", "Documents", [file("one", "One")])),
  });
  assert.deepEqual(input, {});
  assert.deepEqual(missing, [documents, contract, amount]);
  // One file can't be picked among several.
  assert.deepEqual(
    readStepInput([contract], { inputs: hold(uploaded, uploads), fields: [] }).missing,
    [contract],
  );
});
