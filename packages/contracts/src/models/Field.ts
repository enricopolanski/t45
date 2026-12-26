/**
 * A `Field` is one value a form holds, such as a workflow step's or a collection record's: its
 * label, its type and the value it takes. Values are kept by dotted key: a field inside a group is
 * `group.field`, and a repeatable group holds the ids of its rows, each row's field being
 * `group.rowId.field`.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { AttachmentId, StringId, TrimmedNonEmptyString } from "./primitives.ts";

const isFieldPathSegment = Schema.isPattern(/^[A-Za-z0-9_-]+$/);

/** A field or row ID; dots separate these IDs in field paths. */
export const FieldPathSegment = StringId.check(isFieldPathSegment);

/** The record's update time is a column alongside the collection's own fields. */
export const UPDATED_AT_COLUMN = "$updatedAt";
export const RecordTableColumns = Schema.UniqueArray(
  Schema.Union([FieldPathSegment, Schema.Literal(UPDATED_AT_COLUMN)]),
);
export type RecordTableColumns = typeof RecordTableColumns.Type;

export const hasDistinctIds = (ids: ReadonlyArray<string>) => new Set(ids).size === ids.length;

/** A field's label and description in one language. */
const FieldText = Schema.Struct({
  label: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
});
type FieldText = typeof FieldText.Type;

export const FieldTranslations = Schema.Struct({
  de: Schema.optionalKey(FieldText),
  it: Schema.optionalKey(FieldText),
}).annotate({
  description:
    "The label and description in German and Italian; the field's own label and description are in English.",
});

const FieldBase = {
  id: FieldPathSegment.annotate({
    description: "Identifier unique among sibling fields; used in dotted field paths.",
  }),
  label: TrimmedNonEmptyString,
  description: Schema.optionalKey(
    Schema.String.annotate({ description: "Guidance shown below the field label." }),
  ),
  translations: Schema.optionalKey(FieldTranslations),
  isDetailOnly: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Shown only in an entry's or record's details, not as a column of the table listing them.",
    }),
  ),
  isReviewed: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "On a step, agents only propose this field's value, saying why it fits and why not, and a member approves or discards each proposal. Not for groups or files.",
    }),
  ),
};

const DefaultValue = Schema.optionalKey(
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]).annotate({
    description: "The value the field starts with; it must fit the field. File fields have none.",
  }),
);

const ValueField = Schema.Struct({
  ...FieldBase,
  type: Schema.Literals(["boolean", "date", "file"]),
  defaultValue: DefaultValue,
});

const TextField = Schema.Struct({
  ...FieldBase,
  type: Schema.Literal("text"),
  defaultValue: DefaultValue,
  isMarkdown: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Render this text as Markdown. Write readable paragraphs, lists and links with real newlines; the stored value remains a string.",
    }),
  ),
  isSecret: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "A secret, such as an API key: written once, then shown to people and agents only as its last characters. Only a collection's top level holds one, never its primary key.",
    }),
  ),
});

/** How many decimal places a number field shows. */
export const FieldDecimals = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 6 }),
).annotate({
  description: "Decimal places to show; values are stored as entered.",
});

/**
 * What a number field counts in, such as "%", "€" or "kg". Described on the string as sent, the
 * side the JSON schema agents read shows.
 */
const FieldUnit = Schema.String.annotate({
  description: "Shown after the value, like 43.0% or 47.60 €.",
}).pipe(Schema.decodeTo(TrimmedNonEmptyString));

const NumberField = Schema.Struct({
  ...FieldBase,
  type: Schema.Literal("number"),
  defaultValue: DefaultValue,
  decimals: Schema.optionalKey(FieldDecimals),
  /** Decimals for values below 1 other than 0, such as 3 for small prices shown with 2 otherwise. */
  decimalsBelowOne: Schema.optionalKey(FieldDecimals),
  unit: Schema.optionalKey(FieldUnit),
});

