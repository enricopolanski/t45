import type { ReactNode } from "react";

import { describeWhole, type Field, getGroup, type Linkable } from "../model/blueprint.ts";
import { type CollectionField, readFieldType } from "../model/collectionFields.ts";
import { toLabel } from "./words.ts";

const grey = { color: "#7b8794" };

/** What one thing in some data is: its value, or in grey what belongs there. */
export type Detail = {
  readonly label: string;
  readonly value?: string | undefined;
  readonly hint?: string | undefined;
  readonly description?: string | undefined;
  /** What it is made of in turn. */
  readonly inside?: readonly Detail[] | undefined;
};

/** What to see of a collection: one of its records, or what each field of them is. */
export type DetailsView = "example" | "fields";
const views = { example: "Example", fields: "Fields" } as const;

/** What each field is, and what is inside those that hold others. */
export const describeFields = (
  fields: readonly Field[],
  collections: readonly Linkable[],
): readonly Detail[] =>
  fields.map((field) => ({
    label: toLabel(field),
    value: describeWhole(field.type, collections),
    inside: describeFields(getGroup(field.type)?.fields ?? [], collections),
  }));

/** What each field of a collection is, with what whoever made it says about it. */
export const describeCollectionFields = (
  fields: readonly CollectionField[],
  keyId: string | undefined,
  collections: readonly Linkable[],
): readonly Detail[] =>
  fields.map((field) => ({
    label: field.label,
    value: [
      field.type === "number" && field.unit
        ? `number in ${field.unit}`
        : describeWhole(readFieldType(field), collections),
      field.type === "text" && field.isSecret ? "secret" : "",
      field.id === keyId ? "tells records apart" : "",
    ]
      .filter(Boolean)
      .join(", "),
    description: field.description,
    inside:
      field.type === "group"
        ? describeCollectionFields(field.fields, undefined, collections)
        : undefined,
  }));

/** What some data is made of, from top to bottom. */
export function Details({
  title,
  note,
  actions,
  views,
  isShort = false,
  details,
}: {
  readonly title: string;
  /** What choosing it means. */
  readonly note: string;
  readonly actions?: ReactNode;
  /** What else there is to see of it. */
  readonly views?: ReactNode;
  /** Shows only the beginning of long values. */
  readonly isShort?: boolean;
  readonly details: readonly Detail[];
}) {
  return (
    <section aria-label={`Inside ${title}`} className="flex min-h-0 flex-col">
      <div className="flex flex-wrap items-baseline gap-x-3 pb-2">
        <h3 style={{ fontWeight: 650 }}>{title}</h3>
        <p aria-live="polite" className="min-h-[1lh] flex-1" style={grey}>
          {note}
        </p>
        {actions}
      </div>
      {views}
      <div className="min-h-0 overflow-y-auto border-t" style={{ borderColor: "#dde3ea" }}>
        {details.length === 0 ? (
          <p className="py-1.5" style={grey}>
            Not described yet.
          </p>
        ) : null}
        <DetailRows details={details} isShort={isShort} />
      </div>
    </section>
  );
}

function DetailRows({
  details,
  isShort,
}: {
  readonly details: readonly Detail[];
  readonly isShort: boolean;
}) {
  return (
    <dl>
      {details.map(({ label, value, hint, description, inside = [] }, index) => (
        <div
          key={index}
          className="grid grid-cols-[10rem_1fr] gap-3 border-b py-1.5"
          style={{ borderColor: "#eef2f6" }}
        >
          <dt style={{ color: "#52606d" }}>{label}</dt>
          <dd className="wrap-anywhere">
            <div className={isShort ? "line-clamp-3" : ""} style={value ? undefined : grey}>
              {value || hint}
            </div>
            {description ? <p style={{ ...grey, fontSize: 12 }}>{description}</p> : null}
          </dd>
          {inside.length > 0 ? (
            <dd className="col-span-2 ml-4 border-l pl-3" style={{ borderColor: "#cbd2d9" }}>
              <DetailRows details={inside} isShort={isShort} />
            </dd>
          ) : null}
        </div>
      ))}
    </dl>
  );
}

/** What a collection holds, shown by one of its records. */
export function CollectionDetails({
  title,
  url,
  count,
  error,
  isList,
  canBeNew,
  view,
  onChangeView,
  details,
  onNext,
}: {
  readonly title: string;
  /** Where all of its records are. */
  readonly url: string;
  /** How many records it holds, once that is known. */
  readonly count: number | undefined;
  readonly error?: string | null;
  readonly isList: boolean;
  /** Whether it can also be a record that isn't there yet. */
  readonly canBeNew: boolean;
  readonly view: DetailsView;
  readonly onChangeView: (view: DetailsView) => void;
  readonly details: readonly Detail[];
  /** Shows another record, if there is one. */
  readonly onNext?: (() => void) | undefined;
}) {
  const records = `${count?.toLocaleString("en")} ${count === 1 ? "record" : "records"}`;
  const known = count === 0 ? "No records yet" : `${isList ? "A list from" : "One of"} ${records}`;
  const orNew = canBeNew ? (isList ? ", or new ones" : ", or a new one") : "";
  return (
    <Details
      title={title}
      note={error ?? (count === undefined ? "" : `${known}${orNew}`)}
      details={details}
      isShort={view === "example"}
      actions={
        // In a tab of its own, so what is being drawn stays.
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="hover:underline"
          style={{ color: "#2458b8" }}
        >
          See all
        </a>
      }
      views={
        count === 0 ? null : (
          <div className="flex gap-1 pb-2" style={{ fontSize: 12 }}>
            {(Object.keys(views) as DetailsView[]).map((one) => (
              <button
                key={one}
                type="button"
                aria-pressed={view === one}
                className="rounded px-2 py-0.5"
                style={
                  view === one ? { background: "#e8eefb", color: "#2458b8" } : { color: "#52606d" }
                }
                onClick={() => onChangeView(one)}
              >
                {views[one]}
              </button>
            ))}
            {view === "example" && onNext ? (
              <button
                type="button"
                className="ml-auto hover:underline"
                style={{ color: "#2458b8" }}
                onClick={onNext}
              >
                Another example
              </button>
            ) : null}
          </div>
        )
      }
    />
  );
}
