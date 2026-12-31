import { type ReactNode, use, useState } from "react";

import {
  type BlueprintMessage,
  type Field,
  type FieldType,
  getFields,
} from "../model/blueprint.ts";
import { DataSlotsContext, nameItem } from "./Values.tsx";
import { toLabel, toWords } from "./words.ts";
import { type Entries, fillFields, getEntries, getItems, readEntries } from "../run/entries.ts";

const control = "min-w-0 rounded border px-2 py-0.5";
const controlStyle = { borderColor: "#cbd2d9", background: "#fff" };

/** Something other than a single input, next to what it asks for. */
const Asked = ({ label, children }: { readonly label: string; readonly children: ReactNode }) => (
  <div role="group" aria-label={label} className="grid grid-cols-[6rem_1fr] items-start gap-2">
    <span className="py-0.5">{label}</span>
    {children}
  </div>
);

function Box({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <fieldset className="grid gap-1.5 rounded border p-1.5" style={{ borderColor: "#dde3ea" }}>
      <legend className="px-1">{label}</legend>
      {children}
    </fieldset>
  );
}

function Entry({
  label,
  type,
  entry,
  onChange,
}: {
  readonly label: string;
  readonly type: FieldType;
  readonly entry: unknown;
  readonly onChange: (entry: unknown) => void;
}) {
  const slots = use(DataSlotsContext);
  if (slots && isFiles(type))
    return (
      <Asked label={label}>
        {slots.renderFileInput({
          label,
          isList: type !== "file",
          ids: [entry].flat().flatMap((id) => (typeof id === "string" && id !== "" ? [id] : [])),
          onChange: (ids) => onChange(type === "file" ? ids[0] : ids),
        })}
      </Asked>
    );
  if (typeof type === "object" && type.type === "link") {
    if (type.orNew && typeof entry === "object")
      return <Entry label={label} type={type.orNew} entry={entry} onChange={onChange} />;
    if (slots)
      return (
        <Asked label={label}>
          <div>
            {slots.renderRecordInput({
              label,
              collectionId: type.collectionId,
              recordKey: typeof entry === "string" ? entry : "",
              onChange,
            })}
            {type.orNew && !entry ? (
              <button type="button" className={more} style={moreStyle} onClick={() => onChange({})}>
                + a new one
              </button>
            ) : null}
          </div>
        </Asked>
      );
  }
  if (type === "boolean")
    return (
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={entry === true}
          onChange={({ target }) => onChange(target.checked)}
        />
        {label}
      </label>
    );
  if (type === "string")
    return (
      <label className="grid grid-cols-[6rem_1fr] items-start gap-2">
        <span className="py-0.5">{label}</span>
        <textarea
          rows={1}
          className={`${control} field-sizing-content max-h-48 resize-none`}
          style={controlStyle}
          value={typeof entry === "string" ? entry : ""}
          onChange={({ target }) => onChange(target.value)}
        />
      </label>
    );
  if (typeof type === "string" || type.type === "link")
    return (
      <label className="grid grid-cols-[6rem_1fr] items-center gap-2">
        {label}
        <input
          type={type === "number" || type === "date" ? type : "text"}
          step="any"
          className={control}
          style={controlStyle}
          value={typeof entry === "string" ? entry : ""}
          onChange={({ target }) => onChange(target.value)}
        />
      </label>
    );
  if (type.type === "choice")
    return (
      <label className="grid grid-cols-[6rem_1fr] items-center gap-2">
        {label}
        <select
          className={control}
          style={controlStyle}
          required
          value={typeof entry === "string" ? entry : ""}
          onChange={({ target }) => onChange(target.value)}
        >
          <option value="" />
          {type.options.map((option) => (
            <option key={option}>{option}</option>
          ))}
        </select>
      </label>
    );
  if (type.type === "group")
    return (
      <Box label={label}>
        <FieldEntries fields={type.fields} entries={getEntries(entry)} onChange={onChange} />
      </Box>
    );
  const items = getItems(entry);
  return (
    <Box label={label}>
      {items.map((item, index) => (
        <div key={index} className="grid grid-cols-[1fr_auto] items-start gap-1">
          <Item
            number={index + 1}
            type={type.of}
            entry={item}
            isOpen={items.length === 1 || item === undefined}
            onChange={(item) => onChange(items.with(index, item))}
          />
          <button
            type="button"
            aria-label={`Remove ${label} ${index + 1}`}
            className="px-1"
            style={{ color: "#7b8794" }}
            onClick={() => onChange(items.toSpliced(index, 1))}
          >
            ×
          </button>
        </div>
      ))}
      <button
        type="button"
        className={more}
        style={moreStyle}
        onClick={() => onChange([...items, undefined])}
      >
        + one more
      </button>
    </Box>
  );
}