const UrlField = Schema.Struct({
  ...FieldBase,
  type: Schema.Literal("url"),
  defaultValue: DefaultValue,
  displayLinkOn: Schema.optionalKey(
    FieldPathSegment.annotate({
      description: "Another field in the same row that displays this URL as its link.",
    }),
  ),
});

/** A URL field holds one web address as a string. */
export const isUrlFieldValue = (value: unknown): value is string =>
  typeof value === "string" && /^https?:\/\/\S+$/iu.test(value) && URL.canParse(value);

/** How an option of a select field reads at a glance. */
export const FieldTone = Schema.Literals(["positive", "neutral", "warning", "negative"]);

/** The tones of a select field's options, by option. */
export const FieldTones = Schema.Record(Schema.String, FieldTone).annotate({
  description:
    "A tone for some options, by option text: tables show those options as an icon, the option text as its tooltip.",
});

const SelectField = Schema.Struct({
  ...FieldBase,
  type: Schema.Literal("select"),
  defaultValue: DefaultValue,
  options: Schema.Array(TrimmedNonEmptyString)
    .annotate({ description: "Allowed choices, shown as written." })
    .check(Schema.isMinLength(1)),
  tones: Schema.optionalKey(FieldTones),
  isMultiple: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Holds a list of its options, each once, instead of one; only a collection's top-level fields.",
    }),
  ),
});

const comparisonFieldId = String.raw`[A-Za-z0-9_-]+`;
const minimumGroupField = (id: string) => String.raw`minBy\(\s*${id}\s*,\s*${id}\s*\)\.${id}`;
const comparisonValue = `(?:${comparisonFieldId}|${minimumGroupField(comparisonFieldId)})`;

/** A reference to a field in the row with the lowest value of a numeric group field. */
export const comparisonGroupReference = new RegExp(
  `^${minimumGroupField(`(${comparisonFieldId})`)}$`,
  "u",
);

/** Inside a template, a field value or a quotient of two numeric field values. */
export const comparisonFieldReference = new RegExp(
  String.raw`\$\{\s*(${comparisonValue})\s*(?:/\s*(${comparisonValue})\s*)?\}`,
  "gu",
);

const ComparisonTemplate = TrimmedNonEmptyString.check(
  Schema.makeFilter(
    (template) => {
      const text = template.replaceAll(comparisonFieldReference, "");
      return text.length < template.length && !text.includes("${");
    },
    { expected: "a template with at least one ${field_id} or field expression" },
  ),
);

export const DerivedComparisonField = Schema.Struct({
  id: FieldPathSegment,
  label: TrimmedNonEmptyString,
  template: ComparisonTemplate,
  /** A different template for the proposed record when the source's template doesn't apply. */
  proposedTemplate: Schema.optionalKey(ComparisonTemplate),
});
export type DerivedComparisonField = typeof DerivedComparisonField.Type;

const ComparisonFieldOrder = Schema.UniqueArray(FieldPathSegment);
const DerivedComparisonFields = Schema.Array(DerivedComparisonField).check(
  Schema.makeFilter((fields) => hasDistinctIds(fields.map(({ id }) => id)), {
    expected: "distinct derived field ids",
  }),
);

/** The reviewed input table supplying the criteria for each source record. */
export const ComparisonCriteria = Schema.Struct({
  stepId: StringId,
  reviewId: FieldPathSegment,
  tableId: FieldPathSegment,
  nameId: FieldPathSegment,
  valueId: FieldPathSegment,
});
export type ComparisonCriteria = typeof ComparisonCriteria.Type;

/** The properties shown in a record comparison, by field ID on either side. */
export const ComparisonFields = Schema.Union([
  ComparisonFieldOrder,
  Schema.Struct({
    hidden: ComparisonFieldOrder,
    order: Schema.optionalKey(ComparisonFieldOrder),
    derived: Schema.optionalKey(DerivedComparisonFields),
  }),
  Schema.Struct({
    shown: ComparisonFieldOrder,
    derived: DerivedComparisonFields,
  }),
]).annotate({
  description:
    "Properties to show in order, or the exclusions and optional order of the automatic comparison.",
});
export type ComparisonFields = typeof ComparisonFields.Type;

