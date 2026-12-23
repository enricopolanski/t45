import { ACCESS_TOKENS, type Collection } from "@t45/contracts/models/Collection";
import { type Field, holdsData, isSecretField } from "@t45/contracts/models/Field";
import {
  listDefaultColumns,
  resolveRecordDisplay,
  resolveTableLayout,
} from "@t45/contracts/models/Layout";
import type { ShownCollection } from "@t45/dynamic-renderer/DataEditor";
import { CollectionDetails, type Detail } from "@t45/dynamic-renderer/Details";
import { useState } from "react";

import { apiQuery, useApiQuery } from "../../state/rpc";
import { formatRecordValue } from "../collections/Records";
import { useLinkableCollections } from "./dataTypes";

const firstRecords = apiQuery("collections.searchRecords");

/** The fields as people know them: what a record is called by, then the table's columns, then the rest. */
function listFields(collection: Collection): readonly Field[] {
  const { fields, layout } = collection;
  const { title } = resolveRecordDisplay(collection);
  const { columns } = resolveTableLayout(fields, layout, listDefaultColumns(collection));
  return [...new Set([...(title ? [title] : []), ...columns.map(({ field }) => field), ...fields])];
}

/** One of a collection's records, to see what the collection holds before choosing it. */
export function CollectionPreview({ collectionId, isList, canBeNew }: ShownCollection) {
  const collection = useLinkableCollections().find(({ id }) => id === collectionId);
  const { data, error } = useApiQuery(firstRecords({ collectionId, limit: 10 }));
  const [index, setIndex] = useState(0);
  if (collection === undefined) return null;

  const fields = listFields(collection);
  // A token's hash is no secret field, but nobody needs to see it here either.
  const isHidden = (field: Field) =>
    isSecretField(field) ||
    (collectionId === ACCESS_TOKENS.collectionId && field.id === ACCESS_TOKENS.tokenHashFieldId);
  const countFilled = ({ values }: { readonly values: Readonly<Record<string, unknown>> }) =>
    fields.filter(({ id }) => holdsData(values[id] as never)).length;
  // The record that says the most about the collection comes first.
  const records = (data?.records ?? []).toSorted((a, b) => countFilled(b) - countFilled(a));
  const record = records[index % Math.max(records.length, 1)];

  const describe = (field: Field): Detail => {
    const { label } = field;
    if (isHidden(field)) return { label, hint: "secret" };
    const value = record?.values[field.id];
    if (record && holdsData(value)) {
      return { label, value: formatRecordValue(field, value, record.files) };
    }
    if (record) return { label, hint: "–" };
    if (data === null) return { label };
    const inside =
      field.type === "group" ? field.fields.map(({ label }) => label).join(", ") : undefined;
    return { label, hint: field.description || inside || "–" };
  };
  return (
    <CollectionDetails
      title={collection.title}
      url={`/settings/collections/${collectionId}`}
      count={data?.totalCount}
      error={error}
      isList={isList}
      canBeNew={canBeNew}
      details={fields.map(describe)}
      onNext={records.length > 1 ? () => setIndex(index + 1) : undefined}
    />
  );
}
