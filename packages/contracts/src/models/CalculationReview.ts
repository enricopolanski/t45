import * as Schema from "effect/Schema";

import { FieldDecimals, FieldPathSegment } from "./Field.ts";
import { LocalizedText } from "./Localization.ts";
import { StepResultValue } from "./StepResultHistory.ts";
import { TrimmedNonEmptyString } from "./primitives.ts";

const EditValue = Schema.Union([Schema.Finite, Schema.String, Schema.Null]);
export const CalculationEdits = Schema.Record(TrimmedNonEmptyString, EditValue);
export type CalculationEdits = typeof CalculationEdits.Type;

const Editor = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: LocalizedText,
  value: EditValue,
  sourceValue: EditValue,
});
const TextEditor = Schema.Struct({ ...Editor.fields, type: Schema.Literal("text") });
const NumberEditor = Schema.Struct({
  ...Editor.fields,
  type: Schema.Literal("number"),
  min: Schema.optionalKey(Schema.Finite),
  max: Schema.optionalKey(Schema.Finite),
  decimals: Schema.optionalKey(FieldDecimals),
  isMinExclusive: Schema.optionalKey(Schema.Boolean),
});
/** One of a few values, picked beside the table of the section's entries, such as what it's worked out from. */
const ChoiceEditor = Schema.Struct({
  ...Editor.fields,
  type: Schema.Literal("choice"),
  options: Schema.Array(
    Schema.Struct({ value: TrimmedNonEmptyString, label: LocalizedText }),
  ).check(Schema.isMinLength(1)),
});
export type CalculationChoice = typeof ChoiceEditor.Type;
export const CalculationForm = Schema.Struct({
  rowId: FieldPathSegment,
  label: Schema.optionalKey(LocalizedText),
  actionLabel: Schema.optionalKey(LocalizedText),
  editors: Schema.Array(Schema.Union([TextEditor, NumberEditor, ChoiceEditor])),
});
export type CalculationForm = typeof CalculationForm.Type;

const Metric = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: LocalizedText,
  /** How the figure is worked out, shown on hovering its column's header. */
  formula: Schema.optionalKey(LocalizedText),
  value: Schema.NullOr(Schema.Finite),
  decimals: FieldDecimals,
  unit: Schema.String,
  /** The editor of the row's form that a person types this figure over with, in its place. */
  editor: Schema.optionalKey(TrimmedNonEmptyString),
  /** How many of the editor's value the figure holds: what's typed is divided by it to save. */
  editorPer: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** The figure falls short of what the step asks for, such as a margin below the minimum. */
  isBelowTarget: Schema.optionalKey(Schema.Boolean),
  /** What a person should check about the figure, which stands out with this note beside it. */
  review: Schema.optionalKey(LocalizedText),
});
const Line = Schema.Struct({
  text: LocalizedText,
  link: Schema.optionalKey(Schema.String),
  /** The candidate a table row's line names: the row gets the candidate's details and removal. */
  recordKey: Schema.optionalKey(Schema.String),
});
const Card = Schema.Struct({
  label: LocalizedText,
  value: Schema.optionalKey(StepResultValue),
  lines: Schema.Array(Line),
  details: Schema.optionalKey(Schema.Struct({ label: LocalizedText, lines: Schema.Array(Line) })),
});
export type CalculationCard = typeof Card.Type;
const Table = Schema.Struct({
  label: LocalizedText,
  columns: Schema.Array(LocalizedText),
  /** One line per column; a line's link opens its cell's text. */
  rows: Schema.Array(Schema.Array(Line)),
});
export type CalculationTable = typeof Table.Type;