const more = "rounded px-1 text-left hover:bg-[#eef2f6]";
const moreStyle = { color: "#7b8794", fontSize: 12 };

const isFiles = (type: FieldType) =>
  type === "file" || (typeof type !== "string" && type.type === "list" && type.of === "file");

/** One of a list. What has fields of its own opens by its name, with how much of it is still empty. */
function Item({
  number,
  type,
  entry,
  isOpen,
  onChange,
}: {
  readonly number: number;
  readonly type: FieldType;
  readonly entry: unknown;
  readonly isOpen: boolean;
  readonly onChange: (entry: unknown) => void;
}) {
  const [isOpenAtFirst] = useState(isOpen);
  if (typeof type === "string" || type.type !== "group")
    return <Entry label={`${number}.`} type={type} entry={entry} onChange={onChange} />;
  const entries = getEntries(entry);
  const { title } = nameItem(type.fields, entries);
  const empty = type.fields.filter(({ name, type }) => type !== "boolean" && !entries[name]).length;
  return (
    <details
      open={isOpenAtFirst}
      className="min-w-0 rounded border"
      style={{ borderColor: "#dde3ea" }}
      // The browser can't say what is missing inside of a closed one.
      onInvalidCapture={({ currentTarget }) => {
        currentTarget.open = true;
      }}
    >
      <summary className="cursor-pointer px-2 py-1 hover:bg-[#f7f9fb]">
        {title ?? `${number}.`}
        {empty > 0 ? <span style={{ color: "#7b8794" }}> · {empty} empty</span> : null}
      </summary>
      <div className="grid gap-1.5 border-t p-2" style={{ borderColor: "#dde3ea" }}>
        <FieldEntries fields={type.fields} entries={entries} onChange={onChange} />
      </div>
    </details>
  );
}

function FieldEntries({
  fields,
  entries,
  onChange,
}: {
  readonly fields: readonly Field[];
  readonly entries: Entries;
  readonly onChange: (entries: Entries) => void;
}) {
  return fields.map((field) => (
    <Entry
      key={field.name}
      label={toLabel(field)}
      type={field.type}
      entry={entries[field.name]}
      onChange={(entry) => onChange({ ...entries, [field.name]: entry })}
    />
  ));
}

/** Sends a message with the data someone fills in. */
export function EntryForm({
  message,
  text = toWords(message.name),
  tone,
  values = {},
  onSend,
}: {
  readonly message: BlueprintMessage;
  readonly text?: string | undefined;
  readonly tone: { readonly background: string; readonly color: string };
  /** What is known already, by the names of the fields. */
  readonly values?: Entries;
  /** Answers why the message was refused, if it was. */
  readonly onSend: (payload: unknown) => Promise<string | undefined> | void;
}) {
  const fields = getFields(message.payload);
  const [entries, setEntries] = useState(() => fillFields(fields, values));
  const [refusal, setRefusal] = useState<string>();
  const [isSending, setIsSending] = useState(false);
  const hasFields = fields.length > 0;
  return (
    <form
      className={`grid gap-1.5 rounded ${hasFields ? "border p-2" : ""}`}
      style={{ borderColor: "#cbd2d9", background: hasFields ? "#fff" : undefined }}
      // What is typed here changes nothing in the drawing, which may be watched for unsaved words.
      onInput={(event) => event.stopPropagation()}
      onSubmit={async (event) => {
        event.preventDefault();
        if (event.currentTarget.querySelector('[aria-busy="true"]')) {
          setRefusal("Wait until the files are uploaded.");
          return;
        }
        setIsSending(true);
        setRefusal((await onSend(readEntries(message.payload, entries))) ?? undefined);
        setIsSending(false);
      }}
    >
      <FieldEntries fields={fields} entries={entries} onChange={setEntries} />
      <button
        type="submit"
        disabled={isSending}
        className="rounded px-2 py-1 text-left"
        style={tone}
      >
        {text}
      </button>
      {refusal === undefined ? null : <p style={{ color: "#b3432f" }}>{refusal}</p>}
    </form>
  );
}
