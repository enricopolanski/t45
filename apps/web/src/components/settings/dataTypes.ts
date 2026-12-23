import type { Collection } from "@t45/contracts/models/Collection";
import { readDataTypes } from "@t45/dynamic-renderer/model/dataTypes";
import { useMemo } from "react";

import { apiQuery, useApiQuery } from "../../state/rpc";
import { collectionListQuery } from "../collections/collectionQueries";

export const dataTypeList = apiQuery("dataTypes.list")(undefined);

/** The data types with their fields, once they are loaded. */
export function useDataTypes() {
  const { data } = useApiQuery(dataTypeList);
  return useMemo(() => data && readDataTypes(data), [data]);
}

/** The collections whose records data can link: a subcollection's are details of its parent's. */
export function useLinkableCollections(): ReadonlyArray<Collection> {
  const { data } = useApiQuery(collectionListQuery);
  return useMemo(() => (data ?? []).filter(({ extension }) => extension === undefined), [data]);
}