export const StepFieldReference = Schema.Struct({ stepId: StringId, fieldId: FieldPathSegment });

/**
 * Records of a collection that belong here, as the list of their keys: the records stay in the
 * collection, shared with every step and ticket that links them.
 */
const RecordsField = Schema.Struct({
  ...FieldBase,
  type: Schema.Literal("records"),
  collectionId: StringId.annotate({ description: "The collection whose records it links." }),
  recordTableColumns: Schema.optionalKey(
    RecordTableColumns.annotate({
      description: "The visible columns in order. Without a selection, use the collection's table.",
    }),
  ),
  comparisonFields: Schema.optionalKey(ComparisonFields),
  comparisonCriteria: Schema.optionalKey(ComparisonCriteria),
  recordAssociationSource: Schema.optionalKey(StepFieldReference),
});

/**
 * One record of another collection, by its key: a field of a collection only. Once set
 * it can be cleared, but not changed to another record.
 */
const ForeignKeyField = Schema.Struct({
  ...FieldBase,
  type: Schema.Literal("foreignKey"),
  collectionId: StringId.annotate({
    description: "The collection whose record it links; only a collection's fields link one.",
  }),
});

/** Short text in place of a field's label, described on the string as sent, as `FieldUnit` is. */
const LayoutHeader = Schema.String.annotate({
  description:
    "Short header text shown in place of the field's label; its description stays the header's tooltip.",
}).pipe(Schema.decodeTo(TrimmedNonEmptyString));

export const LayoutFieldId = FieldPathSegment.annotate({
  description: "Id of one of the fields; ids of fields that are gone are ignored.",
});

/** One column of a table listing entries or records. */
const LayoutColumn = Schema.Struct({
  field: LayoutFieldId,
  header: Schema.optionalKey(LayoutHeader),
  width: Schema.optionalKey(
    Schema.Literals(["narrow", "medium", "wide"]).annotate({
      description: "A fixed width; without it the column fits the values it shows.",
    }),
  ),
  isWrapped: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Long values wrap onto more lines; otherwise a cell shows one line and the whole value on hover.",
    }),
  ),
});

/**
 * How entries of a repeatable group, or records of a collection, are shown: the table listing them
 * and the form of each. It changes only how they look; stored values and their order stay the same.
 */
export const Layout = Schema.Struct({
  table: Schema.optionalKey(
    Schema.Struct({
      columns: Schema.optionalKey(
        Schema.Array(LayoutColumn).annotate({
          description:
            "The table's columns, in order; fields not listed show only in an entry's or record's details. Without it, every field not marked isDetailOnly, in definition order.",
        }),
      ),
      sortBy: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            field: LayoutFieldId,
            direction: Schema.Literals(["asc", "desc"]).annotate({
              description: "asc from smallest to largest, desc the reverse.",
            }),
          }),
        )
          .annotate({
            description:
              "Up to three fields the rows are shown ordered by, each settling ties of the one before; numbers inside text compare as numbers, so 19MM comes before 100MM, and empty values come last. Without it, rows show in the order they were added.",
          })
          .check(Schema.isMaxLength(3)),
      ),
      density: Schema.optionalKey(
        Schema.Literals(["compact", "normal", "relaxed"]).annotate({
          description: "How much room cells leave around their values; normal without it.",
        }),
      ),
    }).annotate({ description: "The table listing the entries or records." }),
  ),
  form: Schema.optionalKey(
    Schema.Struct({
      fields: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            field: LayoutFieldId,
            span: Schema.Literals(["third", "half", "two-thirds", "full"]).annotate({
              description: "How much of a row of the form the field takes.",
            }),
          }),
        ).annotate({
          description:
            "The form's fields, in order; fields not listed follow, text taking a whole row, a choice half and others a third. Without it, those defaults with text fields last.",
        }),
      ),
      spacing: Schema.optionalKey(
        Schema.Literals(["compact", "normal", "relaxed"]).annotate({
          description: "The gap between the form's fields; normal without it.",
        }),
      ),
      dialogWidth: Schema.optionalKey(
        Schema.Literals([768, 1024, 1280]).annotate({
          description: "The widest the details dialog grows, in pixels.",
        }),
      ),
    }).annotate({ description: "The form of one entry or record, as its details show it." }),
  ),
});
export type Layout = typeof Layout.Type;