const Section = Schema.Struct({
  key: TrimmedNonEmptyString,
  label: LocalizedText,
  forms: Schema.Array(CalculationForm),
  cards: Schema.Array(Card),
  tables: Schema.optionalKey(Schema.Array(Table)),
  /**
   * A percentage the record's fields move, shown beside them on a bar from 0 to 100 that people
   * drag to see what another percentage would take.
   */
  meter: Schema.optionalKey(
    Schema.Struct({
      label: LocalizedText,
      /** The percentage the bar shows, null before there is one; without it, only the figures show. */
      value: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
      /** Where the bar turns from red to yellow, and from yellow to green; halfway without them. */
      bands: Schema.optionalKey(Schema.Tuple([Schema.Finite, Schema.Finite])),
      /** Fixed points on the bar, each at its percentage. */
      marks: Schema.optionalKey(
        Schema.Array(Schema.Struct({ label: LocalizedText, at: Schema.Finite })),
      ),
      /**
       * The figure a percentage stands for, falling in line from `atZero` at 0 to nothing at 100,
       * and the record's field that holds it, if any: letting go of the knob enters it there, and
       * the record's own value of it marks the bar.
       */
      figure: Schema.optionalKey(
        Schema.Struct({
          label: LocalizedText,
          atZero: Schema.Finite,
          /** Taken off the figure at every percentage, such as a cost the figure doesn't scale. */
          offset: Schema.optionalKey(Schema.Finite),
          unit: Schema.String,
          decimals: FieldDecimals,
          fieldId: Schema.optionalKey(FieldPathSegment),
          /**
           * The figure at each band, in the bands' order, shown fixed under the record's fields: its
           * name, and how it comes about beside it.
           */
          atBands: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({ label: LocalizedText, formula: Schema.optionalKey(LocalizedText) }),
            ),
          ),
        }),
      ),
    }),
  ),
  rows: Schema.Array(
    Schema.Struct({
      id: FieldPathSegment,
      label: LocalizedText,
      note: LocalizedText,
      metrics: Schema.Array(Metric),
      form: CalculationForm,
      isVisible: Schema.Boolean,
      /** The entry of the record's repeatable group the row works out, shown on that entry's row. */
      entry: Schema.optionalKey(Schema.Struct({ fieldId: FieldPathSegment, id: FieldPathSegment })),
    }),
  ),
  additionalRowsLabel: Schema.optionalKey(LocalizedText),
  emptyRowsLabel: Schema.optionalKey(LocalizedText),
});
export type CalculationSection = typeof Section.Type;

export const CalculationReview = Schema.Struct({
  /** Points for the whole calculation that don't hold up approval. */
  notices: Schema.optionalKey(
    Schema.Array(Schema.Struct({ label: LocalizedText, lines: Schema.Array(LocalizedText) })),
  ),
  sections: Schema.Array(Section),
  canApprove: Schema.Boolean,
  approvalLabel: Schema.optionalKey(LocalizedText),
  blockingReason: Schema.optionalKey(LocalizedText),
});
export type CalculationReview = typeof CalculationReview.Type;

/** The script describes what can be edited, while the workflow owns the write and approval. */
export const acceptsCalculationEdits = (
  sections: CalculationReview["sections"],
  rowId: string,
  values: CalculationEdits,
) => {
  const editors = sections.flatMap(({ forms, rows }) =>
    [...forms, ...rows.map(({ form }) => form)]
      .filter((form) => form.rowId === rowId)
      .flatMap(({ editors }) => editors),
  );
  return (
    editors.length > 0 &&
    Object.entries(values).every(([id, value]) => {
      const editor = editors.find((field) => field.id === id);
      if (editor === undefined) return false;
      if (value === null) return true;
      if (editor.type === "choice") return editor.options.some((option) => option.value === value);
      if (editor.type === "text") return typeof value === "string" && value.trim() !== "";
      if (typeof value !== "number") return false;
      if (
        editor.min !== undefined &&
        (value < editor.min || (editor.isMinExclusive && value === editor.min))
      )
        return false;
      if (editor.max !== undefined && value > editor.max) return false;
      return editor.decimals === undefined || Number(value.toFixed(editor.decimals)) === value;
    })
  );
};
