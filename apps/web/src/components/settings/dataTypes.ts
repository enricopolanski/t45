import { readDataTypes } from "@t45/dynamic-renderer/model/dataTypes";
import { useMemo } from "react";

import { apiQuery, useApiQuery } from "../../state/rpc";

export const dataTypeList = apiQuery("dataTypes.list")(undefined);

/** The data types with their fields, once they are loaded. */
export function useDataTypes() {
  const { data } = useApiQuery(dataTypeList);
  return useMemo(() => data && readDataTypes(data), [data]);
}