export const RecordEntryReview = Schema.Struct({
  recordsFieldId: FieldPathSegment,
  recordKeyFieldId: FieldPathSegment,
  isConfirmationOptional: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Allow a complete entry to pass to the next step before it is confirmed.",
    }),
  ),
  message: Schema.optionalKey(
    TrimmedNonEmptyString.annotate({
      description: "An optional message shown to the reviewer before confirmation.",
    }),
  ),
});
export type RecordEntryReview = typeof RecordEntryReview.Type;

export class GroupField extends Schema.Class<GroupField>("GroupField")({
  ...FieldBase,
  type: Schema.Literal("group"),
  repeatable: Schema.Boolean.annotate({ description: "Whether the group allows multiple rows." }),
  fields: Schema.Array(Schema.suspend((): Schema.Codec<Field> => Field)),
  layout: Schema.optionalKey(
    Layout.annotate({ description: "How a repeatable group's entries are shown." }),
  ),
  recordReview: Schema.optionalKey(
    RecordEntryReview.annotate({
      description:
        "On a step, review one entry per linked record. A text field of the entry holds the linked record's key.",
    }),
  ),
}) {}

export const Field = Schema.Union([
  ValueField,
  TextField,
  NumberField,
  UrlField,
  SelectField,
  RecordsField,
  ForeignKeyField,
  GroupField,
]);

export type Field =
  | typeof ValueField.Type
  | typeof TextField.Type
  | typeof NumberField.Type
  | typeof UrlField.Type
  | typeof SelectField.Type
  | typeof RecordsField.Type
  | typeof ForeignKeyField.Type
  | GroupField;

const fieldIdsAreDistinct = (fields: ReadonlyArray<Field>): boolean =>
  hasDistinctIds(fields.map((field) => field.id)) &&
  fields.every((field) => field.type !== "group" || fieldIdsAreDistinct(field.fields));

const defaultsFit = (fields: ReadonlyArray<Field>): boolean =>
  fields.every((field) =>
    field.type === "group"
      ? defaultsFit(field.fields)
      : field.type === "records" ||
        field.type === "foreignKey" ||
        field.defaultValue === undefined ||
        (field.type !== "file" && fieldValueProblem(field, field.id, field.defaultValue) === null),
  );

/** A URL can display its link on any other field of the same row, including inside groups. */
export const hasValidLinkTargets = (fields: ReadonlyArray<Field>): boolean =>
  fields.every((field) =>
    field.type === "group"
      ? hasValidLinkTargets(field.fields)
      : field.type !== "url" ||
        field.displayLinkOn === undefined ||
        fields.some((other) => other.id !== field.id && other.id === field.displayLinkOn),
  );

/** Multiple-choice selects and secrets: a collection's top-level fields only. */
const isTopLevelOnly = (field: Field) =>
  (field.type === "select" && field.isMultiple === true) || isSecretField(field);

/** Link fields and those: only a collection has them, not a step. */
export const isCollectionOnly = (field: Field): boolean =>
  field.type === "group"
    ? field.fields.some(isCollectionOnly)
    : field.type === "foreignKey" || isTopLevelOnly(field);

/** A secret's value is kept apart from its record, which holds only `secretMask` of it. */
export const isSecretField = (field: Field) => field.type === "text" && field.isSecret === true;

const SECRET_MASK_PREFIX = "••••";

