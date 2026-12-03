import { expect, it } from "vite-plus/test";
import { translate } from "~/i18n/locale";

import { compareOutputs, readLegacyComparison } from "./benchmarkComparison";

it("keeps delimiters inside saved values and distinguishes missing output from null", () => {
  expect(readLegacyComparison('Expected "Expected. Received text.". Received no value.')).toEqual({
    expected: "Expected. Received text.",
  });
  expect(readLegacyComparison("Expected null. Received false.")).toEqual({
    expected: null,
    actual: false,
  });
});

it("aligns reordered review entries by record key and shows the order difference", () => {
  const rows = compareOutputs(
    {
      field: {
        id: "characteristics",
        label: "Characteristics",
        type: "group",
        repeatable: true,
        recordReview: { recordsFieldId: "articles", recordKeyFieldId: "article" },
        fields: [
          { id: "article", label: "Article", type: "text" },
          { id: "width", label: "Width", type: "number" },
        ],
      },
      expected: [
        { article: "a", width: 19 },
        { article: "b", width: 38 },
      ],
      actual: [
        { article: "b", width: 38 },
        { article: "a", width: 22 },
      ],
    },
    "Characteristics",
    translate,
    new Map([["a", "Tape A"]]),
  );

  expect(
    rows.map(({ label, expected, actual, isDifferent, entry }) => ({
      label,
      expected,
      actual,
      isDifferent,
      entry,
    })),
  ).toEqual([
    {
      label: "Width",
      expected: 19,
      actual: 22,
      isDifferent: true,
      entry: { id: "a", label: "Tape A" },
    },
    {
      label: "Width",
      expected: 38,
      actual: 38,
      isDifferent: false,
      entry: { id: "b", label: "b" },
    },
    {
      label: "Entry order",
      expected: ["Tape A", "b"],
      actual: ["b", "Tape A"],
      isDifferent: true,
      entry: undefined,
    },
  ]);
});

it("shows distinct named properties on separate rows even when no names match", () => {
  const rows = compareOutputs(
    {
      fields: [
        {
          id: "spec_fields",
          label: "Specifications",
          type: "group",
          repeatable: true,
          fields: [
            { id: "spec_name", label: "Characteristic", type: "text" },
            { id: "spec_value", label: "Value", type: "text" },
          ],
        },
      ],
      expected: {
        spec_fields: [
          { spec_name: "Brand", spec_value: "Acme" },
          { spec_name: "Pipe diameter", spec_value: "50 mm" },
        ],
      },
      actual: { spec_fields: [{ spec_name: "Diameter", spec_value: "50 mm" }] },
    },
    "Record",
    translate,
    new Map(),
  );

  expect(
    rows.map(({ label, context, expected, actual }) => ({ label, context, expected, actual })),
  ).toEqual([
    {
      label: "Value",
      context: ["Record", "Specifications", "Brand"],
      expected: "Acme",
      actual: undefined,
    },
    {
      label: "Value",
      context: ["Record", "Specifications", "Pipe diameter"],
      expected: "50 mm",
      actual: undefined,
    },
    {
      label: "Value",
      context: ["Record", "Specifications", "Diameter"],
      expected: undefined,
      actual: "50 mm",
    },
  ]);
});
