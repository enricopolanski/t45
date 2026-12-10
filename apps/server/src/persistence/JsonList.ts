import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * A list as one JSON array, for a statement to read with `jsonb_array_elements_text`: its parameter
 * count then doesn't grow with the list.
 */
export const jsonList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** `column IN (values)`, the values bound as one JSON array. */
export const inJsonList = (
  sql: SqlClient.SqlClient,
  column: string,
  values: ReadonlyArray<string>,
) =>
  sql`${sql(column)} IN (SELECT value FROM jsonb_array_elements_text(${jsonList(values)}::jsonb) AS value)`;