/** What a record shows of a secret: its last characters. */
export const secretMask = (secret: string) => `${SECRET_MASK_PREFIX}${secret.slice(-4)}`;

/** Whether a secret field's value is what the record shows of it rather than a new secret. */
export const isSecretMask = (value: unknown) =>
  typeof value === "string" && value.startsWith(SECRET_MASK_PREFIX);

/** No group holds a field only a collection's top level holds. */
const hasTopLevelOnlyThere = (fields: ReadonlyArray<Field>): boolean =>
  fields.every(
    (field) =>
      field.type !== "group" ||
      (!field.fields.some(isTopLevelOnly) && hasTopLevelOnlyThere(field.fields)),
  );

/** A form's fields: distinct ids, fitting defaults, and links to other fields in the same row. */
export const Fields = Schema.Array(Field).check(
  Schema.makeFilter(fieldIdsAreDistinct, { expected: "distinct field ids among siblings" }),
  Schema.makeFilter(defaultsFit, { expected: "default values that fit their fields" }),
  Schema.makeFilter(hasValidLinkTargets, {
    expected: "links displayed on another field in the same row",
  }),
  Schema.makeFilter(hasTopLevelOnlyThere, {
    expected: "no multiple-choice or secret fields inside a group",
  }),
);

/** Values by dotted key. */
export const FieldValues = Schema.Record(Schema.String, Schema.Json).check(
  Schema.isPropertyNames(Schema.toType(TrimmedNonEmptyString)),
);
export type FieldValues = typeof FieldValues.Type;

/**
 * The values these fields start with, by key: each default, in a group's fields too. A repeatable
 * group has no rows yet; `prefix` is the key of the row they start in.
 */
export const defaultValues = (
  fields: ReadonlyArray<Field>,
  prefix = "",
): Record<string, Schema.Json> =>
  Object.fromEntries(
    fields.flatMap((field) => {
      const key = prefix ? `${prefix}.${field.id}` : field.id;
      if (field.type === "records" || field.type === "foreignKey") return [];
      if (field.type !== "group")
        return field.defaultValue === undefined ? [] : [[key, field.defaultValue]];
      return field.repeatable ? [] : Object.entries(defaultValues(field.fields, key));
    }),
  );

export const holdsData = (value: Schema.Json | undefined): boolean =>
  value !== undefined &&
  value !== null &&
  (typeof value !== "string" || value.trim() !== "") &&
  (!Array.isArray(value) || value.length > 0);

const isRowIds = Schema.is(Schema.UniqueArray(FieldPathSegment));
const isRecordKey = Schema.is(TrimmedNonEmptyString);
const isRecordKeys = Schema.is(Schema.UniqueArray(TrimmedNonEmptyString));
const isTextList = Schema.is(Schema.UniqueArray(Schema.String));
const isFiniteNumber = Schema.is(Schema.Finite);
const isAttachmentId = Schema.is(AttachmentId);

export const rowIds = (value: Schema.Json | undefined): ReadonlyArray<string> =>
  isRowIds(value) ? value : [];

/** The keys of the records a records field links. */
export const recordKeys = (value: Schema.Json | undefined): ReadonlyArray<string> =>
  isRecordKeys(value) ? value : [];

/** The records `values` link: each link field with where its value is and the record's key. */
export const foreignKeys = (fields: ReadonlyArray<Field>, values: FieldValues) =>
  Object.entries(values).flatMap(([path, recordKey]) => {
    const resolved = resolveFieldPath(fields, path);
    if (typeof resolved === "string") return [];
    const { field } = resolved;
    return field.type === "foreignKey" && isRecordKey(recordKey)
      ? [{ field, path, recordKey }]
      : [];
  });

/** Every link field, each after the groups it lies in. */
export const linkFields = (
  fields: ReadonlyArray<Field>,
  groups: ReadonlyArray<GroupField> = [],
): ReadonlyArray<{
  readonly field: typeof ForeignKeyField.Type;
  readonly groups: ReadonlyArray<GroupField>;
}> =>
  fields.flatMap((field) => {
    if (field.type === "group") return linkFields(field.fields, [...groups, field]);
    return field.type === "foreignKey" ? [{ field, groups }] : [];
  });

