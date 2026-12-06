/**
 * What people read in their own language: fields carry German and Italian translations beside their
 * English text, and calculators return texts in all three languages, which the viewer's locale picks.
 */
import type * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { GroupField } from "./Field.ts";
import type { Locale } from "./User.ts";

/** A text in English, German and Italian; a plain string reads the same in every language. */
export const LocalizedText = Schema.Union([
  Schema.String,
  Schema.Struct({ en: Schema.String, de: Schema.String, it: Schema.String }),
]);
type TextByLocale = Exclude<typeof LocalizedText.Type, string>;
type Primitive = string | number | boolean | bigint | symbol | null | undefined;

/** `A` as `localizeView` returns it: each text in all three languages becomes one string. */
export type Localized<A> = A extends TextByLocale
  ? string
  : A extends Primitive | DateTime.DateTime | ((...args: never) => unknown)
    ? A
    : A extends object
      ? { readonly [Key in keyof A]: Localized<A[Key]> }
      : A;

const LANGUAGES = ["de", "en", "it"];

const isTextByLocale = (node: object): node is TextByLocale => {
  const entries = Object.entries(node);
  return (
    entries.length === LANGUAGES.length &&
    entries.every(([key, text]) => LANGUAGES.includes(key) && typeof text === "string")
  );
};

const fieldText = (translations: unknown, locale: Locale) => {
  if (typeof translations !== "object" || translations === null) return undefined;
  const text: unknown = (translations as Record<string, unknown>)[locale];
  return typeof text === "object" &&
    text !== null &&
    typeof (text as { label?: unknown }).label === "string"
    ? (text as { readonly label: string; readonly description?: string })
    : undefined;
};

/**
 * `value` read in `locale`, at any depth: each text in all three languages becomes that language's,
 * and each field with translations takes their label and description; English is a field's own
 * text. Only plain objects, arrays and groups are walked: other values, such as times, stay.
 */
export const localizeView = <A>(value: A, locale: Locale): Localized<A> => {
  const localize = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(localize);
    if (typeof node !== "object" || node === null) return node;
    const prototype: unknown = Object.getPrototypeOf(node);
    const isGroup = Schema.is(GroupField)(node);
    if (!isGroup && prototype !== Object.prototype && prototype !== null) return node;
    if (isTextByLocale(node)) return node[locale];
    const localized: Record<string, unknown> = Object.fromEntries(
      Object.entries(node).map(([key, inner]) => [key, localize(inner)]),
    );
    const text = fieldText(localized["translations"], locale);
    if (text !== undefined) {
      localized["label"] = text.label;
      if (text.description !== undefined) localized["description"] = text.description;
    }
    return isGroup
      ? GroupField.make(localized as ConstructorParameters<typeof GroupField>[0])
      : localized;
  };
  return localize(value) as Localized<A>;
};
