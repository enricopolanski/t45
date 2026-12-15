import { type Message, useTranslation } from "~/i18n/locale";
import { checkValue, type ValueSchema } from "@t45/contracts/models/ValueSchema";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ErrorText } from "../ui/error-text";
import { Field } from "../ui/field";
import { Textarea } from "../ui/textarea";

const parseJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json));

/** Whether a schema takes text alone: what is written is then the value itself, never JSON. */
const takesText = (schema: ValueSchema) => schema["type"] === "string";

/**
 * The value written for a protocol schema: the text itself when the schema takes text, its JSON
 * otherwise, and null when the schema takes none. Fails with what doesn't fit.
 */
export const readValue = (
  schema: ValueSchema | undefined,
  text: string,
): Result.Result<Schema.Json, { readonly message: Message } | { readonly issue: string }> => {
  if (schema === undefined) return Result.succeed(null);
  const written: Result.Result<Schema.Json, { readonly message: Message }> = takesText(schema)
    ? Result.succeed(text)
    : Result.mapError(parseJson(text), () => ({ message: "Write the value as JSON." }));
  return Result.flatMap(written, (value) =>
    Result.mapError(checkValue(schema, value), (issue) => ({ issue })),
  );
};

/** Where a person writes a value its schema takes; nothing when it takes none. */
export function ValueField({
  label,
  schema,
  text,
  onText,
}: {
  readonly label: string;
  readonly schema: ValueSchema | undefined;
  readonly text: string;
  readonly onText: (text: string) => void;
}) {
  const t = useTranslation();
  if (schema === undefined) return null;
  const read = readValue(schema, text);
  return (
    <Field label={label} description={takesText(schema) ? undefined : t("Write it as JSON.")}>
      <Textarea spellCheck={false} value={text} onChange={(event) => onText(event.target.value)} />
      {text !== "" && Result.isFailure(read) && (
        <ErrorText
          text={"message" in read.failure ? t(read.failure.message) : read.failure.issue}
        />
      )}
    </Field>
  );
}