export const groupRows = (field: Field, value: Schema.Json | undefined) =>
  field.type === "group" && field.repeatable ? rowIds(value) : [null];

/** The field at a dotted path and the rows it sits in, or why the path names no field. */
export const resolveFieldPath = (
  fields: ReadonlyArray<Field>,
  path: string,
):
  | {
      readonly field: Field;
      readonly rows: ReadonlyArray<{ readonly groupPath: string; readonly rowId: string }>;
    }
  | string => {
  const segments = path.split(".");
  const rows: Array<{ groupPath: string; rowId: string }> = [];
  let list = fields;
  let prefix = "";
  for (let at = 0; at < segments.length;) {
    const field = list.find((candidate) => candidate.id === segments[at]);
    if (field === undefined)
      return `There is no field ${path}. The fields ${prefix ? `in ${prefix} ` : ""}are:\n${describeFields(list, prefix)}`;
    const parent = prefix;
    prefix = prefix ? `${prefix}.${field.id}` : field.id;
    at += 1;
    if (at === segments.length) return { field, rows };
    if (field.type !== "group") return `${prefix} is a ${field.type} field, with no fields inside.`;
    if (field.repeatable) {
      const rowId = segments[at];
      at += 1;
      if (rowId === undefined || at === segments.length)
        return `${prefix} is a repeatable group: set ${prefix} to its row ids, or a row's field as ${prefix}.<rowId>.<field>.\n${describeFields([field], parent)}`;
      rows.push({ groupPath: prefix, rowId });
      prefix = `${prefix}.${rowId}`;
    }
    list = field.fields;
  }
  return `There is no field ${path}.`;
};

/** The row of `rows` missing from its group's row ids in `values`, or null when all are there. */
export const missingRow = (
  rows: ReadonlyArray<{ readonly groupPath: string; readonly rowId: string }>,
  values: FieldValues,
) => rows.find((row) => !rowIds(values[row.groupPath]).includes(row.rowId)) ?? null;

const decodeDateFieldValue = Schema.decodeUnknownOption(Schema.DateTimeUtcFromString);
const isDay = (value: unknown) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
  Option.isSome(decodeDateFieldValue(value));

/** What a field takes, said the way someone filling it reads it. */
const expectation = (field: Field) => {
  switch (field.type) {
    case "text":
      return "text";
    case "url":
      return "an http:// or https:// URL as a string";
    case "number":
      return "a number, like 0.5";
    case "boolean":
      return "true or false";
    case "date":
      return "a date as YYYY-MM-DD";
    case "select": {
      const options = field.options.map((option) => JSON.stringify(option)).join(", ");
      return field.isMultiple
        ? `a list of some of ${options}, each once, like [${JSON.stringify(field.options[0])}]`
        : `one of ${options}`;
    }
    case "file":
      return "a file attached with this field's key";
    case "records":
      return `the list of the keys of the records of collection ${field.collectionId} that belong here, like ["k1", "k2"]; save a new record with the collection tools first`;
    case "foreignKey":
      return `the key of one existing record of collection ${field.collectionId}; once set, clear it and save before linking another record`;
    case "group":
      return field.repeatable
        ? `the list of its row ids, like ["r1", "r2"] (letters, digits, _ and -, each once)`
        : "values in its fields";
  }
};

const describeValue = (value: Schema.Json) => {
  if (typeof value === "string")
    return `the text ${JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}…` : value)}`;
  if (Array.isArray(value)) return "a list";
  if (value === null) return "nothing";
  return typeof value === "object" ? "an object" : `${typeof value} ${String(value)}`;
};

/** Each settable key of these fields and what it takes, one per line. */
const describeFields = (fields: ReadonlyArray<Field>, prefix = ""): string =>
  fields
    .map((field) => {
      const key = prefix ? `${prefix}.${field.id}` : field.id;
      if (field.type !== "group") return `${key}: ${expectation(field)}`;
      if (!field.repeatable) return describeFields(field.fields, key);
      return [
        `${key}: ${expectation(field)}; each row's fields are:`,
        describeFields(field.fields, `${key}.<rowId>`),
      ].join("\n");
    })
    .join("\n");

