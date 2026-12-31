import type { StuckPage } from "@t45/contracts/models/ChartRun";
import { createContext, type ReactNode, use } from "react";

import type { Field, FieldType } from "../model/blueprint.ts";
import { getEntries, getItems } from "../run/entries.ts";
import { toLabel } from "./words.ts";

/** What only the app around the drawing can show and ask for. Without it, there are only plain texts. */
export const DataSlotsContext = createContext<
  | {
      /** A file by its name, to open it. */
      readonly renderFile: (id: string) => ReactNode;
      /** A record of a collection by its title, to open it. */
      readonly renderRecord: (record: {
        readonly collectionId: string;
        readonly recordKey: string;
      }) => ReactNode;
      readonly renderMarkdown: (text: string) => ReactNode;
      /** The page where a step in the browser got no further, to look at. */
      readonly renderStuckPage: (page: StuckPage) => ReactNode;
      /** Asks for a file, or for several. */
      readonly renderFileInput: (input: {
        readonly label: string;
        readonly isList: boolean;
        readonly ids: readonly string[];
        readonly onChange: (ids: readonly string[]) => void;
      }) => ReactNode;
      readonly renderRecordInput: (input: {
        readonly label: string;
        readonly collectionId: string;
        /** Empty as long as nobody has chosen one. */
        readonly recordKey: string;
        readonly onChange: (recordKey: string) => void;
      }) => ReactNode;
    }
  | undefined
>(undefined);

const grey = { color: "#616e7c" };
const line = { borderColor: "#e4e7eb" };

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length);
const isTable = (text: string) => /\|.*\n[ \t]*\|?[ \t]*:?-+:?[ \t]*\|/.test(text);
const formatNumber = (value: unknown) =>
  Number(value).toLocaleString(undefined, { maximumFractionDigits: 10 });
/** Whether it fits next to its label. */
const isShort = (type: FieldType, value: unknown) =>
  typeof type === "string" || type.type === "choice"
    ? typeof value !== "object" && String(value).length < 60 && !String(value).includes("\n")
    : type.type === "link" && typeof value === "string";

/** Data by the names people gave it. What nobody filled in is left out, unless there is nothing else. */
export function Values({
  fields,
  values,
}: {
  readonly fields: readonly Field[];
  readonly values: unknown;
}) {
  const all = getEntries(values);
  const filled = fields.filter(({ name }) => !isEmpty(all[name]));
  if (filled.length === 0) return <p style={grey}>Nothing yet.</p>;
  return (
    <dl className="grid gap-1.5">
      {filled.map((field) => {
        const value = all[field.name];
        return (
          <div
            key={field.name}
            className={
              isShort(field.type, value) ? "grid grid-cols-[7.5rem_1fr] gap-2" : "grid gap-0.5"
            }
          >
            <dt className="first-letter:uppercase" style={grey}>
              {toLabel(field)}
            </dt>
            <dd className="min-w-0 wrap-anywhere">
              <Value type={field.type} value={value} />
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function Value({ type, value }: { readonly type: FieldType; readonly value: unknown }) {
  const slots = use(DataSlotsContext);
  if (typeof type !== "string") {
    if (type.type === "list") return <List of={type.of} items={getItems(value)} />;
    if (type.type === "group") return <Values fields={type.fields} values={value} />;
    if (type.type === "link") {
      if (typeof value !== "string") return type.orNew && <Value type={type.orNew} value={value} />;
      return (
        slots?.renderRecord({ collectionId: type.collectionId, recordKey: value }) ?? (
          <span>{value}</span>
        )
      );
    }
    return <span>{String(value)}</span>;
  }
  if (type === "boolean") return <span>{value === true ? "yes" : "no"}</span>;
  if (type === "number") return <span>{formatNumber(value)}</span>;
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (type === "file") return slots?.renderFile(text) ?? <span>{text}</span>;
  if (type === "date") {
    const date = new Date(text);
    return (
      <span>
        {Number.isNaN(date.getTime())
          ? text
          : date.toLocaleDateString(undefined, { timeZone: "UTC", dateStyle: "medium" })}
      </span>
    );
  }
  if (type === "url" && /^https?:\/\//.test(text))
    return (
      <a
        href={text}
        target="_blank"
        rel="noreferrer"
        className="block truncate underline underline-offset-2"
        style={{ color: "#2458b8" }}
      >
        {text.replace(/^https?:\/\/(www\.)?/, "")}
      </a>
    );
  if (slots && isTable(text)) return slots.renderMarkdown(text);
  return <span className="whitespace-pre-wrap">{text}</span>;
}

function List({ of, items }: { readonly of: FieldType; readonly items: readonly unknown[] }) {
  if (typeof of === "string" || of.type !== "group")
    return (
      <ul className="grid gap-0.5">
        {items.map((item, index) => (
          <li key={index}>
            <Value type={of} value={item} />
          </li>
        ))}
      </ul>
    );
  return (
    <ul className="rounded border" style={line}>
      {items.map((item, index) => {
        const { title, others } = nameItem(of.fields, item);
        return (
          <li key={index} className="border-t first:border-t-0" style={line}>
            <details open={items.length === 1}>
              <summary className="cursor-pointer px-2 py-1 hover:bg-[#f7f9fb]">
                <b style={{ fontWeight: 600 }}>{title ?? `${index + 1}.`}</b>{" "}
                <span style={grey}>{others.join(" · ")}</span>
              </summary>
              <div className="border-t px-2 py-1.5" style={line}>
                <Values fields={of.fields} values={item} />
              </div>
            </details>
          </li>
        );
      })}
    </ul>
  );
}

/** What to call one of a list, such as an article: its first text, then what else is short. */
export function nameItem(fields: readonly Field[], item: unknown) {
  const values = getEntries(item);
  const [title, ...others] = fields.flatMap(({ name, type }) => {
    const value = values[name];
    const isPlain = type === "string" || type === "number";
    if (!isPlain || isEmpty(value) || !isShort(type, value)) return [];
    return [typeof value === "number" ? formatNumber(value) : String(value)];
  });
  return { title, others: others.slice(0, 2) };
}
