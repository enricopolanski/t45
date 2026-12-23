import type { ReactNode } from "react";

const grey = { color: "#7b8794" };

/** What one thing in some data is: its value, or in grey what belongs there. */
export type Detail = {
  readonly label: string;
  readonly value?: string | undefined;
  readonly hint?: string | undefined;
};

/** What some data is made of, from top to bottom. */
export function Details({
  title,
  note,
  actions,
  details,
}: {
  readonly title: string;
  /** What choosing it means. */
  readonly note: string;
  readonly actions?: ReactNode;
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
      <dl className="min-h-0 overflow-y-auto border-t" style={{ borderColor: "#dde3ea" }}>
        {details.map(({ label, value, hint }, index) => (
          <div
            key={index}
            className="grid grid-cols-[10rem_1fr] gap-3 border-b py-1.5"
            style={{ borderColor: "#eef2f6" }}
          >
            <dt style={{ color: "#52606d" }}>{label}</dt>
            <dd className="line-clamp-3 wrap-anywhere" style={value ? undefined : grey}>
              {value || hint}
            </dd>
          </div>
        ))}
      </dl>
    </section>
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
      actions={
        <span className="flex gap-3" style={{ color: "#2458b8" }}>
          {onNext ? (
            <button type="button" className="hover:underline" onClick={onNext}>
              Another example
            </button>
          ) : null}
          {/* In a tab of its own, so what is being drawn stays. */}
          <a href={url} target="_blank" rel="noreferrer" className="hover:underline">
            See all
          </a>
        </span>
      }
    />
  );
}