/**
 * Why a value doesn't fit the field at `key`, or null when it does. Checked before attachment
 * access checks or writes.
 */
export const fieldValueProblem = (field: Field, key: string, value: Schema.Json) => {
  const fits =
    field.type === "select"
      ? field.isMultiple
        ? isTextList(value) && value.every((option) => field.options.includes(option))
        : typeof value === "string" && field.options.includes(value)
      : field.type === "records"
        ? isRecordKeys(value)
        : field.type === "foreignKey"
          ? isRecordKey(value)
          : field.type === "group"
            ? field.repeatable && isRowIds(value)
            : field.type === "text"
              ? typeof value === "string"
              : field.type === "url"
                ? isUrlFieldValue(value)
                : field.type === "number"
                  ? isFiniteNumber(value)
                  : field.type === "boolean"
                    ? typeof value === "boolean"
                    : field.type === "date"
                      ? isDay(value)
                      : isAttachmentId(value);
  if (fits) return null;
  if (field.type === "group" && !field.repeatable)
    return `${key} is a group: set its fields instead.\n${describeFields(field.fields, key)}`;
  if (field.type === "file")
    return `${key} takes the id of a file you uploaded; got ${describeValue(value)}.`;
  return `${key} takes ${expectation(field)}; got ${describeValue(value)}.`;
};

/**
 * Why a whole set of values doesn't fit the fields, or null when it does: every key names a field
 * in a row its group lists, and every value fits its field. Fields left out have no value.
 */
export const valuesProblem = (fields: ReadonlyArray<Field>, values: FieldValues) => {
  for (const [key, value] of Object.entries(values)) {
    const resolved = resolveFieldPath(fields, key);
    if (typeof resolved === "string") return resolved;
    const missing = missingRow(resolved.rows, values);
    if (missing !== null)
      return `${missing.groupPath} has no row ${missing.rowId}: list it in ${missing.groupPath}'s row ids.`;
    const problem = fieldValueProblem(resolved.field, key, value);
    if (problem !== null) return problem;
  }
  return null;
};

/** The keys of `values` that hold files, by the fields they fill. */
export const fileKeys = (fields: ReadonlyArray<Field>, values: FieldValues) =>
  Object.keys(values).filter((key) => {
    const resolved = resolveFieldPath(fields, key);
    return typeof resolved !== "string" && resolved.field.type === "file";
  });

/**
 * The values with the field at `key` set to `value`, or cleared by null. Setting a repeatable
 * group's row ids drops the values of the rows it no longer lists and starts new rows with their
 * defaults.
 */
export const withFieldValue = (
  fields: ReadonlyArray<Field>,
  values: FieldValues,
  key: string,
  value: Schema.Json,
): FieldValues => {
  const resolved = resolveFieldPath(fields, key);
  const field = typeof resolved === "string" ? null : resolved.field;
  let next = Object.fromEntries(Object.entries(values).filter(([other]) => other !== key));
  if (field?.type === "group" && field.repeatable) {
    const before = rowIds(values[key]);
    const after = rowIds(value);
    next = {
      ...Object.fromEntries(
        Object.entries(next).filter(
          ([other]) =>
            !other.startsWith(`${key}.`) ||
            after.includes(other.slice(key.length + 1).split(".")[0] ?? ""),
        ),
      ),
      ...Object.fromEntries(
        after
          .filter((rowId) => !before.includes(rowId))
          .flatMap((rowId) => Object.entries(defaultValues(field.fields, `${key}.${rowId}`))),
      ),
    };
  }
  return holdsData(value) ? { ...next, [key]: value } : next;
};
